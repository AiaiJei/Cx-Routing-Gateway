import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dns from 'node:dns/promises';
import { performance } from 'node:perf_hooks';
import { validateUpstreamDestination } from '../../../packages/shared/src/destination-policy.mjs';
import { createClientKeyService } from './client-key-service.mjs';
import { saveRouteBatch } from './route-service.mjs';
import { updateRouteCapabilities } from '../../../packages/shared/src/model-capabilities.cjs';
import { updateRouteReasoning } from '../../../packages/shared/src/reasoning-policy.mjs';

const MAX_BODY = 1024 * 1024;
const protocols = new Set(['Res', 'Mes', 'Chat']);
const defaultProfiles = { Res: { providerId: 'openai', apiProfile: 'openai-responses-v1' }, Mes: { providerId: 'anthropic', apiProfile: 'anthropic-messages-2026-10-21' }, Chat: { providerId: 'openai', apiProfile: 'openai-chat-completions-v1' } };
function upstreamUrl(baseUrl, endpoint) { const base = baseUrl.replace(/\/$/, ''); return base.endsWith('/v1') && endpoint.startsWith('/v1/') ? `${base}${endpoint.slice(3)}` : `${base}${endpoint}`; }

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(body));
}

async function bodyOf(req) {
  let size = 0;
  let data = '';
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw Object.assign(new Error('Request body too large'), { statusCode: 413 });
    data += chunk;
  }
  if (!data) return {};
  try { return JSON.parse(data); } catch { throw Object.assign(new Error('Invalid JSON'), { statusCode: 400 }); }
}

function publicState(config) {
  return { ...config, settings: { ...config.settings, networkPolicy: 'system' }, clientKeys: config.clientKeys.map(({ keyHash, secretRef, ...key }) => key) };
}

function requireProtocol(value) {
  if (!protocols.has(value)) throw Object.assign(new Error('Unsupported protocol'), { statusCode: 400 });
}

function profileFor(protocol, input = {}) {
  const defaults = defaultProfiles[protocol];
  const providerId = String(input.providerId || defaults.providerId).trim();
  const apiProfile = String(input.apiProfile || defaults.apiProfile).trim();
  if (!/^[a-z0-9][a-z0-9._-]{1,99}$/i.test(providerId) || !/^[a-z0-9][a-z0-9._-]{1,119}$/i.test(apiProfile)) throw Object.assign(new Error('Invalid upstream profile'), { statusCode: 400 });
  return { providerId, apiProfile };
}

async function validateBaseUrl(raw, allowPrivateNetwork = false, lookup = dns.lookup, approvedAddresses = []) {
  return validateUpstreamDestination(raw, { trustedPrivateNetwork: allowPrivateNetwork, lookup, approvedAddresses });
}

const retryableNetworkErrors = new Set(['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL', 'EPIPE', 'ETIMEDOUT', 'ECONNABORTED', 'ERR_SOCKET_CONNECTION_TIMEOUT']);
const dnsErrors = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ENODATA', 'EAI_FAIL', 'EAI_NONAME', 'EAI_NODATA', 'dns_resolution_failed']);

function requestJsonAtAddress(target, headers, address, timeoutMs) {
  const transport = target.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    let settled = false;
    let size = 0;
    let data = '';
    let timer;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      callback(value);
    };
    const request = transport.request({
      protocol: target.protocol,
      hostname: address,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method: 'GET',
      headers: { ...headers, host: target.host },
      servername: target.hostname,
      timeout: timeoutMs,
    }, (response) => {
      if (response.statusCode < 200 || response.statusCode >= 300) {
        response.resume();
        return finish(reject, Object.assign(new Error('Upstream returned a non-success status'), { code: 'upstream_http_error', upstreamStatus: response.statusCode }));
      }
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        if (settled) return;
        size += Buffer.byteLength(chunk);
        if (size > MAX_BODY) {
          request.destroy(Object.assign(new Error('Upstream response too large'), { code: 'response_too_large' }));
          return;
        }
        data += chunk;
      });
      response.on('aborted', () => finish(reject, Object.assign(new Error('Upstream response was interrupted'), { code: 'ECONNRESET' })));
      response.on('error', error => finish(reject, error));
      response.on('end', () => {
        if (settled) return;
        try { finish(resolve, JSON.parse(data)); }
        catch { finish(reject, Object.assign(new Error('Invalid upstream response'), { code: 'invalid_response' })); }
      });
    });
    request.on('timeout', () => request.destroy(Object.assign(new Error('Upstream timeout'), { code: 'timeout' })));
    request.on('error', error => finish(reject, error));
    timer = setTimeout(() => request.destroy(Object.assign(new Error('Upstream timeout'), { code: 'timeout' })), timeoutMs);
    timer.unref?.();
    request.end();
  });
}

