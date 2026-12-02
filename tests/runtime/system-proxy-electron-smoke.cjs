// Run using the Desktop's pinned Electron binary, not Node.
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const { app, net, session } = require('electron');

app.setPath('userData', path.resolve('.tmp', 'system-proxy-smoke-' + randomUUID()));
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('host-resolver-rules', 'MAP cxrg-fallback.invalid 127.0.0.1');
const servers = [];
async function listen(handler) {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return 'http://127.0.0.1:' + server.address().port;
}

async function run() {
  const [{ createSystemNetworkTransport }, { resolveSystemProxyRoute }, { createControlServer }, { createGatewayServer }] = await Promise.all([
    import('../../apps/desktop/electron/system-network-transport.mjs'),
    import('../../packages/shared/src/system-proxy-policy.mjs'),
    import('../../services/local-control/src/server.mjs'),
    import('../../services/gateway/src/server.mjs'),
  ]);
  const hits = [];
  let fallbackHits = 0;
  const proxy = await listen(async (req, res) => {
    try {
      const url = new URL(req.url);
      hits.push([req.method, url.host, url.pathname]);
      res.setHeader('content-type', 'application/json');
      if (url.pathname === '/v1/models') {
        assert.equal(req.headers.authorization, 'Bearer fixture-upstream');
        res.end(JSON.stringify({ data: [{ id: 'via-pac' }] }));
      } else if (url.pathname === '/v1/chat/completions') {
        assert.equal(req.headers.authorization, 'Bearer fixture-upstream');
        let raw = '';
        for await (const part of req) raw += part;
        const body = JSON.parse(raw);
        assert.equal(body.model, 'via-pac');
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: body.messages[0].content } }] }));
      } else if (url.pathname === '/redirect') {
        res.writeHead(302, { location: 'http://cxrg-proxy.invalid/should-not-follow' }).end();
      } else {
        res.writeHead(404).end();
      }
    } catch {
      res.writeHead(500).end();
    }
  });
  const fallbackOrigin = await listen((_req, res) => {
    fallbackHits++;
    res.end('pac-direct-fallback');
  });
  let directHits = 0;
  const directOrigin = await listen((req, res) => {
    directHits++;
    assert.equal(req.url, '/v1/models');
    res.end(JSON.stringify({ data: [{ id: 'pac-direct' }] }));
  });
  const pacBase = await listen((_req, res) => {
    res.setHeader('content-type', 'application/x-ns-proxy-autoconfig');
    res.end('function FindProxyForURL(url, host) { if (host === "cxrg-proxy.invalid") return "PROXY ' + new URL(proxy).host + '"; if (host === "cxrg-fallback.invalid") return "PROXY ' + new URL(proxy).host + '; DIRECT"; return "DIRECT"; }');
  });
  const electronSession = session.fromPartition('cxrg-smoke', { cache: false });
  await electronSession.setProxy({ mode: 'pac_script', pacScript: pacBase + '/proxy.pac' });
  const transport = createSystemNetworkTransport({ session: electronSession, net, resolveSystemProxyRoute });
  const target = 'http://cxrg-proxy.invalid';
  assert.equal((await transport.resolveRoute(target, 5000)).type, 'proxy');
  assert.equal((await transport.resolveRoute('http://cxrg-direct.invalid', 5000)).type, 'direct');
  const directUrl = 'http://cxrg-direct.invalid:' + new URL(directOrigin).port;
  assert.deepEqual((await transport.resolveRoute('http://cxrg-fallback.invalid/pac-fallback', 5000)).fallback, 'direct');

  const clientKey = 'fixture-client';
  let config = {
    upstreams: [
      { id: 'proxy', baseUrl: target, protocol: 'Chat', trustedPrivateNetwork: true, approvedAddresses: ['127.0.0.1'], credentialRef: 'test', enabled: true },
      { id: 'direct', baseUrl: directUrl, protocol: 'Chat', trustedPrivateNetwork: true, approvedAddresses: ['127.0.0.1'], enabled: true },
    ],
    clientKeys: [{ id: 'client', keyHash: createHash('sha256').update(clientKey).digest('hex'), enabled: true }],
    routes: [{ id: 'route', alias: 'fixture', modelId: 'via-pac', inboundProtocol: 'Chat', outboundProtocol: 'Chat', upstreamId: 'proxy', enabled: true }],
    usage: [],
  };
  const store = { read: async () => config, update: async mutator => (config = await mutator(config)) };
  const vault = { get: async () => 'fixture-upstream' };
  const options = { store, vault, systemNetworkTransport: transport, dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }] };
  const control = createControlServer({ ...options, controlToken: 'fixture-control' });
  const gateway = createGatewayServer(options);
  for (const server of [control, gateway]) {
    servers.push(server);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  }
  const checkModels = id => fetch('http://127.0.0.1:' + control.address().port + '/v1/control/upstreams/' + id + '/test', { method: 'POST', headers: { authorization: 'Bearer fixture-control' } });
  const models = await checkModels('proxy');
  assert.equal(models.status, 200, JSON.stringify(await models.clone().json()));
  assert.deepEqual((await models.json()).models, ['via-pac']);
  const direct = await checkModels('direct');
  assert.equal(direct.status, 200, JSON.stringify(await direct.clone().json()));
  assert.deepEqual((await direct.json()).models, ['pac-direct']);
  assert.equal(directHits, 1);
  const reply = await fetch('http://127.0.0.1:' + gateway.address().port + '/v1/chat/completions', {
    method: 'POST', headers: { authorization: 'Bearer ' + clientKey, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'fixture', messages: [{ role: 'user', content: 'local only' }] }),
  });
  assert.equal(reply.status, 200, JSON.stringify(await reply.clone().json()));
  assert.equal((await reply.json()).choices[0].message.content, 'local only');
  await assert.rejects(transport.request(target + '/redirect', { timeoutMs: 5000 }), { code: 'redirect_rejected' });
  const proxyServer = servers[0];
  await new Promise(resolve => { proxyServer.close(resolve); proxyServer.closeAllConnections(); });
  const fallbackUrl = 'http://cxrg-fallback.invalid:' + new URL(fallbackOrigin).port + '/pac-fallback';
  const fallback = await transport.request(fallbackUrl, { timeoutMs: 5000 });
  assert.equal(await fallback.text(), 'pac-direct-fallback');
  assert.equal(fallbackHits, 1);
  assert.deepEqual(hits, [
    ['GET', 'cxrg-proxy.invalid', '/v1/models'],
    ['POST', 'cxrg-proxy.invalid', '/v1/chat/completions'],
    ['GET', 'cxrg-proxy.invalid', '/redirect'],
  ]);
  await assert.rejects(transport.request(target + '/proxy-unavailable', { timeoutMs: 5000 }), { code: 'proxy_connection_failed' });
  console.log('PASS: Electron PAC selects DIRECT/PROXY and its DIRECT fallback; real DIRECT request stays on loopback; proxy receives discovery and routed POST; redirects blocked; unavailable proxy classified.');
}

const watchdog = setTimeout(() => app.exit(2), 20_000);
app.whenReady().then(run).then(() => finish(0), (error) => { console.error(error); finish(1); });
function finish(code) {
  clearTimeout(watchdog);
  for (const server of servers) { server.closeAllConnections(); server.close(); }
  app.exit(code);
}
