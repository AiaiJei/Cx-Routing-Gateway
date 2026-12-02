import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { ConfigStore } from '../../packages/shared/src/config-store.mjs';
import { SecretVault } from '../../packages/shared/src/secret-vault.mjs';
import { createControlServer } from '../../services/local-control/src/server.mjs';

async function jsonRequest(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { 'content-type': 'application/json', ...(options.headers ?? {}) } });
  return { response, body: await response.json() };
}

async function controlFixture(t, prefix = 'cxrg-control-actions-', serverOptions = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const store = new ConfigStore(path.join(dir, 'config.json'));
  const vault = new SecretVault(path.join(dir, 'secrets.json'), 'test-master-key');
  const server = createControlServer({ store, vault, allowUnauthenticated: true, ...serverOptions });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${server.address().port}`, store, vault };
}

test('control API clears all retained logs and persists the removed count', async (t) => {
  const { base, store } = await controlFixture(t, 'cxrg-control-clear-logs-');
  await store.update((config) => ({
    ...config,
    usage: [
      { id: 'log-a', status: 'completed' },
      { id: 'log-b', status: 'failed' },
      { id: 'log-c', status: 'rejected' },
    ],
  }));

  const cleared = await jsonRequest(`${base}/v1/control/logs`, { method: 'DELETE' });
  assert.equal(cleared.response.status, 200);
  assert.deepEqual(cleared.body, { deleted: true, removedCount: 3 });
  assert.deepEqual((await jsonRequest(`${base}/v1/control/logs`)).body.logs, []);
  assert.deepEqual((await new ConfigStore(store.filePath).read()).usage, []);
});

test('control API permanently deletes active and revoked keys while DELETE still revokes', async (t) => {
  const { base } = await controlFixture(t, 'cxrg-control-delete-keys-');
  const active = await jsonRequest(`${base}/v1/control/client-keys`, { method: 'POST', body: JSON.stringify({ name: 'active' }) });
  const revoked = await jsonRequest(`${base}/v1/control/client-keys`, { method: 'POST', body: JSON.stringify({ name: 'revoked' }) });
  assert.equal(active.response.status, 201);
  assert.equal(revoked.response.status, 201);

  const revoke = await jsonRequest(`${base}/v1/control/client-keys/${revoked.body.id}`, { method: 'DELETE' });
  assert.deepEqual(revoke.body, { id: revoked.body.id, enabled: false });

  for (const key of [active.body, revoked.body]) {
    const deleted = await jsonRequest(`${base}/v1/control/client-keys/${key.id}/permanent`, { method: 'DELETE' });
    assert.equal(deleted.response.status, 200);
    assert.deepEqual(deleted.body, { id: key.id, deleted: true });
  }
  assert.deepEqual((await jsonRequest(`${base}/v1/control/state`)).body.clientKeys, []);
});

test('control API blocks upstream deletion for every legacy and target route reference', async (t) => {
  const { base, store } = await controlFixture(t, 'cxrg-control-upstream-references-');
  const routeIds = ['legacy-active', 'legacy-disabled', 'target-active', 'target-disabled'];
  await store.update((config) => ({
    ...config,
    upstreams: [{ id: 'up-a', name: 'Referenced', enabled: true }, { id: 'up-b', name: 'Other', enabled: true }],
    routes: [
      { id: routeIds[0], alias: 'Legacy active', inboundProtocol: 'Chat', upstreamId: 'up-a', enabled: true },
      { id: routeIds[1], alias: 'Legacy disabled', inboundProtocol: 'Mes', upstreamId: 'up-a', enabled: false },
      { id: routeIds[2], alias: 'Target active', inboundProtocol: 'Res', upstreamId: 'up-b', targets: [{ upstreamId: 'up-a', modelId: 'a' }], enabled: true },
      { id: routeIds[3], alias: 'Target disabled', inboundProtocol: 'Chat', upstreamId: 'up-b', targets: [{ upstreamId: 'up-a', modelId: 'b' }], enabled: false },
    ],
  }));

  const deleted = await jsonRequest(`${base}/v1/control/upstreams/up-a`, { method: 'DELETE' });
  assert.equal(deleted.response.status, 409);
  assert.equal(deleted.body.error, 'upstream_in_use');
  assert.deepEqual(deleted.body.routes, [
    { id: routeIds[0], alias: 'Legacy active', inboundProtocol: 'Chat' },
    { id: routeIds[1], alias: 'Legacy disabled', inboundProtocol: 'Mes' },
    { id: routeIds[2], alias: 'Target active', inboundProtocol: 'Res' },
    { id: routeIds[3], alias: 'Target disabled', inboundProtocol: 'Chat' },
  ]);
  assert.equal((await store.read()).upstreams.some((item) => item.id === 'up-a'), true);
});

test('control API serializes route creation against upstream deletion', async (t) => {
  const { base, store } = await controlFixture(t, 'cxrg-control-route-create-race-');
  await store.update((config) => ({ ...config, upstreams: [{ id: 'up-race', name: 'Race', enabled: true }] }));
  const [created, deleted] = await Promise.all([
    jsonRequest(`${base}/v1/control/routes`, { method: 'POST', body: JSON.stringify({ alias: 'race', inboundProtocol: 'Chat', outboundProtocol: 'Chat', upstreamId: 'up-race', modelId: 'model-a' }) }),
    jsonRequest(`${base}/v1/control/upstreams/up-race`, { method: 'DELETE' }),
  ]);
  const config = await store.read();
  const upstreamIds = new Set(config.upstreams.map((item) => item.id));
  for (const route of config.routes) {
    assert.equal(upstreamIds.has(route.upstreamId), true);
    for (const target of route.targets ?? []) assert.equal(upstreamIds.has(target.upstreamId), true);
  }
  assert.ok([201, 400].includes(created.response.status));
  assert.ok([200, 409].includes(deleted.response.status));
});

test('control API serializes route updates against upstream deletion', async (t) => {
  const { base, store } = await controlFixture(t, 'cxrg-control-route-update-race-');
  await store.update((config) => ({
    ...config,
    upstreams: [{ id: 'up-a', name: 'A', enabled: true }, { id: 'up-b', name: 'B', enabled: true }],
    routes: [{ id: 'route-race', alias: 'race', inboundProtocol: 'Chat', outboundProtocol: 'Chat', upstreamId: 'up-b', modelId: 'model-a', enabled: true }],
  }));
  const [updated, deleted] = await Promise.all([
    jsonRequest(`${base}/v1/control/routes/route-race`, { method: 'PATCH', body: JSON.stringify({ upstreamId: 'up-a' }) }),
    jsonRequest(`${base}/v1/control/upstreams/up-a`, { method: 'DELETE' }),
  ]);
  const config = await store.read();
  const upstreamIds = new Set(config.upstreams.map((item) => item.id));
  for (const route of config.routes) {
    assert.equal(upstreamIds.has(route.upstreamId), true);
    for (const target of route.targets ?? []) assert.equal(upstreamIds.has(target.upstreamId), true);
  }
  assert.ok([200, 400].includes(updated.response.status));
  assert.ok([200, 409].includes(deleted.response.status));
});

test('control API manages upstreams, routes, and one-time client key creation', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cxrg-control-'));
  const server = createControlServer({
    store: new ConfigStore(path.join(dir, 'config.json')),
    vault: new SecretVault(path.join(dir, 'secrets.json'), 'test-master-key'), allowUnauthenticated: true,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const upstream = await jsonRequest(`${base}/v1/control/upstreams`, {
    method: 'POST',
    body: JSON.stringify({ name: 'Mock', baseUrl: 'http://127.0.0.1:4321', protocol: 'Chat', apiKey: 'upstream-secret', allowPrivateNetwork: true }),
  });
  assert.equal(upstream.response.status, 201);
  assert.equal(upstream.body.apiKey, undefined);
  assert.equal(upstream.body.credentialRef.length > 0, true);
  assert.equal(upstream.body.providerId, 'openai');
  assert.equal(upstream.body.apiProfile, 'openai-chat-completions-v1');

  const route = await jsonRequest(`${base}/v1/control/routes`, {
    method: 'POST',
    body: JSON.stringify({ alias: 'demo', inboundProtocol: 'Chat', outboundProtocol: 'Chat', upstreamId: upstream.body.id, modelId: 'mock-model' }),
  });
  assert.equal(route.response.status, 201);
  const conflict = await jsonRequest(`${base}/v1/control/routes`, { method: 'POST', body: JSON.stringify({ alias: 'demo', inboundProtocol: 'Chat', outboundProtocol: 'Mes', upstreamId: upstream.body.id, modelId: 'other-model' }) });
  assert.equal(conflict.response.status, 409);
  assert.equal(conflict.body.error, 'route_conflict');

  const key = await jsonRequest(`${base}/v1/control/client-keys`, { method: 'POST', body: JSON.stringify({ name: 'test-client', scope: ['demo'] }) });
  assert.equal(key.response.status, 201);
  assert.match(key.body.key, /^cxrg_/);
  assert.deepEqual(key.body.scope, ['demo']);
  const state = await jsonRequest(`${base}/v1/control/state`);
  assert.equal(state.body.upstreams[0].credentialRef, upstream.body.credentialRef);
  assert.equal(state.body.clientKeys[0].key, undefined);

  const update = await jsonRequest(`${base}/v1/control/upstreams/${upstream.body.id}`, { method: 'PATCH', body: JSON.stringify({ name: 'Mock updated', enabled: false }) });
  assert.equal(update.response.status, 200);
  assert.equal(update.body.name, 'Mock updated');
  const revoke = await jsonRequest(`${base}/v1/control/client-keys/${key.body.id}`, { method: 'DELETE' });
  assert.equal(revoke.response.status, 200);
  const replacement = await jsonRequest(`${base}/v1/control/client-keys/${key.body.id}/rotate`, { method: 'POST', body: JSON.stringify({}) });
  assert.equal(replacement.response.status, 200);
  assert.match(replacement.body.key, /^cxrg_/);
  assert.notEqual(replacement.body.key, key.body.key);
  const routeUpdate = await jsonRequest(`${base}/v1/control/routes/${route.body.id}`, { method: 'PATCH', body: JSON.stringify({ alias: 'demo-updated', enabled: false }) });
  assert.equal(routeUpdate.response.status, 200);
  assert.equal(routeUpdate.body.alias, 'demo-updated');
  const removed = await jsonRequest(`${base}/v1/control/routes/${route.body.id}`, { method: 'DELETE' });
  assert.equal(removed.response.status, 200);
});

test('control API preserves existing private-network trust when an edit omits the trust field', async (t) => {
  const { base, store } = await controlFixture(t, 'cxrg-control-upstream-trust-edit-');
  await store.update((config) => ({ ...config, upstreams: [{ id: 'trusted-edit', name: 'Trusted', baseUrl: 'http://127.0.0.1:4321', protocol: 'Chat', trustedPrivateNetwork: true, approvedAddresses: ['127.0.0.1'], enabled: true }] }));

  const updated = await jsonRequest(`${base}/v1/control/upstreams/trusted-edit`, { method: 'PATCH', body: JSON.stringify({ baseUrl: 'http://127.0.0.1:4322' }) });
  assert.equal(updated.response.status, 200);
  assert.equal(updated.body.baseUrl, 'http://127.0.0.1:4322');
  assert.equal(updated.body.trustedPrivateNetwork, true);
  assert.deepEqual(updated.body.approvedAddresses, ['127.0.0.1']);
});

test('control API rejects an empty upstream Base URL without changing configuration', async (t) => {
  const { base, store } = await controlFixture(t, 'cxrg-control-upstream-empty-url-');
  await store.update((config) => ({ ...config, upstreams: [{ id: 'empty-url', name: 'Configured', baseUrl: 'https://api.example/v1', protocol: 'Chat', enabled: true }] }));

  const updated = await jsonRequest(`${base}/v1/control/upstreams/empty-url`, { method: 'PATCH', body: JSON.stringify({ baseUrl: '' }) });
  assert.equal(updated.response.status, 400);
  assert.equal((await store.read()).upstreams[0].baseUrl, 'https://api.example/v1');
});

test('re-saving the same upstream Base URL refreshes its validated DNS approval', async t => {
  let resolvedAddress = '8.8.8.8';
  const { base, store } = await controlFixture(t, 'cxrg-control-upstream-refresh-dns-', {
    dnsLookup: async () => [{ address: resolvedAddress, family: 4 }],
  });
  const baseUrl = 'https://api.example/v1';
  await store.update(config => ({
    ...config,
    upstreams: [{ id: 'refresh-dns', name: 'Refresh DNS', baseUrl, protocol: 'Chat', trustedPrivateNetwork: false, approvedAddresses: ['8.8.8.8'], enabled: true }],
  }));
  resolvedAddress = '1.1.1.1';

  const updated = await jsonRequest(`${base}/v1/control/upstreams/refresh-dns`, { method: 'PATCH', body: JSON.stringify({ baseUrl }) });

  assert.equal(updated.response.status, 200);
  assert.equal(updated.body.baseUrl, baseUrl);
  assert.deepEqual(updated.body.approvedAddresses, ['1.1.1.1']);
});

test('control API validates the existing destination when private-network trust is revoked', async (t) => {
  const { base, store } = await controlFixture(t, 'cxrg-control-upstream-revoke-trust-', {
    dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
  });
  await store.update((config) => ({ ...config, upstreams: [{ id: 'revoke-trust', name: 'Trusted', baseUrl: 'http://127.0.0.1:4321', protocol: 'Chat', trustedPrivateNetwork: true, approvedAddresses: ['127.0.0.1'], enabled: true }] }));

  const updated = await jsonRequest(`${base}/v1/control/upstreams/revoke-trust`, { method: 'PATCH', body: JSON.stringify({ allowPrivateNetwork: false }) });
  assert.equal(updated.response.status, 400);
  assert.equal((await store.read()).upstreams[0].trustedPrivateNetwork, true);
});

test('control API keeps the active credential when writing a replacement key fails', async (t) => {
  const { base, store, vault } = await controlFixture(t, 'cxrg-control-upstream-vault-failure-');
  const oldRef = await vault.put('old-upstream-secret');
  await store.update((config) => ({ ...config, upstreams: [{ id: 'key-edit', name: 'Key edit', baseUrl: 'https://api.example/v1', protocol: 'Chat', credentialRef: oldRef, enabled: true }] }));
  vault.put = async () => { throw new Error('vault unavailable'); };

  const updated = await jsonRequest(`${base}/v1/control/upstreams/key-edit`, { method: 'PATCH', body: JSON.stringify({ apiKey: 'replacement-secret' }) });
  assert.equal(updated.response.status, 500);
  assert.equal((await store.read()).upstreams[0].credentialRef, oldRef);
  assert.equal(await vault.get(oldRef), 'old-upstream-secret');
});

test('control API keeps the current credential when an edit submits a blank replacement key', async (t) => {
  const { base, store, vault } = await controlFixture(t, 'cxrg-control-upstream-blank-key-');
  const oldRef = await vault.put('existing-upstream-secret');
  await store.update((config) => ({ ...config, upstreams: [{ id: 'key-edit', name: 'Key edit', baseUrl: 'https://api.example/v1', protocol: 'Chat', credentialRef: oldRef, enabled: true }] }));

  const updated = await jsonRequest(`${base}/v1/control/upstreams/key-edit`, { method: 'PATCH', body: JSON.stringify({ name: 'Renamed', apiKey: '' }) });
  assert.equal(updated.response.status, 200);
  assert.equal((await store.read()).upstreams[0].credentialRef, oldRef);
  assert.equal(await vault.get(oldRef), 'existing-upstream-secret');
});

test('control API retains the old credential and removes the replacement if config persistence fails', async (t) => {
  const { base, store, vault } = await controlFixture(t, 'cxrg-control-upstream-store-failure-');
  const oldRef = await vault.put('old-upstream-secret');
  await store.update((config) => ({ ...config, upstreams: [{ id: 'key-edit', name: 'Key edit', baseUrl: 'https://api.example/v1', protocol: 'Chat', credentialRef: oldRef, enabled: true }] }));
  const put = vault.put.bind(vault);
  let replacementRef;
  vault.put = async (secret) => { replacementRef = await put(secret); return replacementRef; };
  store.update = async () => { throw new Error('config persistence unavailable'); };

  const updated = await jsonRequest(`${base}/v1/control/upstreams/key-edit`, { method: 'PATCH', body: JSON.stringify({ apiKey: 'replacement-secret' }) });
  assert.equal(updated.response.status, 500);
  assert.equal((await store.read()).upstreams[0].credentialRef, oldRef);
  assert.equal(await vault.get(oldRef), 'old-upstream-secret');
  assert.equal(typeof replacementRef, 'string');
  assert.equal(await vault.get(replacementRef), undefined);
});

test('control API persists a replacement credential before retiring the old one', async (t) => {
  const { base, store, vault } = await controlFixture(t, 'cxrg-control-upstream-key-rotation-');
  const oldRef = await vault.put('old-upstream-secret');
  await store.update((config) => ({ ...config, upstreams: [{ id: 'key-edit', name: 'Key edit', baseUrl: 'https://api.example/v1', protocol: 'Chat', credentialRef: oldRef, enabled: true }] }));
  const remove = vault.remove.bind(vault);
  let oldCredentialRetiredAfterSwitch = false;
  vault.remove = async (credentialRef) => {
    if (credentialRef === oldRef) oldCredentialRetiredAfterSwitch = (await store.read()).upstreams[0].credentialRef !== oldRef;
    return remove(credentialRef);
  };

  const updated = await jsonRequest(`${base}/v1/control/upstreams/key-edit`, { method: 'PATCH', body: JSON.stringify({ apiKey: 'replacement-secret' }) });
  assert.equal(updated.response.status, 200);
  const activeRef = (await store.read()).upstreams[0].credentialRef;
  assert.notEqual(activeRef, oldRef);
  assert.equal(await vault.get(activeRef), 'replacement-secret');
  assert.equal(oldCredentialRetiredAfterSwitch, true);
  assert.equal(await vault.get(oldRef), undefined);
});

test('control API merges a delayed blank-key edit with a concurrent credential rotation', async (t) => {
  let markLookupStarted;
  let releaseLookup;
  const lookupStarted = new Promise((resolve) => { markLookupStarted = resolve; });
  const lookupGate = new Promise((resolve) => { releaseLookup = resolve; });
  const { base, store, vault } = await controlFixture(t, 'cxrg-control-upstream-edit-rotation-race-', {
    dnsLookup: async (hostname) => {
      if (hostname === 'delayed.example') {
        markLookupStarted();
        await lookupGate;
      }
      return [{ address: '8.8.8.8', family: 4 }];
    },
  });
  const oldRef = await vault.put('old-upstream-secret');
  await store.update((config) => ({ ...config, upstreams: [{ id: 'key-edit', name: 'Key edit', baseUrl: 'https://api.example/v1', protocol: 'Chat', credentialRef: oldRef, enabled: true }] }));

  const delayedEdit = jsonRequest(`${base}/v1/control/upstreams/key-edit`, { method: 'PATCH', body: JSON.stringify({ name: 'Renamed', baseUrl: 'https://delayed.example/v1', apiKey: '' }) });
  await lookupStarted;
  const rotation = await jsonRequest(`${base}/v1/control/upstreams/key-edit`, { method: 'PATCH', body: JSON.stringify({ apiKey: 'replacement-secret' }) });
  assert.equal(rotation.response.status, 200);
  const replacementRef = rotation.body.credentialRef;
  assert.equal(await vault.get(replacementRef), 'replacement-secret');

  releaseLookup();
  const edited = await delayedEdit;
  assert.equal(edited.response.status, 200);
  const activeRef = (await store.read()).upstreams[0].credentialRef;
  assert.equal(activeRef, replacementRef);
  assert.equal(await vault.get(activeRef), 'replacement-secret');
  assert.equal(await vault.get(oldRef), undefined);
});

test('control API runs a bounded upstream connectivity and model discovery check', async (t) => {
  const mock = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'model-a' }] }));
  });
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
  t.after(() => mock.close());
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cxrg-discovery-'));
  const store = new ConfigStore(path.join(dir, 'config.json'));
  const vault = new SecretVault(path.join(dir, 'secrets.json'), 'test-master-key');
  const server = createControlServer({ store, vault, allowUnauthenticated: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const upstream = await jsonRequest(`${base}/v1/control/upstreams`, { method: 'POST', body: JSON.stringify({ name: 'Discovery', baseUrl: `http://127.0.0.1:${mock.address().port}`, protocol: 'Chat', allowPrivateNetwork: true }) });
  const result = await jsonRequest(`${base}/v1/control/upstreams/${upstream.body.id}/test`, { method: 'POST', body: JSON.stringify({}) });
  assert.equal(result.response.status, 200);
  assert.equal(result.body.ok, true);
  assert.deepEqual(result.body.models, ['model-a']);
  const state = await jsonRequest(`${base}/v1/control/state`);
  assert.deepEqual(state.body.upstreams[0].models, ['model-a']);
});

