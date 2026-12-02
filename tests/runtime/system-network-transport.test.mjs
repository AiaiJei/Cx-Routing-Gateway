import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import nodeNet from 'node:net';
import { Readable } from 'node:stream';
import { resolveSystemProxyRoute } from '../../packages/shared/src/system-proxy-policy.mjs';
import { createSystemNetworkTransport } from '../../apps/desktop/electron/system-network-transport.mjs';

function fixture({ proxyRules = 'DIRECT', statusCode = 200, headers = {}, chunks = ['ok'], requestError, neverRespond = false, resolveNever = false, stallBody = false } = {}) {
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
      request.end = (body) => {
        if (body !== undefined) request.write(body);
        if (neverRespond) return;
        if (requestError) return queueMicrotask(() => request.emit('error', requestError));
        const response = stallBody ? new Readable({ read() {} }) : Readable.from(chunks.map((chunk) => Buffer.from(chunk)));
        response.statusCode = statusCode;
        response.headers = headers;
        responses.push(response);
        queueMicrotask(() => request.emit('response', response));
      };
      request.abort = () => { calls.push({ kind: 'abort' }); request.emit('abort'); };
      return request;
    },
  };
  return { calls, net, session, responses, resolveSystemProxyRoute };
}

test('resolves the system proxy separately for each exact URL and timeout', async () => {
  const { calls, net, session } = fixture({ proxyRules: 'PROXY proxy.example:8080' });
  const transport = createSystemNetworkTransport({ session, net, resolveSystemProxyRoute });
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

test('requires an injected packaged policy parser and sanitizes malformed route and header errors', async () => {
  const fixtureDirect = fixture();
  assert.throws(() => createSystemNetworkTransport({ session: fixtureDirect.session, net: fixtureDirect.net }), { code: 'invalid_network_request' });
  const invalidParser = createSystemNetworkTransport({
    ...fixtureDirect,
    resolveSystemProxyRoute: () => { throw new Error('private parser path'); },
  });
  await assert.rejects(invalidParser.resolveRoute('https://api.example', 1000), error => {
    assert.equal(error.code, 'invalid_proxy_configuration');
    assert.doesNotMatch(error.message, /private parser path/);
    return true;
  });
  await assert.rejects(createSystemNetworkTransport(fixtureDirect).request('https://api.example', {
    timeoutMs: 1000, headers: { authorization: 'Bearer fixture\nprivate-path' },
  }), { code: 'invalid_network_request' });
});

test('uses the supplied isolated Session, disables cookies and forwards request options and body', async () => {
  const { calls, net, session } = fixture();
  const transport = createSystemNetworkTransport({ session, net, resolveSystemProxyRoute });
  const response = await transport.request('https://api.example/v1', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer test' }, body: '{"x":1}', timeoutMs: 5000,
  });
  assert.equal(await response.text(), 'ok');
  const options = calls.find((call) => call.kind === 'request').options;
  assert.equal(options.session, session);
  assert.equal(options.useSessionCookies, false);
  assert.equal(options.redirect, 'manual');
  assert.equal(options.method, 'POST');
  assert.deepEqual(options.headers, { 'content-type': 'application/json', authorization: 'Bearer test' });
  assert.deepEqual(calls.find((call) => call.kind === 'write'), { kind: 'write', body: '{"x":1}' });
});

test('returns streamed response bytes, status, and response headers', async () => {
  const { net, session } = fixture({ statusCode: 206, headers: { 'content-type': 'text/plain' }, chunks: ['part ', 'two'] });
  const response = await createSystemNetworkTransport({ session, net, resolveSystemProxyRoute }).request('https://api.example/stream', { timeoutMs: 5000 });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('content-type'), 'text/plain');
  assert.equal(await response.text(), 'part two');
});

