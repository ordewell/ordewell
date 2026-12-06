const PROXY = /^(https?|all)_proxy$/i;
const NO_PROXY = /^no_proxy$/i;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * The `NO_PROXY` a process started with `env` needs to reach the server at
 * `url` directly, or nothing: only where the server is on loopback and a
 * proxy is set. goose sent its calls to Ordewell's local MCP server through
 * an `HTTP_PROXY` with no loopback entry, so its Ordewell tools never loaded.
 * The user's entries are kept, loopback added to them. A POSIX tool reads one
 * spelling or the other, so each gets loopback; Windows has one variable in
 * any case, set under the spelling the user's already has.
 */
export function loopbackNoProxy(url: string, env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform = process.platform): Record<string, string> {
  let host: string;
  try { host = new URL(url).hostname; } catch { return {}; }
  if (!LOOPBACK.has(host)) return {};
  const set = Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && entry[1] !== '');
  if (!set.some(([name]) => PROXY.test(name))) return {};
  const hosts = [host.replace(/^\[(.*)\]$/, '$1'), 'localhost'];
  const withLoopback = (value: string | undefined): string => {
    const entries = (value ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
    if (entries.includes('*')) return value!;
    const missing = hosts.filter((name, at) => hosts.indexOf(name) === at && !entries.some((entry) => entry.toLowerCase() === name));
    return [...entries, ...missing].join(',');
  };
  const own = set.filter(([name]) => NO_PROXY.test(name));
  if (platform === 'win32') {
    // The last spelling is the one a later source set, as the spawn's merge reads it.
    const [name, value] = own.at(-1) ?? ['NO_PROXY', undefined];
    return { [name]: withLoopback(value) };
  }
  const value = (name: string) => own.find(([other]) => other === name)?.[1];
  return {
    NO_PROXY: withLoopback(value('NO_PROXY') ?? value('no_proxy')),
    no_proxy: withLoopback(value('no_proxy') ?? value('NO_PROXY')),
  };
}
