import { Readable } from 'node:stream';
import { resolveSystemProxyRoute } from '../../../packages/shared/src/system-proxy-policy.mjs';

function safeError(code) {
  const messages = {
    invalid_network_request: 'Invalid network request',
    invalid_proxy_configuration: 'Invalid system proxy configuration',
    system_proxy_resolution_failed: 'System proxy resolution failed',
    network_timeout: 'Network request timed out',
    request_aborted: 'Network request aborted',
    proxy_connection_failed: 'System proxy connection failed',
    network_request_failed: 'Network request failed',
    redirect_rejected: 'Network redirect rejected',
  };
  return Object.assign(new Error(messages[code] || messages.network_request_failed), { code });
}

function validateUrl(value) {
  if (typeof value !== 'string' || value.length > 8192) throw safeError('invalid_network_request');
  let url;
  try { url = new URL(value); } catch { throw safeError('invalid_network_request'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw safeError('invalid_network_request');
  return url.href;
}

function validateTimeout(timeoutMs) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) throw safeError('network_timeout');
}

function makeHeaders(headers) {
  if (headers === undefined) return {};
  try {
    const normalized = new Headers(headers);
    return Object.fromEntries(normalized.entries());
  } catch { throw safeError('invalid_network_request'); }
}

function makeBody(body) {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string' || Buffer.isBuffer(body) || body instanceof Uint8Array || body instanceof ArrayBuffer) return body;
  throw safeError('invalid_network_request');
}

export function createSystemNetworkTransport({ session, net }) {
  if (!session || typeof session.resolveProxy !== 'function' || !net || typeof net.request !== 'function') {
    throw safeError('invalid_network_request');
  }

  async function resolveRoute(url, timeoutMs) {
    const target = validateUrl(url);
    validateTimeout(timeoutMs);
    let timer;
    try {
      const rules = await Promise.race([
        session.resolveProxy(target),
        new Promise((_, reject) => { timer = setTimeout(() => reject(safeError('network_timeout')), timeoutMs); }),
      ]);
      return resolveSystemProxyRoute(rules);
    } catch (error) {
      if (error?.code === 'network_timeout' || error?.code === 'invalid_proxy_configuration') throw error;
      throw safeError('system_proxy_resolution_failed');
    } finally { clearTimeout(timer); }
  }

  async function request(url, options = {}) {
    const target = validateUrl(url);
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw safeError('invalid_network_request');
    const { method = 'GET', headers, body, timeoutMs, signal } = options;
    validateTimeout(timeoutMs);
    if (typeof method !== 'string' || !/^[A-Z]+$/.test(method)) throw safeError('invalid_network_request');
    const requestHeaders = makeHeaders(headers);
    const requestBody = makeBody(body);
    if (signal !== undefined && (typeof signal.addEventListener !== 'function' || typeof signal.aborted !== 'boolean')) throw safeError('invalid_network_request');
    if (signal?.aborted) throw safeError('request_aborted');
    const deadline = performance.now() + timeoutMs;
    let routeAbort;
    let routeTimer;
    let route;
    try {
      route = await Promise.race([
        resolveRoute(target, timeoutMs),
        new Promise((_, reject) => { routeTimer = setTimeout(() => reject(safeError('network_timeout')), timeoutMs); }),
        ...(signal ? [new Promise((_, reject) => { routeAbort = () => reject(safeError('request_aborted')); signal.addEventListener('abort', routeAbort, { once: true }); })] : []),
      ]);
    } finally {
      clearTimeout(routeTimer);
      if (routeAbort) signal.removeEventListener('abort', routeAbort);
    }
    const remainingTimeout = Math.ceil(deadline - performance.now());
    if (remainingTimeout < 1) throw safeError('network_timeout');
    if (signal?.aborted) throw safeError('request_aborted');

    return new Promise((resolve, reject) => {
      let request;
      let finished = false;
      const fail = (code) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        try { request?.abort(); } catch {}
        reject(safeError(code));
      };
      const onAbort = () => fail('request_aborted');
      const timer = setTimeout(() => fail('network_timeout'), remainingTimeout);
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        request = net.request({
          url: target,
          session,
          useSessionCookies: false,
          redirect: 'error',
          method,
          headers: requestHeaders,
        });
        request.once('error', () => fail(route.type === 'proxy' ? 'proxy_connection_failed' : 'network_request_failed'));
        request.once('response', (incoming) => {
          if (incoming.statusCode >= 300 && incoming.statusCode < 400 && incoming.statusCode !== 304) {
            incoming.destroy?.();
            fail('redirect_rejected');
            return;
          }
          if (finished) { incoming.destroy?.(); return; }
          finished = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          const headersOut = new Headers();
          for (const [name, value] of Object.entries(incoming.headers || {})) {
            if (Array.isArray(value)) for (const entry of value) headersOut.append(name, String(entry));
            else if (value !== undefined) headersOut.set(name, String(value));
          }
          try {
            const bodyless = [204, 205, 304].includes(incoming.statusCode);
            if (bodyless) {
              if (typeof incoming.resume === 'function') incoming.resume();
              else incoming.destroy?.();
            }
            resolve(new Response(bodyless ? null : Readable.toWeb(incoming), { status: incoming.statusCode, headers: headersOut }));
          } catch {
            incoming.destroy?.();
            reject(safeError('network_request_failed'));
          }
        });
        if (requestBody !== undefined) request.write(requestBody);
        request.end();
      } catch { fail(route.type === 'proxy' ? 'proxy_connection_failed' : 'network_request_failed'); }
    });
  }

  return { resolveRoute, request };
}
