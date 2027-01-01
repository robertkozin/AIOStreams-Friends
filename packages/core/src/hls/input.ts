import { constants, fromUrlSafeBase64 } from '../utils/index.js';
import { parsePlaybackUrl } from '../debrid/utils.js';
import { decodeStoreAuth } from '../main/failover.js';
import { unwrapProxyUrl } from '../proxy/token.js';
import { decodeEngineStreamUrl } from '../engine/urls.js';
import { decodeUsenetStreamToken } from '../usenet/integration/tokens.js';

const STREAM_TOKEN = /\/api\/v1\/(?:engine|usenet)\/stream\/([^/?#]+)/;

const isUsenetStreamUrl = (url: string) =>
  decodeEngineStreamUrl(url)?.kind === 'usenet';

/** Played from this server's own usenet engine, by its URL alone. */
export function isUsenetHlsCandidate(url: string): boolean {
  const unwrapped = unwrapProxyUrl(url);
  if (isUsenetStreamUrl(unwrapped)) return true;
  const owned = parsePlaybackUrl(unwrapped);
  return (
    !!owned &&
    decodeStoreAuth(owned)?.id === constants.AIOSTREAMS_SERVICE &&
    inlineType(owned.fileInfoRaw) !== 'torrent'
  );
}

/** The service also plays torrents; a stored file info says nothing here. */
function inlineType(fileInfoRaw: string): string | undefined {
  try {
    return JSON.parse(fromUrlSafeBase64(fileInfoRaw))?.type;
  } catch {
    return undefined;
  }
}

/**
 * The engine token of a stream URL of this server's usenet engine, proxied or
 * not, as a playback link resolves to.
 */
export function usenetStreamToken(url: string): string | undefined {
  const unwrapped = unwrapProxyUrl(url);
  return isUsenetStreamUrl(unwrapped)
    ? STREAM_TOKEN.exec(unwrapped)?.[1]
    : undefined;
}

/** The remuxer reads Matroska (WebM too), MP4 and QuickTime. */
const REMUXABLE = /\.(mkv|mk3d|webm|mp4|m4v|mov)$/i;

/**
 * The engine token of a stream URL whose file the remuxer can read, as a
 * release the failover chain moves on to may be another container.
 */
export function remuxableUsenetToken(url: string): string | undefined {
  const token = usenetStreamToken(url);
  const decoded = token ? decodeUsenetStreamToken(token) : undefined;
  return decoded && REMUXABLE.test(decoded.innerPath ?? decoded.filename)
    ? token
    : undefined;
}

/** Whether the remuxer reads a file of this name. */
export function isRemuxableFile(name: string): boolean {
  return REMUXABLE.test(name);
}