test('control API pins model discovery to the approved DNS address', async (t) => {
  const mock = http.createServer((req, res) => {
    assert.match(req.headers.host, /^discovery\.test:/);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'pinned-model' }] }));
  });
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
  t.after(() => mock.close());
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cxrg-discovery-pinned-'));
  const store = new ConfigStore(path.join(dir, 'config.json'));
  const vault = new SecretVault(path.join(dir, 'secrets.json'), 'test-master-key');
  const server = createControlServer({ store, vault, allowUnauthenticated: true, dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }] });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const upstream = await jsonRequest(`${base}/v1/control/upstreams`, { method: 'POST', body: JSON.stringify({ name: 'Pinned', baseUrl: `http://discovery.test:${mock.address().port}`, protocol: 'Chat', allowPrivateNetwork: true }) });
  assert.equal(upstream.response.status, 201);
  const result = await jsonRequest(`${base}/v1/control/upstreams/${upstream.body.id}/test`, { method: 'POST', body: '{}' });
  assert.equal(result.response.status, 200);
  assert.deepEqual(result.body.models, ['pinned-model']);
});

test('control API rejects mixed public and private DNS answers', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cxrg-mixed-dns-'));
  const server = createControlServer({ store: new ConfigStore(path.join(dir, 'config.json')), vault: new SecretVault(path.join(dir, 'secrets.json'), 'test-master-key'), allowUnauthenticated: true, dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }, { address: '8.8.8.8', family: 4 }] });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const result = await jsonRequest(`${base}/v1/control/upstreams`, { method: 'POST', body: JSON.stringify({ name: 'Mixed', baseUrl: 'http://mixed.test:1', protocol: 'Chat', allowPrivateNetwork: true }) });
  assert.equal(result.response.status, 400);
  assert.match(result.body.error, /mixed|trusted/i);
});

