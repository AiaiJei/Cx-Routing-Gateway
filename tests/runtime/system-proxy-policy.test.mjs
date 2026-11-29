import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveSystemProxyRoute } from '../../packages/shared/src/system-proxy-policy.mjs';

test('resolves DIRECT into an explicit direct route', () => {
  assert.deepEqual(resolveSystemProxyRoute('DIRECT'), { type: 'direct' });
});

test('parses supported proxy directives into ordered candidates', () => {
  const cases = [
    ['PROXY proxy.example:8080', 'http'],
    ['HTTPS secure-proxy.example:8443', 'https'],
    ['SOCKS4 socks4.example:1080', 'socks4'],
    ['SOCKS5 socks5.example:1080', 'socks5'],
  ];
  for (const [rules, scheme] of cases) {
    assert.deepEqual(resolveSystemProxyRoute(rules), {
      type: 'proxy',
      proxies: [{ scheme, host: rules.split(' ')[1].split(':')[0], port: Number(rules.split(':')[1]) }],
    });
  }
});

test('preserves ordered proxy fallback candidates and DIRECT fallback', () => {
  assert.deepEqual(resolveSystemProxyRoute('PROXY first.example:80; HTTPS second.example:443; DIRECT'), {
    type: 'proxy',
    proxies: [
      { scheme: 'http', host: 'first.example', port: 80 },
      { scheme: 'https', host: 'second.example', port: 443 },
    ],
    fallback: 'direct',
  });
});

test('rejects empty, unknown, malformed, and invalid-port proxy rules safely', () => {
  for (const rules of ['', '   ', 'UNKNOWN proxy.example:80', 'PROXY', 'PROXY proxy.example:nope', 'PROXY proxy.example:0', 'PROXY proxy.example:80;;DIRECT']) {
    assert.throws(() => resolveSystemProxyRoute(rules), { code: 'invalid_proxy_configuration' });
  }
});