async function requestJsonAtApprovedAddress(rawUrl, headers, approvedAddresses, timeoutMs = 5000) {
  const target = new URL(rawUrl);
  const addresses = [...new Set(Array.isArray(approvedAddresses) ? approvedAddresses : [])];
  if (!addresses.length) throw Object.assign(new Error('Upstream host did not resolve'), { code: 'dns' });
  const deadline = performance.now() + timeoutMs;
  for (let index = 0; index < addresses.length; index += 1) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw Object.assign(new Error('Upstream timeout'), { code: 'timeout' });
    try { return await requestJsonAtAddress(target, headers, addresses[index], remaining); }
    catch (error) {
      if (!retryableNetworkErrors.has(error?.code) || index === addresses.length - 1 || performance.now() >= deadline) throw error;
    }
  }
  throw Object.assign(new Error('Upstream unavailable'), { code: 'network' });
}

function raceWithDeadline(work, deadline) {
  const remaining = Math.ceil(deadline - performance.now());
  if (remaining <= 0) return Promise.reject(Object.assign(new Error('Upstream timeout'), { code: 'timeout' }));
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('Upstream timeout'), { code: 'timeout' })), remaining);
  });
  return Promise.race([Promise.resolve().then(work), timeout]).finally(() => clearTimeout(timer));
}

async function requestModelsThroughProxy(transport, url, headers, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await transport.request(url, { method: 'GET', headers, timeoutMs, signal: controller.signal });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw Object.assign(new Error('Upstream returned a non-success status'), { code: 'upstream_http_error', upstreamStatus: response.status });
    }
    if (!response.body) throw Object.assign(new Error('Invalid upstream model response'), { code: 'invalid_response' });
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    let data = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BODY) throw Object.assign(new Error('Upstream response too large'), { code: 'response_too_large' });
        data += decoder.decode(value, { stream: true });
      }
    } finally { await reader.cancel().catch(() => {}); }
    try { return JSON.parse(data + decoder.decode()); }
    catch { throw Object.assign(new Error('Invalid upstream model response'), { code: 'invalid_response' }); }
  } catch (error) {
    if (controller.signal.aborted) throw Object.assign(new Error('Upstream timeout'), { code: 'timeout' });
    throw error;
  } finally { clearTimeout(timer); }
}

function upstreamFailure(error) {
  const source = String(error?.code || '');
  if (source === 'destination_changed') return { error: 'destination_changed' };
  if (source === 'destination_untrusted') return { error: 'destination_untrusted' };
  if (source === 'upstream_http_error' && Number.isInteger(error.upstreamStatus)) return { error: 'upstream_http_error', upstreamStatus: error.upstreamStatus };
  if (['system_proxy_resolution_failed', 'invalid_proxy_configuration', 'proxy_connection_failed', 'proxy_auth_required', 'redirect_rejected'].includes(source)) return { error: source };
  if (source === 'network_timeout' || source === 'timeout' || source === 'ETIMEDOUT' || source === 'ERR_SOCKET_CONNECTION_TIMEOUT') return { error: 'timeout' };
  if (dnsErrors.has(source)) return { error: 'dns' };
  if (source.startsWith('ERR_TLS_') || source.startsWith('ERR_SSL_') || source.startsWith('CERT_') || source.startsWith('SELF_SIGNED_') || source.startsWith('UNABLE_TO_VERIFY_')) return { error: 'tls' };
  if (retryableNetworkErrors.has(source)) return { error: 'connection' };
  if (source === 'invalid_response' || source === 'response_too_large') return { error: 'invalid_response' };
  return { error: 'unavailable' };
}