test('control API requires explicit trust for loopback upstreams', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cxrg-ssrf-'));
  const server = createControlServer({ store: new ConfigStore(path.join(dir, 'config.json')), vault: new SecretVault(path.join(dir, 'secrets.json'), 'test-master-key'), allowUnauthenticated: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const result = await jsonRequest(`http://127.0.0.1:${server.address().port}/v1/control/upstreams`, { method: 'POST', body: JSON.stringify({ name: 'Unsafe', baseUrl: 'http://127.0.0.1:1', protocol: 'Chat' }) });
    assert.equal(result.response.status, 400);
    assert.match(result.body.error, /Private/);
  } finally { server.close(); }
});

test('control API validates and persists bounded usage retention settings', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cxrg-settings-'));
  const server = createControlServer({ store: new ConfigStore(path.join(dir, 'config.json')), vault: new SecretVault(path.join(dir, 'secrets.json'), 'test-master-key'), allowUnauthenticated: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const updated = await jsonRequest(`${base}/v1/control/settings`, { method: 'PATCH', body: JSON.stringify({ usageRetentionCount: 42 }) });
  assert.equal(updated.response.status, 200);
  assert.equal(updated.body.settings.usageRetentionCount, 42);
  const invalid = await jsonRequest(`${base}/v1/control/settings`, { method: 'PATCH', body: JSON.stringify({ usageRetentionCount: 0 }) });
  assert.equal(invalid.response.status, 400);
});

test('control API rejects route updates that create an active alias conflict', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cxrg-route-conflict-update-'));
  const store = new ConfigStore(path.join(dir, 'config.json'));
  const vault = new SecretVault(path.join(dir, 'secrets.json'), 'test-master-key');
  const server = createControlServer({ store, vault, allowUnauthenticated: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const upstream = await jsonRequest(`${base}/v1/control/upstreams`, { method: 'POST', body: JSON.stringify({ name: 'Mock', baseUrl: 'http://127.0.0.1:1', protocol: 'Chat', allowPrivateNetwork: true }) });
  const first = await jsonRequest(`${base}/v1/control/routes`, { method: 'POST', body: JSON.stringify({ alias: 'same', inboundProtocol: 'Chat', outboundProtocol: 'Chat', upstreamId: upstream.body.id, modelId: 'model-a' }) });
  const second = await jsonRequest(`${base}/v1/control/routes`, { method: 'POST', body: JSON.stringify({ alias: 'other', inboundProtocol: 'Chat', outboundProtocol: 'Chat', upstreamId: upstream.body.id, modelId: 'model-b' }) });
  assert.equal(first.response.status, 201);
  assert.equal(second.response.status, 201);
  const updated = await jsonRequest(`${base}/v1/control/routes/${second.body.id}`, { method: 'PATCH', body: JSON.stringify({ alias: 'same' }) });
  assert.equal(updated.response.status, 409);
  assert.equal(updated.body.error, 'route_conflict');
});

test('control API requires explicit trust when an edit revokes private-network access', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cxrg-ssrf-update-'));
  const server = createControlServer({ store: new ConfigStore(path.join(dir, 'config.json')), vault: new SecretVault(path.join(dir, 'secrets.json'), 'test-master-key'), allowUnauthenticated: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const created = await jsonRequest(`${base}/v1/control/upstreams`, { method: 'POST', body: JSON.stringify({ name: 'Trusted', baseUrl: 'http://127.0.0.1:1', protocol: 'Chat', allowPrivateNetwork: true }) });
  assert.equal(created.response.status, 201);
  const updated = await jsonRequest(`${base}/v1/control/upstreams/${created.body.id}`, { method: 'PATCH', body: JSON.stringify({ baseUrl: 'http://127.0.0.2:1', allowPrivateNetwork: false }) });
  assert.equal(updated.response.status, 400);
  assert.match(updated.body.error, /Private|trusted/i);
});

test('control API refuses to start without an authentication token outside test mode', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cxrg-auth-required-'));
  assert.throws(() => createControlServer({ store: new ConfigStore(path.join(dir, 'config.json')), vault: new SecretVault(path.join(dir, 'secrets.json'), 'test-master-key') }), /CXRG_CONTROL_TOKEN/);
});

async function routeBatchFixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cxrg-route-batch-'));
  const store = new ConfigStore(path.join(dir, 'config.json'));
  await store.update(config => ({ ...config, upstreams: [{ id: 'up-a', enabled: true }, { id: 'up-b', enabled: true }] }));
  const server = createControlServer({ store, vault: new SecretVault(path.join(dir, 'secrets.json'), 'test-only'), controlToken: 'control-test' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/v1/control/routes/batch`;
  const request = input => jsonRequest(url, { method: 'POST', headers: { authorization: 'Bearer control-test' }, body: JSON.stringify({ inboundProtocol: 'Res', outboundProtocol: 'Chat', ...input }) });
  return { store, url, request };
}

test('batch routes persist every selected model by its original name and protect the control endpoint', async t => {
  const { store, url, request } = await routeBatchFixture(t);
  assert.equal((await jsonRequest(url, { method: 'POST', body: '{}' })).response.status, 401);
  const targets = [{ upstreamId: 'up-a', modelId: 'alpha' }, { upstreamId: 'up-a', modelId: 'beta' }, { upstreamId: 'up-b', modelId: 'gamma' }];
  const result = await request({ targets });
  assert.equal(result.response.status, 200);
  assert.deepEqual(result.body.routes.map(route => [route.alias, route.modelId, route.upstreamId]), targets.map(target => [target.modelId, target.modelId, target.upstreamId]));
  assert.equal(new Set(result.body.routes.map(route => route.id)).size, 3);
  assert.deepEqual((await new ConfigStore(store.filePath).read()).routes, result.body.routes);
});

test('invalid batches write nothing and incompatible protocol conflicts are rejected', async t => {
  const { store, request } = await routeBatchFixture(t);
  await request({ targets: [{ upstreamId: 'up-a', modelId: 'taken' }] });
  const before = await fs.readFile(store.filePath, 'utf8');
  for (const [targets, status] of [
    [[{ upstreamId: 'up-a', modelId: 'new' }, { upstreamId: 'missing', modelId: 'invalid' }], 400],
    [[], 400],
  ]) {
    assert.equal((await request({ targets })).response.status, status);
    assert.equal(await fs.readFile(store.filePath, 'utf8'), before);
  }
  assert.equal((await request({ outboundProtocol: 'Mes', targets: [{ upstreamId: 'up-b', modelId: 'taken' }] })).response.status, 409);
  assert.equal(await fs.readFile(store.filePath, 'utf8'), before);
  assert.equal((await request({ editId: 'missing', targets: [{ upstreamId: 'up-a', modelId: 'alpha' }] })).response.status, 404);
});

test('concurrent batches cannot create duplicate active model routes', async t => {
  const { store, request } = await routeBatchFixture(t);
  const targets = [{ upstreamId: 'up-a', modelId: 'concurrent' }];
  const results = await Promise.all([request({ targets }), request({ targets })]);
  assert.deepEqual(results.map(result => result.response.status).sort(), [200, 200]);
  assert.equal((await store.read()).routes.length, 1);
  assert.equal((await store.read()).routes[0].targets.length, 1);
});

test('priority policy and order persist, can be edited, and reject invalid settings atomically', async t => {
  const { store, request } = await routeBatchFixture(t);
  const targets = [{ upstreamId: 'up-b', modelId: 'same' }, { upstreamId: 'up-a', modelId: 'same' }];
  const policy = { failureThreshold: 2, statusClasses: [4] };
  const created = await request({ targets, failover: policy });
  assert.equal(created.response.status, 200);
  assert.deepEqual(created.body.routes[0].targets, targets);
  assert.deepEqual(created.body.routes[0].failover, { ...policy, cooldownSeconds: 60 });
  const edited = await request({ editId: created.body.routes[0].id, targets: [...targets].reverse(), failover: { failureThreshold: 4, statusClasses: [5] } });
  assert.equal(edited.response.status, 200);
  assert.deepEqual(edited.body.routes[0].targets, [...targets].reverse());
  assert.equal(edited.body.routes[0].failover.failureThreshold, 4);
  const removed = await request({ editId: created.body.routes[0].id, targets: [targets[1]], failover: policy });
  assert.equal(removed.response.status, 200);
  assert.deepEqual(removed.body.routes[0].targets, [targets[1]]);
  const before = await fs.readFile(store.filePath, 'utf8');
  for (const bad of [{ failureThreshold: 0, statusClasses: [5] }, { failureThreshold: 101, statusClasses: [4] }, { failureThreshold: 2, statusClasses: [] }, { failureThreshold: 2, statusClasses: [3] }]) {
    assert.equal((await request({ targets, failover: bad })).response.status, 400);
    assert.equal(await fs.readFile(store.filePath, 'utf8'), before);
  }
});

test('editing a legacy route preserves its existing call name and ID while adding new selected models', async t => {
  const { store, request } = await routeBatchFixture(t);
  await store.update(config => ({ ...config, routes: [{ id: 'legacy', alias: 'old-client-name', modelId: 'alpha', upstreamId: 'up-a', inboundProtocol: 'Res', outboundProtocol: 'Chat', enabled: true }] }));
  const result = await request({ editId: 'legacy', targets: [{ upstreamId: 'up-b', modelId: 'beta' }, { upstreamId: 'up-a', modelId: 'alpha' }] });
  assert.equal(result.response.status, 200);
  assert.equal(result.body.routes.find(route => route.modelId === 'alpha').id, 'legacy');
  assert.equal(result.body.routes.find(route => route.id === 'legacy').alias, 'old-client-name');
  assert.equal(result.body.routes.find(route => route.modelId === 'beta').alias, 'beta');
});

test('control API retries the next approved address only after a network failure', async t => {
  const addresses = ['1.1.1.1', '9.9.9.9'];
  const { base, store } = await controlFixture(t, 'cxrg-control-multi-address-', { dnsLookup: async () => addresses.map(address => ({ address, family: 4 })) });
  await store.update(config => ({ ...config, upstreams: [{ id: 'multi', name: 'Multi', baseUrl: 'http://api.example/v1', protocol: 'Chat', approvedAddresses: addresses, enabled: true, models: [] }] }));
  let discovered = 0;
  const upstream = http.createServer((req, res) => { discovered += 1; assert.equal(req.headers.host, 'api.example'); res.end(JSON.stringify({ data: [{ id: 'fixture-model' }] })); });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const originalRequest = http.request;
  const { EventEmitter } = await import('node:events');
  t.mock.method(http, 'request', (options, callback) => {
    if (options.hostname === addresses[0]) {
      const request = new EventEmitter();
      request.end = () => process.nextTick(() => request.emit('error', Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' })));
      request.destroy = () => {};
      return request;
    }
    assert.equal(options.hostname, addresses[1]);
    return originalRequest({ ...options, hostname: '127.0.0.1', port: upstream.address().port }, callback);
  });
  const result = await jsonRequest(`${base}/v1/control/upstreams/multi/test`, { method: 'POST' });
  assert.equal(result.response.status, 200);
  assert.deepEqual(result.body.models, ['fixture-model']);
  assert.equal(discovered, 1);
});

test('upstream HTTP errors retain safe status and failed-check state without discarding last successful models', async t => {
  const address = '1.1.1.1';
  const addresses = [address, '9.9.9.9'];
  const { base, store } = await controlFixture(t, 'cxrg-control-upstream-status-', { dnsLookup: async () => addresses.map(item => ({ address: item, family: 4 })) });
  await store.update(config => ({ ...config, upstreams: [{ id: 'status', name: 'Status', baseUrl: 'http://api.example/v1', protocol: 'Chat', approvedAddresses: addresses, enabled: true, models: ['previous-model'], lastCheckedAt: '2026-11-28T00:00:00.000Z' }] }));
  let requests = 0;
  const upstream = http.createServer((_req, res) => {
    requests += 1;
    if (requests === 1) { res.end(JSON.stringify({ data: [{ id: 'latest-model' }] })); return; }
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'private provider body must not escape' } }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const originalRequest = http.request;
  t.mock.method(http, 'request', (options, callback) => {
    assert.equal(options.hostname, address);
    return originalRequest({ ...options, hostname: '127.0.0.1', port: upstream.address().port }, callback);
  });
  const success = await jsonRequest(`${base}/v1/control/upstreams/status/test`, { method: 'POST' });
  assert.equal(success.response.status, 200);
  const successfulState = await (await fetch(`${base}/v1/control/state`)).json();
  const lastSuccessAt = successfulState.upstreams[0].lastCheckedAt;
  const failed = await jsonRequest(`${base}/v1/control/upstreams/status/test`, { method: 'POST' });
  assert.equal(failed.response.status, 502);
  assert.equal(failed.body.error, 'upstream_http_error');
  assert.equal(failed.body.upstreamStatus, 401);
  assert.doesNotMatch(JSON.stringify(failed.body), /private provider body/);
  const state = await (await fetch(`${base}/v1/control/state`)).json();
  const saved = state.upstreams[0];
  assert.deepEqual(saved.models, ['latest-model']);
  assert.equal(saved.lastCheckedAt, lastSuccessAt);
  assert.equal(saved.lastCheck.status, 'failed');
  assert.equal(saved.lastCheck.errorCode, 'upstream_http_error');
  assert.equal(saved.lastCheck.upstreamStatus, 401);
  assert.equal(requests, 2);
});

test('control API returns a safe storage category when clearing request logs cannot write', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cxrg-control-clear-failure-'));
  const store = { read: async () => ({ usage: [] }), update: async () => { throw Object.assign(new Error('private absolute path'), { code: 'EBUSY' }); } };
  const server = createControlServer({ store, vault: {}, allowUnauthenticated: true });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const result = await jsonRequest(`http://127.0.0.1:${server.address().port}/v1/control/logs`, { method: 'DELETE' });
  assert.equal(result.response.status, 503);
  assert.deepEqual(result.body, { error: 'storage_busy' });
  assert.doesNotMatch(JSON.stringify(result.body), /private absolute path|cxrg-control-clear-failure/);
  await fs.rm(dir, { recursive: true, force: true });
});

test('upstream test classifies an empty system DNS answer as a DNS failure', async t => {
  const { base, store } = await controlFixture(t, 'cxrg-control-empty-dns-', { dnsLookup: async () => [] });
  await store.update(config => ({ ...config, upstreams: [{ id: 'empty-dns', name: 'Empty DNS', baseUrl: 'https://api.example/v1', protocol: 'Chat', approvedAddresses: [], enabled: true, models: [] }] }));
  const result = await jsonRequest(`${base}/v1/control/upstreams/empty-dns/test`, { method: 'POST' });
  assert.equal(result.response.status, 502);
  assert.deepEqual(result.body, { ok: false, error: 'dns' });
  assert.equal((await store.read()).upstreams[0].lastCheck.errorCode, 'dns');
});

test('upstream test separates DNS, socket, timeout, and TLS failures', async t => {
  const address = '1.1.1.1';
  let dnsError;
  let socketError = 'ECONNRESET';
  const { base, store } = await controlFixture(t, 'cxrg-control-network-errors-', {
    dnsLookup: async () => { if (dnsError) throw Object.assign(new Error('private DNS detail'), { code: dnsError }); return [{ address, family: 4 }]; },
  });
  await store.update(config => ({ ...config, upstreams: [{ id: 'network-errors', name: 'Network errors', baseUrl: 'http://api.example/v1', protocol: 'Chat', approvedAddresses: [address], enabled: true, models: [] }] }));
  const { EventEmitter } = await import('node:events');
  t.mock.method(http, 'request', options => {
    assert.equal(options.hostname, address);
    const request = new EventEmitter();
    request.end = () => process.nextTick(() => request.emit('error', Object.assign(new Error('private socket detail'), { code: socketError })));
    request.destroy = () => {};
    return request;
  });
  for (const [lookupCode, transportCode, expected] of [
    ['EAI_AGAIN', 'ECONNRESET', 'dns'],
    [undefined, 'ECONNRESET', 'connection'],
    [undefined, 'ETIMEDOUT', 'timeout'],
    [undefined, 'CERT_HAS_EXPIRED', 'tls'],
  ]) {
    dnsError = lookupCode;
    socketError = transportCode;
    const result = await jsonRequest(`${base}/v1/control/upstreams/network-errors/test`, { method: 'POST' });
    assert.equal(result.response.status, 502);
    assert.equal(result.body.error, expected);
    assert.doesNotMatch(JSON.stringify(result.body), /private DNS detail|private socket detail/);
  }
});

test('control state reports the system-following network policy for older or unknown stored values', async t => {
  const { base, store } = await controlFixture(t, 'cxrg-control-network-policy-');
  await store.update(config => ({ ...config, settings: { ...config.settings, networkPolicy: 'unsupported-proxy-mode' } }));
  const state = await jsonRequest(`${base}/v1/control/state`);
  assert.equal(state.body.settings.networkPolicy, 'system');
});

test('upstream candidate retries consume one shared timeout budget', async t => {
  const addresses = ['1.1.1.1', '9.9.9.9'];
  const totalBudgetMs = 300;
  const { base, store } = await controlFixture(t, 'cxrg-control-shared-timeout-', {
    upstreamTestTimeoutMs: totalBudgetMs,
    dnsLookup: async () => addresses.map(address => ({ address, family: 4 })),
  });
  await store.update(config => ({ ...config, upstreams: [{ id: 'shared-timeout', name: 'Shared timeout', baseUrl: 'http://api.example/v1', protocol: 'Chat', approvedAddresses: addresses, enabled: true, models: [] }] }));
  const upstream = http.createServer((_req, res) => res.end(JSON.stringify({ data: [{ id: 'fixture-model' }] })));
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const originalRequest = http.request;
  const { EventEmitter } = await import('node:events');
  let nextTimeout = Infinity;
  t.mock.method(http, 'request', (options, callback) => {
    if (options.hostname === addresses[0]) {
      const request = new EventEmitter();
      request.end = () => setTimeout(() => request.emit('error', Object.assign(new Error('first route failed'), { code: 'ECONNREFUSED' })), 60);
      request.destroy = () => {};
      return request;
    }
    assert.equal(options.hostname, addresses[1]);
    nextTimeout = options.timeout;
    return originalRequest({ ...options, hostname: '127.0.0.1', port: upstream.address().port }, callback);
  });
  const result = await jsonRequest(`${base}/v1/control/upstreams/shared-timeout/test`, { method: 'POST' });
  assert.equal(result.response.status, 200);
  assert.deepEqual(result.body.models, ['fixture-model']);
  assert.ok(nextTimeout > 0 && nextTimeout < totalBudgetMs - 40, `expected remaining budget, got ${nextTimeout}`);
});

test('Desktop discovery follows a system proxy decision and never falls back after a proxy error', async t => {
  const direct = http.createServer((_req, res) => { directHits++; res.end('{"data":[{"id":"direct-model"}]}'); });
  let directHits = 0;
  await new Promise(resolve => direct.listen(0, '127.0.0.1', resolve));
  t.after(() => direct.close());
  const upstreamUrl = 'http://127.0.0.1:' + direct.address().port;
  let mode = 'proxy', requested = 0;
  const { base, store } = await controlFixture(t, 'cxrg-system-discovery-', {
    systemNetworkTransport: {
      async resolveRoute(url) {
        assert.equal(url, upstreamUrl + '/v1/models');
        if (mode === 'resolve-failure') throw Object.assign(new Error('private proxy detail'), { code: 'system_proxy_resolution_failed' });
        return { type: mode === 'direct' ? 'direct' : 'proxy' };
      },
      async request(url, { method }) {
        assert.equal(url, upstreamUrl + '/v1/models');
        assert.equal(method, 'GET');
        requested++;
        if (mode === 'failure') throw Object.assign(new Error('private proxy detail'), { code: 'proxy_connection_failed' });
        return Response.json({ data: [{ id: 'proxy-model' }] });
      },
    },
  });
  await store.update(config => ({ ...config, upstreams: [{ id: 'system', baseUrl: upstreamUrl, protocol: 'Chat', trustedPrivateNetwork: true, approvedAddresses: ['127.0.0.1'] }] }));
  const check = () => jsonRequest(base + '/v1/control/upstreams/system/test', { method: 'POST' });
  assert.deepEqual((await check()).body.models, ['proxy-model']);
  mode = 'failure';
  assert.deepEqual((await check()).body, { ok: false, error: 'proxy_connection_failed' });
  mode = 'resolve-failure';
  assert.deepEqual((await check()).body, { ok: false, error: 'system_proxy_resolution_failed' });
  assert.equal((await store.read()).upstreams[0].lastCheck.errorCode, 'system_proxy_resolution_failed');
  assert.equal(requested, 2);
  assert.equal(directHits, 0);
  mode = 'direct';
  assert.deepEqual((await check()).body.models, ['direct-model']);
  assert.equal(directHits, 1);
});

test('bounds destination DNS and credential lookup within one model discovery deadline', async t => {
  for (const stalledStage of ['dns', 'credential']) {
    const upstream = http.createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'deadline-model' }] }));
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    t.after(() => upstream.close());
    const port = upstream.address().port;
    const { base, store, vault } = await controlFixture(t, 'cxrg-total-deadline-' + stalledStage + '-', {
      upstreamTestTimeoutMs: 50,
      dnsLookup: async () => {
        if (stalledStage === 'dns') await new Promise(resolve => setTimeout(resolve, 1000));
        return [{ address: '127.0.0.1', family: 4 }];
      },
    });
    if (stalledStage === 'credential') vault.get = async () => new Promise(resolve => setTimeout(() => resolve('test-secret'), 1000));
    await store.update(config => ({ ...config, upstreams: [{
      id: 'deadline', baseUrl: 'http://127.0.0.1:' + port, protocol: 'Chat',
      trustedPrivateNetwork: true, approvedAddresses: ['127.0.0.1'],
      ...(stalledStage === 'credential' ? { credentialRef: 'slow-secret' } : {}),
      enabled: true, models: [],
    }] }));
    const started = performance.now();
    const result = await jsonRequest(base + '/v1/control/upstreams/deadline/test', { method: 'POST' });
    assert.equal(result.response.status, 502);
    assert.deepEqual(result.body, { ok: false, error: 'timeout' });
    assert.ok(performance.now() - started < 700, stalledStage + ' exceeded the single upstream test budget');
  }
});
