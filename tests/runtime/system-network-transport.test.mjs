import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { createSystemNetworkTransport } from '../../apps/desktop/electron/system-network-transport.mjs';

function fixture({ proxyRules = 'DIRECT', statusCode = 200, headers = {}, chunks = ['ok'], requestError, neverRespond = false, resolveNever = false } = {}) {
  const calls = [];
  const responses = [];
  const session = {
    resolveProxy: async (url) => { calls.push({ kind: 'resolve', url }); if (resolveNever) return new Promise(() => {}); return proxyRules; },
  };
  const net = {
    request: (options) => {
      calls.push({ kind: 'request', options });
      const request = new EventEmitter();
      request.write = (body) => { calls.push({ kind: 'write', body }); };
      request.end = () => {
        if (neverRespond) return;
        if (requestError) return queueMicrotask(() => request.emit('error', requestError));
        const response = Readable.from(chunks.map((chunk) => Buffer.from(chunk)));
        response.statusCode = statusCode;
        response.headers = headers;
        responses.push(response);
        queueMicrotask(() => request.emit('response', response));
      };
      request.abort = () => { calls.push({ kind: 'abort' }); request.emit('abort'); };
      return request;
    },
  };
  return { calls, net, session, responses };
}

test('resolves the system proxy separately for each exact URL and timeout', async () => {
  const { calls, net, session } = fixture({ proxyRules: 'PROXY proxy.example:8080' });
  const transport = createSystemNetworkTransport({ session, net });
  assert.deepEqual(await transport.resolveRoute('https://one.example/a', 1200), {
    type: 'proxy', proxies: [{ scheme: 'http', host: 'proxy.example', port: 8080 }],
  });
  assert.deepEqual(await transport.resolveRoute('https://two.example/b', 2300), {
    type: 'proxy', proxies: [{ scheme: 'http', host: 'proxy.example', port: 8080 }],
  });
  assert.deepEqual(calls, [
    { kind: 'resolve', url: 'https://one.example/a' },
    { kind: 'resolve', url: 'https://two.example/b' },
  ]);
});

test('uses the supplied isolated Session, disables cookies and forwards request options and body', async () => {
  const { calls, net, session } = fixture();
  const transport = createSystemNetworkTransport({ session, net });
  const response = await transport.request('https://api.example/v1', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer test' }, body: '{"x":1}', timeoutMs: 5000,
  });
  assert.equal(await response.text(), 'ok');
  const options = calls.find((call) => call.kind === 'request').options;
  assert.equal(options.session, session);
  assert.equal(options.useSessionCookies, false);
  assert.equal(options.redirect, 'error');
  assert.equal(options.method, 'POST');
  assert.deepEqual(options.headers, { 'content-type': 'application/json', authorization: 'Bearer test' });
  assert.deepEqual(calls.find((call) => call.kind === 'write'), { kind: 'write', body: '{"x":1}' });
});

test('returns streamed response bytes, status, and response headers', async () => {
  const { net, session } = fixture({ statusCode: 206, headers: { 'content-type': 'text/plain' }, chunks: ['part ', 'two'] });
  const response = await createSystemNetworkTransport({ session, net }).request('https://api.example/stream', { timeoutMs: 5000 });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('content-type'), 'text/plain');
  assert.equal(await response.text(), 'part two');
});

test('rejects invalid timeout, caller abort, proxy errors, and redirects with safe categories', async () => {
  const fixtureProxy = fixture({ proxyRules: 'PROXY proxy.example:80', requestError: Object.assign(new Error('proxy secret / private path'), { code: 'ECONNREFUSED' }) });
  const transport = createSystemNetworkTransport(fixtureProxy);
  await assert.rejects(transport.request('https://api.example', { timeoutMs: 0 }), { code: 'network_timeout' });
  const resolveTimeoutFixture = fixture({ resolveNever: true });
  await assert.rejects(createSystemNetworkTransport(resolveTimeoutFixture).request('https://api.example', { timeoutMs: 15 }), { code: 'network_timeout' });
  assert.equal(resolveTimeoutFixture.calls.some((call) => call.kind === 'request'), false);
  const timeoutFixture = fixture({ neverRespond: true });
  await assert.rejects(createSystemNetworkTransport(timeoutFixture).request('https://api.example', { timeoutMs: 15 }), { code: 'network_timeout' });
  await assert.rejects(transport.request('https://api.example', { timeoutMs: 1000 }), (error) => {
    assert.equal(error.code, 'proxy_connection_failed');
    assert.doesNotMatch(error.message, /secret|private|ECONNREFUSED/);
    return true;
  });

  const abortFixture = fixture({ neverRespond: true });
  const abortTransport = createSystemNetworkTransport(abortFixture);
  const controller = new AbortController();
  const pending = abortTransport.request('https://api.example', { timeoutMs: 5000, signal: controller.signal });
  while (!abortFixture.calls.some((call) => call.kind === 'request')) await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(pending, { code: 'request_aborted' });
  assert.ok(abortFixture.calls.some((call) => call.kind === 'abort'));

  const redirectFixture = fixture({ statusCode: 302, headers: { location: 'https://other.example/' } });
  await assert.rejects(createSystemNetworkTransport(redirectFixture).request('https://api.example', { timeoutMs: 5000 }), { code: 'redirect_rejected' });
});

test('returns bodyless Web Responses and drains their Electron response streams', async () => {
  for (const statusCode of [204, 205, 304]) {
    const fixtureResponse = fixture({ statusCode, chunks: ['ignored body'] });
    const response = await createSystemNetworkTransport(fixtureResponse).request('https://api.example/bodyless', { timeoutMs: 5000 });
    assert.equal(response.status, statusCode);
    assert.equal(response.body, null);
    assert.equal(await response.text(), '');
    const incoming = fixtureResponse.responses[0];
    for (let attempt = 0; attempt < 20 && !incoming.readableEnded && !incoming.destroyed; attempt++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.ok(incoming.readableEnded || incoming.destroyed, `status ${statusCode} response stream was not cleaned up`);
  }
});
