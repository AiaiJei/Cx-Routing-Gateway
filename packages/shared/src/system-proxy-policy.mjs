function invalidConfiguration() {
  return Object.assign(new Error('Invalid system proxy configuration'), { code: 'invalid_proxy_configuration' });
}

function parseEndpoint(value) {
  if (typeof value !== 'string' || !value || /[\u0000-\u0020\u007f]/.test(value)) throw invalidConfiguration();
  const separator = value.lastIndexOf(':');
  const hostText = value.slice(0, separator);
  const portText = value.slice(separator + 1);
  if (separator < 1 || (!hostText.startsWith('[') && hostText.includes(':')) || !/^\d{1,5}$/.test(portText)) throw invalidConfiguration();
  let parsed;
  try { parsed = new URL(`http://${value}`); } catch { throw invalidConfiguration(); }
  const port = Number(portText);
  if (!parsed.hostname || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash || port < 1 || port > 65535) throw invalidConfiguration();
  return { host: parsed.hostname, port };
}

function parseDirective(directive) {
  const match = /^(SOCKS4|SOCKS5|HTTPS|SOCKS|DIRECT|PROXY|HTTP)\s*(.*)$/i.exec(directive);
  if (!match) throw invalidConfiguration();
  const kind = match[1].toUpperCase();
  if (kind === 'DIRECT') {
    if (match[2]) throw invalidConfiguration();
    return { type: 'direct' };
  }
  const endpoint = parseEndpoint(match[2]);
  const scheme = ({ PROXY: 'http', HTTP: 'http', HTTPS: 'https', SOCKS: 'socks5', SOCKS4: 'socks4', SOCKS5: 'socks5' })[kind];
  return { type: 'proxy', ...endpoint, scheme };
}

export function resolveSystemProxyRoute(proxyRules) {
  if (typeof proxyRules !== 'string' || !proxyRules.trim()) throw invalidConfiguration();
  const directives = proxyRules.split(';').map((item) => item.trim());
  if (directives.some((item) => !item)) throw invalidConfiguration();
  const candidates = directives.map(parseDirective);
  if (candidates.slice(0, -1).some((candidate) => candidate.type === 'direct')) throw invalidConfiguration();
  if (candidates[0].type === 'direct') return { type: 'direct' };
  const proxies = candidates.filter((candidate) => candidate.type === 'proxy').map(({ type, ...proxy }) => proxy);
  const fallback = candidates.at(-1).type === 'direct' ? 'direct' : undefined;
  return { type: 'proxy', proxies, ...(fallback ? { fallback } : {}) };
}

