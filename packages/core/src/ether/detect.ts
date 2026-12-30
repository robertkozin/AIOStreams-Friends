/**
 * Ether (github.com/braedonsaunders/ether) uses AIOStreams as a Stremio addon
 * to serve Plex. It sends `Ether/<version> (+<repo>)` as its User-Agent on
 * both the `/stream` request and the probes of the playback links, so that
 * is the signal; the `ether` config variant is the fallback at `/stream`.
 */

/** The config variant the Ether install's manifest URL selects. */
export const ETHER_VARIANT = 'ether';

export function isEtherUserAgent(userAgent: string | undefined): boolean {
  return !!userAgent && /^Ether\//.test(userAgent);
}

/** Whether a `/stream` request comes from Ether. */
export function isEtherStreamRequest(
  userAgent: string | undefined,
  activeVariants: readonly string[] | undefined
): boolean {
  return (
    isEtherUserAgent(userAgent) ||
    (activeVariants ?? []).some((v) => v.toLowerCase() === ETHER_VARIANT)
  );
}