test('rejects invalid timeout, caller abort, proxy errors, and redirects with safe categories', async () => {
  const fixtureProxy = fixture({ proxyRules: 'PROXY proxy.example:80', requestError: Object.assign(new Error('proxy secret / private path'), { code: 'ECONNREFUSED' }) });
  const transport = createSystemNetworkTransport(fixtureProxy);
  await assert.rejects(transport.request('https://api.example', { timeoutMs: 0 }), { code: 'network_timeout' });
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

test('bounds PAC lookup separately from the provider response-header budget', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fake = fixture({ resolveNever: true });
  const transport = createSystemNetworkTransport({ ...fake, proxyResolutionTimeoutMs: 15 });
  const route = transport.resolveRoute('https://api.example', 120_000);
  const rejected = assert.rejects(route, { code: 'network_timeout' });
  await Promise.resolve();
  assert.deepEqual(fake.calls, [{ kind: 'resolve', url: 'https://api.example/' }]);
  t.mock.timers.tick(15);
  // Run microtasks once before checking; avoid hanging if the cap is missing.
  const timedOut = await Promise.race([rejected.then(() => true), new Promise(resolve => setImmediate(() => resolve(false)))]);
  assert.equal(timedOut, true);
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

test('caller abort and reader cancellation close an in-flight Electron body', async () => {
  const target = 'https://api.example/v1';
  for (const cancelFromCaller of [false, true]) {
    const fake = fixture({ stallBody: true });
    const controller = new AbortController();
    const response = await createSystemNetworkTransport(fake).request(target, {
      timeoutMs: 300_000, signal: controller.signal,
    });
    const reader = response.body.getReader();
    if (cancelFromCaller) {
      const reading = reader.read();
      controller.abort();
      await assert.rejects(reading, { code: 'request_aborted' });
    } else {
      await reader.cancel();
    }
    assert.equal(fake.responses[0].destroyed, true);
    assert.equal(fake.calls.filter(call => call.kind === 'abort').length, 1);
  }
});

test('checks direct or proxy transport connectivity without issuing HTTP model requests', async t => {
  let proxyConnections = 0;
  const localProxy = nodeNet.createServer(socket => { proxyConnections++; socket.destroy(); });
  await new Promise(resolve => localProxy.listen(0, '127.0.0.1', resolve));
  t.after(() => localProxy.close());
  const localProxyPort = localProxy.address().port;
  const target = 'https://api.example/v1/chat/completions';

  const directFixture = fixture({ proxyRules: 'DIRECT' });
  const directTransport = createSystemNetworkTransport(directFixture);
  let directCalls = 0;
  assert.equal(await directTransport.checkConnectivity(target, ['1.1.1.1'], 1000, undefined, async (remaining, addresses) => {
    directCalls++;
    assert.ok(remaining > 0);
    assert.deepEqual(addresses, ['1.1.1.1']);
    return true;
  }), true);
  assert.equal(directCalls, 1);
  assert.equal(directFixture.calls.some(call => call.kind === 'request'), false);

  const proxyFixture = fixture({ proxyRules: 'PROXY 127.0.0.1:' + localProxyPort });
  const proxyTransport = createSystemNetworkTransport(proxyFixture);
  assert.equal(await proxyTransport.checkConnectivity(target, ['1.1.1.1'], 1000, undefined, async () => {
    throw new Error('proxy-only route must not silently direct');
  }), true);
  for (let attempt = 0; attempt < 20 && proxyConnections === 0; attempt++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(proxyConnections, 1);
  assert.equal(proxyFixture.calls.some(call => call.kind === 'request'), false);

  const temporary = nodeNet.createServer();
  await new Promise(resolve => temporary.listen(0, '127.0.0.1', resolve));
  const closedPort = temporary.address().port;
  await new Promise(resolve => temporary.close(resolve));
  const proxyOnly = createSystemNetworkTransport(fixture({ proxyRules: 'PROXY 127.0.0.1:' + closedPort }));
  let forbiddenDirectChecks = 0;
  assert.equal(await proxyOnly.checkConnectivity(target, ['1.1.1.1'], 1000, undefined, async () => {
    forbiddenDirectChecks++;
    return true;
  }), false);
  assert.equal(forbiddenDirectChecks, 0);

  const pacFallback = createSystemNetworkTransport(fixture({ proxyRules: 'PROXY 127.0.0.1:' + closedPort + '; DIRECT' }));
  let authorizedFallbackChecks = 0;
  assert.equal(await pacFallback.checkConnectivity(target, ['1.1.1.1'], 1000, undefined, async (remaining, addresses) => {
    authorizedFallbackChecks++;
    assert.ok(remaining > 0);
    assert.deepEqual(addresses, ['1.1.1.1']);
    return true;
  }), true);
  assert.equal(authorizedFallbackChecks, 1);
});
