import { Readable } from 'node:stream';
import nodeNet from 'node:net';
import tls from 'node:tls';

const messages = {
  invalid_network_request: 'Invalid network request',
  invalid_proxy_configuration: 'Invalid system proxy configuration',
  system_proxy_resolution_failed: 'System proxy lookup failed',
  network_timeout: 'Network request timed out',
  request_aborted: 'Network request aborted',
  proxy_connection_failed: 'System proxy connection failed',
  proxy_auth_required: 'System proxy authentication required',
  redirect_rejected: 'Upstream redirect rejected',
};
const safeError = code => Object.assign(new Error(messages[code]), { code });

function validateUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw safeError('invalid_network_request'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw safeError('invalid_network_request');
  return url.href;
}

function validateTimeout(timeoutMs) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) throw safeError('network_timeout');
}

function probeProxySocket(proxy, timeoutMs, signal) {
  return new Promise(resolve => {
    let socket;
    let done = false;
    let timer;
    const finish = connected => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      socket?.destroy();
      resolve(connected);
    };
    const onAbort = () => finish(false);
    if (signal?.aborted) return finish(false);
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => finish(false), Math.max(1, timeoutMs));
    const host = proxy.host.replace(/^\[(.*)\]$/, '$1');
    try {
      if (proxy.scheme === 'https') {
        const options = { host, port: proxy.port, rejectUnauthorized: true };
        if (!nodeNet.isIP(host)) options.servername = host;
        socket = tls.connect(options, () => finish(true));
      } else {
        socket = nodeNet.createConnection({ host, port: proxy.port }, () => finish(true));
      }
      socket.once('error', () => finish(false));
    } catch { finish(false); }
  });
}