function storageFailure(error) {
  const code = error?.code;
  if (code === 'CONFIG_STORE_BUSY' || code === 'EBUSY') return { status: 503, error: 'storage_busy' };
  if (['EPERM', 'EACCES', 'EROFS'].includes(code)) return { status: 500, error: 'storage_unwritable' };
  if (code === 'ENOSPC') return { status: 507, error: 'storage_full' };
  return { status: 500, error: 'internal_error' };
}

function authorize(req, controlToken) {
  if (!controlToken) return;
  const value = req.headers.authorization;
  if (value !== `Bearer ${controlToken}`) throw Object.assign(new Error('Unauthorized'), { statusCode: 401 });
}

export function createControlServer({ store, vault, controlToken = process.env.CXRG_CONTROL_TOKEN, allowUnauthenticated = false, dnsLookup = dns.lookup, systemNetworkTransport, upstreamTestTimeoutMs = 5000 } = {}) {
  if (!store || !vault) throw new Error('Control server requires store and vault');
  if (!Number.isFinite(upstreamTestTimeoutMs) || upstreamTestTimeoutMs < 1 || upstreamTestTimeoutMs > 30_000) throw new Error('Invalid upstream test timeout');
  if (!controlToken && !allowUnauthenticated) throw new Error('CXRG_CONTROL_TOKEN is required for local-control');
  const clientKeys = createClientKeyService({ store, vault });
  async function saveUpstreamCheck(upstreamId, lastCheck, successfulModels) {
    await store.update(config => ({
      ...config,
      upstreams: config.upstreams.map(item => item.id !== upstreamId ? item : {
        ...item,
        lastCheck,
        ...(successfulModels === undefined ? {} : { models: successfulModels, lastCheckedAt: lastCheck.attemptedAt }),
      }),
    }));
  }
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const parts = url.pathname.split('/').filter(Boolean);
      if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { status: 'ok', service: 'local-control' });
      authorize(req, allowUnauthenticated ? undefined : controlToken);
      if (req.method === 'GET' && url.pathname === '/v1/control/state') return send(res, 200, publicState(await store.read()));
      if (req.method === 'GET' && url.pathname === '/v1/control/logs') {
        const config = await store.read();
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 100), 1), 500);
        const status = url.searchParams.get('status');
        const logs = config.usage.filter((item) => !status || item.status === status).slice(-limit).reverse();
        return send(res, 200, { logs });
      }
      if (req.method === 'DELETE' && url.pathname === '/v1/control/logs') {
        let removedCount = 0;
        try {
          await store.update((config) => {
            removedCount = config.usage.length;
            return { ...config, usage: [] };
          });
        } catch (error) {
          const failure = storageFailure(error);
          return send(res, failure.status, { error: failure.error });
        }
        return send(res, 200, { deleted: true, removedCount });
      }
      if (req.method === 'GET' && url.pathname === '/v1/control/metrics') {
        const usage = (await store.read()).usage || [];
        const completed = usage.filter((item) => item.status === 'completed').length;
        const rejected = usage.filter((item) => item.status === 'rejected').length;
        const failed = usage.filter((item) => item.status === 'failed').length;
        const timed = usage.filter((item) => typeof item.durationMs === 'number');
        return send(res, 200, { total: usage.length, completed, rejected, failed, avgDurationMs: timed.length ? Math.round(timed.reduce((sum, item) => sum + item.durationMs, 0) / timed.length) : null });
      }
      if (parts[0] !== 'v1' || parts[1] !== 'control') return send(res, 404, { error: 'not_found' });

      if (req.method === 'PATCH' && parts[2] === 'settings' && parts.length === 3) {
        const input = await bodyOf(req);
        if (input.usageRetentionCount !== undefined && (!Number.isInteger(input.usageRetentionCount) || input.usageRetentionCount < 1 || input.usageRetentionCount > 100_000)) throw Object.assign(new Error('Invalid usage retention count'), { statusCode: 400 });
        const next = await store.update((value) => ({ ...value, settings: { ...value.settings, ...(input.usageRetentionCount === undefined ? {} : { usageRetentionCount: input.usageRetentionCount }) } }));
        return send(res, 200, { settings: next.settings });
      }

      if (req.method === 'POST' && parts[2] === 'upstreams' && parts.length === 3) {
        const input = await bodyOf(req);
        const upstreamProtocol = input.protocol || 'Chat';
        requireProtocol(upstreamProtocol);
        const profile = profileFor(upstreamProtocol, input);
        const destination = await validateBaseUrl(input.baseUrl, input.allowPrivateNetwork === true, dnsLookup);
        const credentialRef = input.apiKey ? await vault.put(input.apiKey) : undefined;
        const upstream = { id: `up_${crypto.randomUUID()}`, name: String(input.name || 'Upstream'), baseUrl: input.baseUrl.replace(/\/$/, ''), protocol: upstreamProtocol, ...profile, credentialRef, trustedPrivateNetwork: input.allowPrivateNetwork === true, approvedAddresses: destination.addresses, enabled: input.enabled !== false, models: [] };
        await store.update((config) => ({ ...config, upstreams: [...config.upstreams, upstream] }));
        return send(res, 201, upstream);
      }
      if (req.method === 'POST' && url.pathname === '/v1/control/routes/batch') {
        const input = await bodyOf(req);
        const { inboundProtocol, outboundProtocol, targets, failover } = input;
        requireProtocol(inboundProtocol);
        requireProtocol(outboundProtocol);
        if (!Array.isArray(targets) || !targets.length || targets.length > 512) return send(res, 400, { error: 'invalid_targets' });
        if (failover !== undefined && (!failover || !Number.isInteger(failover.failureThreshold) || failover.failureThreshold < 1 || failover.failureThreshold > 100 || !Array.isArray(failover.statusClasses) || !failover.statusClasses.length || failover.statusClasses.some(value => value !== 4 && value !== 5) || new Set(failover.statusClasses).size !== failover.statusClasses.length)) return send(res, 400, { error: 'invalid_failover_policy' });
        let saved;
        await store.update(config => {
          const result = saveRouteBatch(config, input);
          saved = result.routes;
          return result.config;
        });
        return send(res, 200, { routes: saved });
      }
      if (req.method === 'POST' && parts[2] === 'routes' && parts.length === 3) {
        const input = await bodyOf(req);
        requireProtocol(input.inboundProtocol); requireProtocol(input.outboundProtocol);
        const route = updateRouteCapabilities(updateRouteReasoning({ id: `route_${crypto.randomUUID()}`, alias: String(input.alias || ''), inboundProtocol: input.inboundProtocol, outboundProtocol: input.outboundProtocol, upstreamId: input.upstreamId, modelId: String(input.modelId || ''), enabled: input.enabled !== false, allowLossy: input.allowLossy === true }, input), input);
        if (!route.alias || !route.modelId) throw Object.assign(new Error('Route alias and model are required'), { statusCode: 400 });
        await store.update((value) => {
          if (!value.upstreams.some((item) => item.id === route.upstreamId)) throw Object.assign(new Error('Unknown upstream'), { statusCode: 400 });
          if (route.enabled && value.routes.some((item) => item.enabled && item.alias === route.alias && item.inboundProtocol === route.inboundProtocol)) throw Object.assign(new Error('route_conflict'), { statusCode: 409 });
          return { ...value, routes: [...value.routes, route] };
        });
        return send(res, 201, route);
      }
      if ((req.method === 'PATCH' || req.method === 'DELETE') && parts[2] === 'upstreams' && parts[3]) {
        const id = parts[3];
        const config = await store.read();
        const current = config.upstreams.find((item) => item.id === id);
        if (!current) return send(res, 404, { error: 'not_found' });
        if (req.method === 'DELETE') {
          let deletedUpstream;
          await store.update((value) => {
            deletedUpstream = value.upstreams.find((item) => item.id === id);
            if (!deletedUpstream) throw Object.assign(new Error('not_found'), { statusCode: 404 });
            const routes = value.routes
              .filter((route) => route.upstreamId === id || (Array.isArray(route.targets) && route.targets.some((target) => target?.upstreamId === id)))
              .map(({ id: routeId, alias, inboundProtocol }) => ({ id: routeId, alias, inboundProtocol }));
            if (routes.length) throw Object.assign(new Error('upstream_in_use'), { statusCode: 409, routes });
            return { ...value, upstreams: value.upstreams.filter((item) => item.id !== id) };
          });
          if (deletedUpstream.credentialRef) await vault.remove(deletedUpstream.credentialRef);
          return send(res, 200, { id, deleted: true });
        }
        const input = await bodyOf(req);
        if (input.protocol) requireProtocol(input.protocol);
        if (input.baseUrl !== undefined && (typeof input.baseUrl !== 'string' || !input.baseUrl.trim())) throw Object.assign(new Error('Invalid upstream URL'), { statusCode: 400 });
        if (input.apiKey !== undefined && typeof input.apiKey !== 'string') throw Object.assign(new Error('Invalid upstream key'), { statusCode: 400 });
        const baseUrl = input.baseUrl === undefined ? current.baseUrl : input.baseUrl.trim();
        const shouldValidateDestination = input.baseUrl !== undefined || input.allowPrivateNetwork !== undefined;
        const trustedPrivateNetwork = input.allowPrivateNetwork === undefined ? current.trustedPrivateNetwork === true : input.allowPrivateNetwork === true;
        let destination;
        if (shouldValidateDestination) {
          if (typeof baseUrl !== 'string' || !baseUrl.trim()) throw Object.assign(new Error('Invalid upstream URL'), { statusCode: 400 });
          try { destination = await validateBaseUrl(baseUrl, trustedPrivateNetwork, dnsLookup); }
          catch (error) { if (!error.statusCode) error.statusCode = 400; throw error; }
        }
        const replacementCredentialRef = input.apiKey ? await vault.put(input.apiKey) : undefined;
        let replacedCredentialRef;
        let updatedUpstream;
        try {
          await store.update((value) => {
            const latest = value.upstreams.find((item) => item.id === id);
            if (!latest) throw Object.assign(new Error('not_found'), { statusCode: 404 });
            if (shouldValidateDestination && input.baseUrl === undefined && latest.baseUrl !== current.baseUrl) throw Object.assign(new Error('Upstream changed while validating its destination'), { statusCode: 409 });
            if (input.baseUrl !== undefined && input.allowPrivateNetwork === undefined && (latest.trustedPrivateNetwork === true) !== (current.trustedPrivateNetwork === true)) throw Object.assign(new Error('Upstream trust changed while validating its destination'), { statusCode: 409 });
            const next = { ...latest, ...Object.fromEntries(['name', 'baseUrl', 'protocol', 'enabled'].filter((key) => input[key] !== undefined).map((key) => [key, input[key]])) };
            if (input.protocol) Object.assign(next, profileFor(input.protocol, input));
            else if (input.providerId !== undefined || input.apiProfile !== undefined) Object.assign(next, profileFor(latest.protocol, { providerId: input.providerId ?? latest.providerId, apiProfile: input.apiProfile ?? latest.apiProfile }));
            if (destination) {
              next.baseUrl = baseUrl.replace(/\/$/, '');
              next.approvedAddresses = destination.addresses;
              next.trustedPrivateNetwork = trustedPrivateNetwork;
            }
            if (input.allowPrivateNetwork !== undefined) next.trustedPrivateNetwork = input.allowPrivateNetwork === true;
            if (replacementCredentialRef) {
              replacedCredentialRef = latest.credentialRef;
              next.credentialRef = replacementCredentialRef;
            }
            updatedUpstream = next;
            return { ...value, upstreams: value.upstreams.map((item) => item.id === id ? next : item) };
          });
        } catch (error) {
          if (replacementCredentialRef) await vault.remove(replacementCredentialRef).catch(() => {});
          throw error;
        }
        if (replacementCredentialRef && replacedCredentialRef) await vault.remove(replacedCredentialRef).catch(() => {});
        return send(res, 200, updatedUpstream);
      }
      if (req.method === 'PATCH' && parts[2] === 'routes' && parts[3]) {
        const id = parts[3];
        const input = await bodyOf(req);
        if (input.inboundProtocol) requireProtocol(input.inboundProtocol);
        if (input.outboundProtocol) requireProtocol(input.outboundProtocol);
        let updatedRoute;
        await store.update((value) => {
          const current = value.routes.find((item) => item.id === id);
          if (!current) throw Object.assign(new Error('not_found'), { statusCode: 404 });
          const next = updateRouteCapabilities(updateRouteReasoning({ ...current, ...Object.fromEntries(['alias', 'inboundProtocol', 'outboundProtocol', 'upstreamId', 'modelId', 'enabled', 'allowLossy'].filter((key) => input[key] !== undefined).map((key) => [key, input[key]])) }, input), input);
          if (!next.alias || !next.modelId) throw Object.assign(new Error('Route alias and model are required'), { statusCode: 400 });
          if (!value.upstreams.some((item) => item.id === next.upstreamId) || (next.targets !== undefined && (!Array.isArray(next.targets) || next.targets.some((target) => !target || !value.upstreams.some((item) => item.id === target.upstreamId))))) throw Object.assign(new Error('Unknown upstream'), { statusCode: 400 });
          if (next.enabled && value.routes.some((item) => item.id !== id && item.enabled && item.alias === next.alias && item.inboundProtocol === next.inboundProtocol)) throw Object.assign(new Error('route_conflict'), { statusCode: 409 });
          updatedRoute = next;
          return { ...value, routes: value.routes.map((item) => item.id === id ? next : item) };
        });
        return send(res, 200, updatedRoute);
      }
      if (req.method === 'DELETE' && parts[2] === 'routes' && parts[3]) {
        const id = parts[3];
        const config = await store.read();
        if (!config.routes.some((item) => item.id === id)) return send(res, 404, { error: 'not_found' });
        await store.update((value) => ({ ...value, routes: value.routes.filter((item) => item.id !== id) }));
        return send(res, 200, { id, deleted: true });
      }
      if (req.method === 'POST' && parts[2] === 'upstreams' && parts[3] && parts[4] === 'test') {
        const config = await store.read();
        const upstream = config.upstreams.find((item) => item.id === parts[3]);
        if (!upstream) return send(res, 404, { error: 'not_found' });
        const attemptedAt = new Date().toISOString();
        const recordFailure = async error => {
          const failure = upstreamFailure(error);
          const lastCheck = { status: 'failed', attemptedAt, errorCode: failure.error, ...(failure.upstreamStatus ? { upstreamStatus: failure.upstreamStatus } : {}) };
          await saveUpstreamCheck(upstream.id, lastCheck).catch(() => {});
          return send(res, 502, { ok: false, ...failure });
        };
        const deadline = performance.now() + upstreamTestTimeoutMs;
        const remaining = () => Math.ceil(deadline - performance.now());
        let destination;
        try {
          destination = await raceWithDeadline(() => validateBaseUrl(upstream.baseUrl, upstream.trustedPrivateNetwork === true, dnsLookup, upstream.approvedAddresses || []), deadline);
        } catch (error) {
          if (error.code !== 'destination_changed' && error.code !== 'timeout' && !dnsErrors.has(error.code)) error.code = 'destination_untrusted';
          return recordFailure(error);
        }
        try {
          const headers = {};
          const secret = upstream.credentialRef ? await raceWithDeadline(() => vault.get(upstream.credentialRef), deadline) : undefined;
          if (secret) headers[upstream.protocol === 'Mes' ? 'x-api-key' : 'authorization'] = upstream.protocol === 'Mes' ? secret : `Bearer ${secret}`;
          if (upstream.protocol === 'Mes') headers['anthropic-version'] = '2026-10-21';
          const url = upstreamUrl(upstream.baseUrl, '/v1/models');
          const routeTimeout = remaining();
          if (routeTimeout <= 0) throw Object.assign(new Error('Upstream timeout'), { code: 'timeout' });
          const destinationRoute = systemNetworkTransport ? await systemNetworkTransport.resolveRoute(url, routeTimeout) : { type: 'direct' };
          const requestTimeout = remaining();
          if (requestTimeout <= 0) throw Object.assign(new Error('Upstream timeout'), { code: 'timeout' });
          const payload = destinationRoute.type === 'proxy'
            ? await requestModelsThroughProxy(systemNetworkTransport, url, headers, requestTimeout)
            : await requestJsonAtApprovedAddress(url, headers, destination.addresses, requestTimeout);
          if (!payload || !Array.isArray(payload.data)) return recordFailure(Object.assign(new Error('Invalid upstream model response'), { code: 'invalid_response' }));
          const models = payload.data.map((item) => item?.id).filter((id) => typeof id === 'string' && id.length > 0 && id.length <= 256);
          const lastCheck = { status: 'success', attemptedAt };
          try { await saveUpstreamCheck(upstream.id, lastCheck, models); }
          catch (error) {
            const failure = storageFailure(error);
            return send(res, failure.status, { ok: false, error: 'result_not_saved', storageError: failure.error });
          }
          return send(res, 200, { ok: true, models, checkedAt: attemptedAt });
        } catch (error) {
          return recordFailure(error);
        }
      }
      if (parts[0] === 'v1' && parts[1] === 'control' && parts[2] === 'client-keys') {
        if (parts.length === 3 && req.method === 'GET') return send(res, 200, await clientKeys.list());
        if (parts.length === 3 && req.method === 'POST') return send(res, 201, await clientKeys.create(await bodyOf(req)));
        if (parts.length === 4 && parts[3] === 'match' && req.method === 'POST') return send(res, 200, await clientKeys.match(await bodyOf(req)));
        if (parts.length === 5 && parts[4] === 'secret' && req.method === 'GET') return send(res, 200, await clientKeys.secret(parts[3]));
        if (parts.length === 5 && parts[4] === 'secret' && req.method === 'POST') return send(res, 200, await clientKeys.retain(parts[3], await bodyOf(req)));
        if (parts.length === 5 && parts[4] === 'rotate' && req.method === 'POST') return send(res, 200, await clientKeys.rotate(parts[3]));
        if (parts.length === 5 && parts[4] === 'permanent' && req.method === 'DELETE') return send(res, 200, await clientKeys.delete(parts[3]));
        if (parts.length === 4 && req.method === 'DELETE') return send(res, 200, await clientKeys.revoke(parts[3]));
      }
      return send(res, 404, { error: 'not_found' });
    } catch (error) {
      return send(res, error.statusCode || 500, { error: error.statusCode ? error.message : 'internal_error', ...(error.routes ? { routes: error.routes } : {}) });
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dataDir = process.env.CXRG_DATA_DIR || './.cxrg-data';
  const { ConfigStore } = await import('../../../packages/shared/src/config-store.mjs');
  const { SecretVault } = await import('../../../packages/shared/src/secret-vault.mjs');
  const server = createControlServer({ store: new ConfigStore(`${dataDir}/config.json`), vault: new SecretVault(`${dataDir}/secrets.json`) });
  server.listen(Number(process.env.CXRG_CONTROL_PORT || 4319), '127.0.0.1');
  process.stdin.on('end', () => server.close(() => process.exit(0)));
  process.stdin.resume();
}
