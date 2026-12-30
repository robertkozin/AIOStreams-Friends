/**
 * How a failed playback link answers Ether. Ether waits out its whole Play
 * deadline on a short video (our static error clips), on 202 and 425, and on
 * text naming a wait ("downloading", "queued"…); it pauses the whole host on
 * 429 or a 5xx with Retry-After. Any other status that isn't 206 fails the
 * candidate at once, so Ether opens the next one.
 */
export interface EtherFailure {
  status: number;
  /** text/plain, never with Retry-After. */
  body: string;
}

/** Codes for a candidate that has nothing to play, now or soon. */
const GONE_CODES = new Set([
  'NOT_FOUND',
  'NO_MATCHING_FILE',
  'DOWNLOAD_FAILED',
  'GONE',
  'UNPROCESSABLE_ENTITY',
  'UNSUPPORTED_MEDIA_TYPE',
  'STORE_MAGNET_INVALID',
  'UNAVAILABLE_FOR_LEGAL_REASONS',
  // Still downloading: our failover chain already waited, and Ether can't
  // take a "come back later" without risking its wait.
  'TIMEOUT',
  'DOWNLOADING',
]);

/** Ether's pending detector reads these anywhere in a text body. */
const PENDING_WORDS =
  /preparing|downloading|processing|not ready|please wait|queued/i;

/**
 * The answer for a failure, from a DebridError code (or `DOWNLOADING` for a
 * chain that ended without a URL). The body only carries the code, so no
 * upstream message can trip Ether's pending detector.
 */
export function etherFailure(code: string | undefined): EtherFailure {
  const name = (code || 'INTERNAL_SERVER_ERROR').toUpperCase();
  const safe = name.replace(/[^A-Z0-9_]/g, '').slice(0, 64) || 'UNKNOWN';
  const status =
    safe === 'BAD_REQUEST' ? 400 : GONE_CODES.has(safe) ? 404 : 502;
  const shown = PENDING_WORDS.test(safe.replace(/_/g, ' ')) ? status : safe;
  return { status, body: `unavailable: ${shown}` };
}