export function createSystemNetworkTransport({ session, net, resolveSystemProxyRoute, proxyResolutionTimeoutMs = 15_000 }) {
  if (typeof session?.resolveProxy !== 'function' || typeof net?.request !== 'function' || typeof resolveSystemProxyRoute !== 'function') {
    throw safeError('invalid_network_request');
  }
  validateTimeout(proxyResolutionTimeoutMs);

  async function resolveRoute(url, timeoutMs, signal) {
    const target = validateUrl(url);
    validateTimeout(timeoutMs);
    if (signal?.aborted) throw safeError('request_aborted');
    let timer, onAbort;
    try {
      const stop = new Promise((_, reject) => {
        timer = setTimeout(() => reject(safeError('network_timeout')), Math.min(timeoutMs, proxyResolutionTimeoutMs));
        onAbort = () => reject(safeError('request_aborted'));
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      const lookup = Promise.resolve().then(() => session.resolveProxy(target))
        .catch(() => { throw safeError('system_proxy_resolution_failed'); });
      const rules = await Promise.race([lookup, stop]);
      try { return resolveSystemProxyRoute(rules); }
      catch { throw safeError('invalid_proxy_configuration'); }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  function checkConnectivity(url, addresses, timeoutMs, signal, directCheck) {
    return new Promise((resolve, reject) => {
      let timer;
      let done = false;
      const finish = (error, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        error ? reject(error) : resolve(value);
      };
      const onAbort = () => finish(safeError('request_aborted'));
      if (signal?.aborted) return finish(safeError('request_aborted'));
      timer = setTimeout(() => finish(null, false), timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      (async () => {
        const deadline = performance.now() + timeoutMs;
        const route = await resolveRoute(url, timeoutMs, signal);
        if (signal?.aborted) return finish(safeError('request_aborted'));
        if (route.type === 'direct') {
          const remaining = Math.ceil(deadline - performance.now());
          return finish(null, remaining > 0 && Boolean(await directCheck?.(remaining, addresses)));
        }
        for (const proxy of route.proxies) {
          if (signal?.aborted) return finish(safeError('request_aborted'));
          const remaining = Math.ceil(deadline - performance.now());
          if (remaining <= 0) return finish(null, false);
          if (await probeProxySocket(proxy, remaining, signal)) return finish(null, true);
        }
        if (route.fallback === 'direct' && !signal?.aborted) {
          const remaining = Math.ceil(deadline - performance.now());
          return finish(null, remaining > 0 && Boolean(await directCheck?.(remaining, addresses)));
        }
        return finish(null, false);
      })().catch(() => finish(null, false));
    });
  }

  // Callers select this route only after their destination policy accepts the URL.
  // Chromium applies the system proxy/PAC list, including its own fallback rules.
  async function request(url, { method = 'GET', headers, body, timeoutMs, signal } = {}) {
    const target = validateUrl(url);
    validateTimeout(timeoutMs);
    if (signal?.aborted) throw safeError('request_aborted');
    if (method !== undefined && (typeof method !== 'string' || !/^[A-Z]+$/.test(method))) throw safeError('invalid_network_request');
    let requestHeaders;
    try { requestHeaders = new Headers(headers); }
    catch { throw safeError('invalid_network_request'); }
    if (body !== undefined && body !== null && typeof body !== 'string' && !Buffer.isBuffer(body) && !(body instanceof Uint8Array) && !(body instanceof ArrayBuffer)) {
      throw safeError('invalid_network_request');
    }
    if (signal !== undefined && (typeof signal.addEventListener !== 'function' || typeof signal.aborted !== 'boolean')) {
      throw safeError('invalid_network_request');
    }
    requestHeaders.delete('content-length'); // Chromium owns request framing.
    return new Promise((resolve, reject) => {
      let outgoing, incoming, controller;
      let done = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const stop = (code) => {
        if (done) return;
        done = true;
        cleanup();
        incoming?.destroy();
        outgoing?.abort();
        if (code) {
          const error = safeError(code);
          if (controller) controller.error(error);
          else reject(error);
        }
      };
      const onAbort = () => stop('request_aborted');
      const timer = setTimeout(() => stop('network_timeout'), timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        outgoing = net.request({
          url: target, session, method,
          headers: Object.fromEntries(requestHeaders),
          useSessionCookies: false, bypassCustomProtocolHandlers: true, redirect: 'manual',
        });
        outgoing.once('redirect', () => stop('redirect_rejected'));
        outgoing.on('error', () => stop('proxy_connection_failed'));
        outgoing.on('login', (auth, callback) => {
          if (auth.isProxy) stop('proxy_auth_required');
          else callback(); // Do not provide credential prompts or origin auth retries.
        });
        outgoing.once('response', response => {
          if (done) { response.destroy(); return; }
          incoming = response;
          incoming.on('error', () => stop('proxy_connection_failed'));
          if ([301, 302, 303, 307, 308].includes(incoming.statusCode) && incoming.headers?.location) {
            stop('redirect_rejected');
            return;
          }
          if (incoming.statusCode === 407) { stop('proxy_auth_required'); return; }
          try {
            const responseHeaders = new Headers();
            for (const [name, value] of Object.entries(incoming.headers || {})) {
              for (const entry of Array.isArray(value) ? value : [value]) responseHeaders.append(name, entry);
            }
            const bodyless = [204, 205, 304].includes(incoming.statusCode);
            let responseBody = null;
            if (!bodyless) {
              const reader = Readable.toWeb(incoming).getReader();
              responseBody = new ReadableStream({
                start(value) { controller = value; },
                async pull(value) {
                  try {
                    const { done: end, value: chunk } = await reader.read();
                    if (done) return;
                    if (end) { done = true; cleanup(); value.close(); }
                    else value.enqueue(chunk);
                  } catch { stop('proxy_connection_failed'); }
                },
                cancel() { stop(); return reader.cancel().catch(() => {}); },
              });
            }
            const result = new Response(responseBody, { status: incoming.statusCode, headers: responseHeaders });
            clearTimeout(timer); // This is the header budget. Callers enforce the body deadline.
            if (bodyless) { done = true; cleanup(); incoming.resume(); }
            resolve(result);
          } catch {
            controller = undefined;
            stop('proxy_connection_failed');
          }
        });
        outgoing.end(body);
      } catch { stop('proxy_connection_failed'); }
    });
  }

  return { resolveRoute, request, checkConnectivity };
}
