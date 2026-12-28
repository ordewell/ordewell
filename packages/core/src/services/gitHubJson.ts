/**
 * GitHub's REST answers name each thing by a dozen links to other API calls,
 * which filled over half of what an agent read of one and which it follows
 * hardly ever: it builds a call from a name or a number, and `html_url` says
 * where a thing is.
 */

export const GITHUB_API_ORIGIN = 'https://api.github.com';

/** By where a link leads and not by its name: a download, a site's own address and an outside check are links too, and are kept. */
const UNREAD_LINK = /^https:\/\/(?:api\.github\.com|uploads\.github\.com|avatars\.githubusercontent\.com)(?:[/?{]|$)/;

/** The downloads the API serves itself, which nothing else in the answer leads to: a tag's or release's source, a run's artifact. */
const DOWNLOAD = /^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/(?:(?:zipball|tarball)(?:\/|$)|actions\/artifacts\/\d+\/zip$)/;

const isLink = (key: string, value: unknown): boolean => (key === 'url' || key.endsWith('_url')) && typeof value === 'string' && UNREAD_LINK.test(value) && !DOWNLOAD.test(value);

/**
 * `body` without its links to the API and to avatars, or undefined where it is
 * no JSON or has none. An item of the answer with no `html_url` keeps its `url`,
 * the only address it has, and one that is nothing but links, as the API's
 * own index is, keeps them. Nulls stay: one says a pull request was not merged.
 */
export function withoutApiLinks(body: string): string | undefined {
  let answer: unknown;
  try {
    answer = JSON.parse(body);
  } catch {
    return undefined;
  }
  let dropped = false;
  const lean = (value: unknown, item: boolean): unknown => {
    if (Array.isArray(value)) return value.map((each) => lean(each, item));
    if (value === null || typeof value !== 'object') return value;
    const addressed = 'html_url' in value;
    const all = Object.entries(value);
    // `_links` says the same links once more.
    const kept = all.filter(([key, held]) => !(key === '_links' ? addressed : isLink(key, held) && !(key === 'url' && item && !addressed)));
    if (!addressed && all.every(([, held]) => typeof held === 'string' && /^https?:/.test(held))) return value;
    dropped ||= kept.length < all.length;
    return Object.fromEntries(kept.map(([key, held]) => [key, lean(held, false)]));
  };
  const text = JSON.stringify(lean(answer, true));
  return dropped ? text : undefined;
}
