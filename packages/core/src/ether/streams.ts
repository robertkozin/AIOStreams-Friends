/**
 * The `/stream` post-pass for Ether. It works on copies: the pipeline's
 * result cache may hold the same stream objects.
 */
import type { ParsedStream, Subtitle } from '../db/schemas.js';
import { createLogger } from '../logging/logger.js';
import {
  cachedSubtitleCandidates,
  etherStreamSubtitles,
  groupSubtitleCandidates,
  storeSubtitleCandidates,
  type EtherSubtitleCandidates,
  type SubtitleExtras,
  warmEtherSubtitles,
} from './subtitles.js';

const logger = createLogger('ether');

/** `PLAYBACK_PATH_PREFIX` of `debrid/utils.ts`, which can't be imported here. */
const PLAYBACK_PATH_PREFIX = '/api/v1/debrid/playback/';

/**
 * How long `/stream` waits for subtitles once its streams are ready, and at
 * least from the lookup's start: Ether keeps the first answer for hours, so a
 * fast cached `getStreams` shouldn't cut a fresh lookup short.
 */
const SUBTITLE_GRACE_MS = 1_500;
const SUBTITLE_FLOOR_MS = 4_000;

/**
 * Whether a stream's size is the size of the file it plays. Ether takes an
 * answer under half the advertised size for a file still preparing and waits
 * on it, so a pack's NZB size on one episode would stall playback. A file
 * index of -1 means the size is the whole NZB's or torrent's, and our own
 * links with no index at all (whole library items) are the same; proxying
 * hides whose link it was, so a proxied stream counts as ours. That whole
 * size is still the file's when the release is one file: a parsed movie or
 * episode that isn't a season pack. Dropping a size only costs Ether's
 * display, never a play.
 */
export function hasKnownFileSize(
  stream: Pick<ParsedStream, 'url' | 'torrent' | 'proxied' | 'parsedFile'>
): boolean {
  const idx = stream.torrent?.fileIdx;
  if (typeof idx === 'number' && idx >= 0) return true;
  const ours =
    typeof idx === 'number' ||
    stream.proxied ||
    !!stream.url?.includes(PLAYBACK_PATH_PREFIX);
  return !ours || isSingleFileRelease(stream.parsedFile);
}

function isSingleFileRelease(parsed: ParsedStream['parsedFile']): boolean {
  if (!parsed?.title || parsed.seasonPack) return false;
  // A season with no episode is a pack even when the parser didn't mark it.
  return !parsed.seasons?.length || !!parsed.episodes?.length;
}

export interface EtherSubtitleSet {
  candidates: EtherSubtitleCandidates;
  /** A track's URL for a stream's file. */
  link(lang: string, track: number, extras: SubtitleExtras): string;
}

/** What a subtitle addon would be told about the stream's file. */
export function streamSubtitleExtras(
  stream: Pick<
    ParsedStream,
    | 'url'
    | 'torrent'
    | 'proxied'
    | 'parsedFile'
    | 'filename'
    | 'size'
    | 'videoHash'
  >
): SubtitleExtras {
  return {
    filename: stream.filename,
    videoSize: hasKnownFileSize(stream) ? stream.size : undefined,
    videoHash: stream.videoHash,
  };
}

/**
 * Copies of the streams with unknown sizes dropped (from `videoSize` and the
 * formatter's `stream.size` alike) and our subtitles added.
 */
export function prepareEtherStreams(
  streams: ParsedStream[],
  subtitles?: EtherSubtitleSet
): ParsedStream[] {
  return streams.map((stream) => {
    let out: ParsedStream | undefined;
    if (stream.size !== undefined && !hasKnownFileSize(stream)) {
      out = { ...stream, size: undefined, folderSize: undefined };
    }
    if (subtitles && Object.keys(subtitles.candidates).length) {
      const extras = streamSubtitleExtras(stream);
      const subs = etherStreamSubtitles(
        stream,
        subtitles.candidates,
        (lang, track) => subtitles.link(lang, track, extras)
      );
      if (subs) out = { ...(out ?? stream), subtitles: subs };
    }
    return out ?? stream;
  });
}

/**
 * Starts the title-level subtitle lookup beside `getStreams`. A stored answer
 * comes at once; a fresh lookup that misses the wait still lands in the
 * cache for the next request.
 */
/** What `/stream` got from its subtitle lookup, for its log line. */
export interface EtherSubtitleSettled {
  candidates: EtherSubtitleCandidates | undefined;
  /** How long `/stream` waited after its streams were ready. */
  waitedMs: number;
  /** The title's results were stored from an earlier request. */
  cached: boolean;
  /** The lookup missed the wait; the next request will have it. */
  late: boolean;
}

/**
 * Starts the title-level subtitle lookup beside `getStreams`. A stored answer
 * comes at once; a fresh lookup that misses the wait still lands in the
 * cache for the next request.
 */
export function startEtherSubtitleLookup(
  key: string,
  lookup: () => Promise<Subtitle[]>,
  preferredLanguages?: readonly string[]
): { settle(): Promise<EtherSubtitleSettled> } {
  const started = Date.now();
  let done = false;
  let cached = false;
  const pending = (async () => {
    let candidates = await cachedSubtitleCandidates(key);
    cached = !!candidates;
    if (!candidates) {
      candidates = groupSubtitleCandidates(await lookup(), preferredLanguages);
      await storeSubtitleCandidates(key, candidates);
    }
    // Ether may ask for a track soon, with little time to spare.
    warmEtherSubtitles(key, candidates);
    return candidates;
  })()
    .catch((err) => {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'subtitle lookup for Ether failed'
      );
      return undefined;
    })
    .finally(() => {
      done = true;
    });
  return {
    async settle() {
      if (done) {
        return { candidates: await pending, waitedMs: 0, cached, late: false };
      }
      const waitStart = Date.now();
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<undefined>((resolve) => {
        const wait = Math.max(
          SUBTITLE_GRACE_MS,
          started + SUBTITLE_FLOOR_MS - Date.now()
        );
        timer = setTimeout(() => resolve(undefined), wait);
      });
      try {
        const candidates = await Promise.race([pending, late]);
        return {
          candidates,
          waitedMs: Date.now() - waitStart,
          cached,
          late: !done,
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
