/**
 * The URL a playback link last resolved to for Ether, so a reopen (Ether's
 * own retry and failover, or a Plex client's) is redirected at once instead
 * of running the failover chain again. Only real URLs are kept, never a
 * failure, and only for a few minutes.
 */
import { Cache } from '../utils/cache.js';
import { getSimpleTextHash } from '../utils/crypto.js';

/** Short: a URL that stops working only stays handed out this long. */
const TTL_SECONDS = 3 * 60;

const memo = Cache.getInstance<string, string>('ether-playback-winner', 2000);
/** Engine or proxy token → the memo key that hands it out. */
const byTarget = Cache.getInstance<string, string>(
  'ether-playback-winner-target',
  2000
);

/**
 * The token of an engine or proxy URL, which is what the route that serves
 * it sees when it fails.
 */
export function etherWinnerTarget(url: string): string | undefined {
  return /\/api\/v1\/(?:engine\/stream|proxy)\/([^/?#]+)/.exec(url)?.[1];
}

/** The memo key of a playback link, from the parts its path carries. */
export function etherWinnerKey(parts: {
  encryptedStoreAuth: string;
  fallbackKey?: string;
  fileInfo: string;
  metadataId: string;
  filename: string;
  /** A resolved URL can be bound to the address it was resolved for. */
  clientIp?: string;
}): string {
  return getSimpleTextHash(
    [
      parts.encryptedStoreAuth,
      parts.fallbackKey ?? '',
      parts.fileInfo,
      parts.metadataId,
      parts.filename,
      parts.clientIp ?? '',
    ].join('\n')
  );
}

export async function recallEtherWinner(
  key: string
): Promise<string | undefined> {
  return memo.get(key).catch(() => undefined);
}

export async function rememberEtherWinner(
  key: string,
  url: string
): Promise<void> {
  await memo.set(key, url, TTL_SECONDS).catch(() => undefined);
  const target = etherWinnerTarget(url);
  if (target) {
    await byTarget.set(target, key, TTL_SECONDS).catch(() => undefined);
  }
}

/**
 * Stops handing out a URL whose engine or proxy route just failed, so a
 * retry runs the failover chain again: Ether opens one of our links per Play,
 * so that chain is the only failover it gets.
 */
export async function forgetEtherWinnerTarget(
  target: string
): Promise<boolean> {
  const key = await byTarget.get(target).catch(() => undefined);
  if (!key) return false;
  await Promise.all([
    memo.delete(key).catch(() => undefined),
    byTarget.delete(target).catch(() => undefined),
  ]);
  return true;
}
