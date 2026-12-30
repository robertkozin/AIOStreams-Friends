/**
 * Subtitles on every stream Ether lists. Ether adds a stream's `subtitles[]`
 * as sidecars on every playback, and a text sidecar in a preferred language
 * stops its automatic subtitle search, which races the player.
 *
 * `/stream` makes one title-level subtitle request through the user's
 * subtitle addons and lists, per language it returned, two tracks. Each
 * track points at our endpoint with the stream's release in its query, so a
 * fetch asks the addons again with the `filename` / `videoSize` /
 * `videoHash` extras Stremio would send for that file, and serves the first
 * file that downloads, falling back to the title's results. Files go out as
 * the provider sent them: Ether reads every common format and converts it
 * itself.
 */
import type { ParsedStream, Subtitle, UserData } from '../db/schemas.js';
import { config as appConfig } from '../config/index.js';
import { withVariantSelector } from '../variants/runtime.js';
import { Cache } from '../utils/cache.js';
import { getSimpleTextHash } from '../utils/crypto.js';
import { gunzipSync } from 'node:zlib';
import { readBodyCapped } from '../utils/http/index.js';
import { createLogger } from '../logging/logger.js';
import { languageToCode } from '../utils/languages.js';
import {
  readSubtitleEnrichment,
  subtitleLanguage,
} from '../jellyfin/enrichment.js';

const logger = createLogger('ether');

/** Candidate URLs per language tag (`en`, `pt-br`), in the addons' order. */
export type EtherSubtitleCandidates = Record<string, string[]>;

/** The subtitle request extras Stremio sends for a file. */
export interface SubtitleExtras {
  filename?: string;
  videoSize?: number;
  videoHash?: string;
}

/** Looks subtitles up through the user's addons, with optional extras. */
export type SubtitleLookup = (extras?: string) => Promise<Subtitle[]>;

/** Tracks listed per language, each starting at a different candidate. */
export const ETHER_TRACKS_PER_LANGUAGE = 2;
/** Ether keeps 16 tracks per stream. */
const MAX_STREAM_SUBTITLES = 16;
const MAX_LANGUAGES = Math.floor(
  MAX_STREAM_SUBTITLES / ETHER_TRACKS_PER_LANGUAGE
);
const MAX_CANDIDATES = 6;
/** Ether caches a search for up to 6 h, so a listed URL must outlive that. */
const CANDIDATES_TTL = 24 * 3600;
/** A title with none is asked again sooner: subtitles follow new releases. */
const EMPTY_TTL = 3600;
const BODY_TTL = 6 * 3600;
/**
 * Ether gives up on a sidecar after 5 s, and that clock also runs while it
 * waits to download from our host, which it does one file at a time. So a
 * track answers well inside it: the release's own file if that comes quickly,
 * else the title's, which `/stream` already fetched ahead.
 */
const SERVE_BUDGET_MS = 3_000;
const RELEASE_BUDGET_MS = 2_000;
const RELEASE_LOOKUP_MS = 1_000;
const FETCH_TIMEOUT_MS = 1_500;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_CACHED_BYTES = 256 * 1024;

/** Persisted, so the URLs in Ether's cached searches survive a restart. */
const candidateCache = Cache.getInstance<string, EtherSubtitleCandidates>(
  'ether-subtitle-candidates',
  undefined,
  'sql'
);
/** Files as base64, so a zip survives a Redis or SQL store. */
const bodyCache = Cache.getInstance<string, { body: string; type: string }>(
  'ether-subtitle-body',
  200
);

/** The cache key of a user's title under its variants. */
export function etherTitleKey(
  user: Pick<UserData, 'uuid' | 'activeVariants'>,
  type: string,
  id: string
): string {
  return getSimpleTextHash(
    `ether-sub:${user.uuid ?? ''}:${(user.activeVariants ?? []).join(',')}:${type}:${id}`
  ).slice(0, 40);
}

/** Extras in the `key=value&…` form subtitle addons take. */
export function subtitleExtrasString(extras: SubtitleExtras): string {
  const parts: string[] = [];
  if (extras.videoHash) parts.push(`videoHash=${extras.videoHash}`);
  if (extras.videoSize) parts.push(`videoSize=${extras.videoSize}`);
  if (extras.filename) {
    parts.push(`filename=${encodeURIComponent(extras.filename)}`);
  }
  return parts.join('&');
}

/** Reads the extras back from a track URL's query. */
export function subtitleExtrasFromQuery(
  query: Record<string, unknown>
): SubtitleExtras {
  const str = (v: unknown) =>
    typeof v === 'string' && v.length <= 1024 ? v : undefined;
  const size = Number(str(query.videoSize));
  const hash = str(query.videoHash);
  return {
    filename: str(query.filename),
    videoSize: Number.isSafeInteger(size) && size > 0 ? size : undefined,
    videoHash: hash && /^[a-f0-9]{1,64}$/i.test(hash) ? hash : undefined,
  };
}

/**
 * A track's URL, under the user's config URL so the endpoint can load the
 * config and ask the addons itself. Track 1 is `en.srt`, track 2
 * `en_2.srt`; the stream's release rides in the query.
 */
export function etherSubtitleUrl(
  user: Pick<
    UserData,
    'uuid' | 'encryptedPassword' | 'activeVariants' | 'variantSelectorLocation'
  >,
  type: string,
  id: string,
  lang: string,
  track: number,
  extras: SubtitleExtras
): string {
  const base = `${appConfig.bootstrap.baseUrl.replace(/\/+$/, '')}/stremio/${user.uuid}/${user.encryptedPassword}`;
  const name = track > 1 ? `${lang}_${track}` : lang;
  const url = withVariantSelector(
    base,
    `/ether/subtitles/${encodeURIComponent(type)}/${encodeURIComponent(id)}/${name}.srt`,
    user.activeVariants,
    user.variantSelectorLocation
  );
  const query = new URLSearchParams();
  if (extras.filename) query.set('filename', extras.filename);
  if (extras.videoSize) query.set('videoSize', String(extras.videoSize));
  if (extras.videoHash) query.set('videoHash', extras.videoHash);
  const qs = query.toString();
  return qs ? `${url}${url.includes('?') ? '&' : '?'}${qs}` : url;
}

/**
 * The order a track tries its language's candidates in: from its own
 * starting point, then the rest, so each track serves a different file while
 * its first choice works.
 */
export function trackCandidateOrder(urls: string[], track: number): string[] {
  const start = Math.min(Math.max(track - 1, 0), urls.length);
  return [...urls.slice(start), ...urls.slice(0, start)];
}

const TRADITIONAL = /\b(?:zh[-_](?:tw|hk|mo|hant)|zht|cht|traditional)\b/i;
const SIMPLIFIED = /\b(?:zh[-_](?:cn|sg|hans)|zhs|chs|simplified)\b/i;

/**
 * The tag Ether matches a `lang` by: ISO 639-1, with the region Ether keeps
 * apart (`pt-br`, `zh-tw`, `zh-cn`); `he`, not the `heb` Ether reads as the
 * old `iw`. Undefined when it names no one language.
 */
export function subtitleLangTag(lang: string | undefined): string | undefined {
  if (!lang) return undefined;
  const { name } = subtitleLanguage(lang);
  const code = name ? languageToCode(name)?.toLowerCase() : undefined;
  if (code !== 'zh') return code;
  if (TRADITIONAL.test(lang)) return 'zh-tw';
  if (SIMPLIFIED.test(lang)) return 'zh-cn';
  return code;
}

/**
 * Addon subtitles grouped by language: full tracks only (Ether counts forced
 * tracks as partial cover), in the addons' order. The user's preferred
 * languages come first, then the rest as they appear, up to what Ether keeps.
 */
export function groupSubtitleCandidates(
  subtitles: Subtitle[],
  preferredLanguages: readonly string[] = [],
  maxLanguages = MAX_LANGUAGES
): EtherSubtitleCandidates {
  const groups = new Map<string, string[]>();
  const seen = new Set<string>();
  for (const sub of subtitles) {
    if (!sub.url || !/^https?:\/\//i.test(sub.url) || seen.has(sub.url)) {
      continue;
    }
    const tag = subtitleLangTag(sub.lang);
    if (!tag || readSubtitleEnrichment(sub).forced) continue;
    const list = groups.get(tag) ?? [];
    if (list.length >= MAX_CANDIDATES) continue;
    seen.add(sub.url);
    list.push(sub.url);
    groups.set(tag, list);
  }
  const rank = new Map<string, number>();
  preferredLanguages.forEach((lang, i) => {
    const tag = subtitleLangTag(lang);
    if (tag && !rank.has(tag)) rank.set(tag, i);
  });
  const order = [...groups.keys()].sort(
    (a, b) =>
      (rank.get(a) ?? Number.MAX_SAFE_INTEGER) -
      (rank.get(b) ?? Number.MAX_SAFE_INTEGER)
  );
  const out: EtherSubtitleCandidates = {};
  for (const tag of order.slice(0, maxLanguages)) out[tag] = groups.get(tag)!;
  return out;
}

const TEXT_CODEC =
  /^(?:s_text|srt|subrip|ass|ssa|webvtt|vtt|mov_text|tx3g|text|utf-?8|ttml)/i;

/**
 * Languages the file already carries as a full text track. Ether reads
 * embedded tracks itself, and only text ones count towards its cover, so a
 * PGS or VobSub track still gets an external one.
 */
export function embeddedTextLanguages(
  stream: Pick<ParsedStream, 'parsedFile'>
): Set<string> {
  const out = new Set<string>();
  for (const track of stream.parsedFile?.subtitleTracks ?? []) {
    if (track.forced || !track.codec || !TEXT_CODEC.test(track.codec)) {
      continue;
    }
    const code = subtitleLangTag(track.lang);
    if (code) out.add(code);
  }
  return out;
}

/**
 * The stream's subtitles with ours added: up to two tracks per language the
 * title has, unless the file or the stream already has it. Undefined when
 * nothing changes.
 */
export function etherStreamSubtitles(
  stream: Pick<ParsedStream, 'parsedFile' | 'subtitles'>,
  candidates: EtherSubtitleCandidates,
  link: (lang: string, track: number) => string
): Subtitle[] | undefined {
  const existing = stream.subtitles ?? [];
  const covered = embeddedTextLanguages(stream);
  for (const sub of existing) {
    const code = subtitleLangTag(sub.lang);
    if (code && !readSubtitleEnrichment(sub).forced) covered.add(code);
  }
  const added: Subtitle[] = [];
  for (const [code, urls] of Object.entries(candidates)) {
    if (!urls.length || covered.has(code)) continue;
    // A second track only when it has a file of its own to start from.
    const tracks = Math.min(ETHER_TRACKS_PER_LANGUAGE, urls.length);
    for (let track = 1; track <= tracks; track++) {
      added.push({
        id: track > 1 ? `ether-${code}-${track}` : `ether-${code}`,
        lang: code,
        url: link(code, track),
      });
    }
  }
  if (!added.length) return undefined;
  return [...existing, ...added].slice(0, MAX_STREAM_SUBTITLES);
}

export async function cachedSubtitleCandidates(
  key: string
): Promise<EtherSubtitleCandidates | undefined> {
  return candidateCache.get(key).catch(() => undefined);
}

export async function storeSubtitleCandidates(
  key: string,
  candidates: EtherSubtitleCandidates
): Promise<void> {
  const ttl = Object.keys(candidates).length ? CANDIDATES_TTL : EMPTY_TTL;
  await candidateCache
    .set(key, candidates, ttl)
    .catch((err) =>
      logger.debug(
        { err: err instanceof Error ? err.message : String(err) },
        'failed to store subtitle candidates'
      )
    );
}

/**
 * Asks the addons, storing the answer even when it comes too late to use.
 * Every language is kept: the track asking already knows which it wants.
 */
/** How a lookup went: stored earlier, answered, too slow, or failed. */
export type EtherLookupOutcome = 'cached' | 'fresh' | 'late' | 'failed';

async function lookupCandidates(
  key: string,
  lookup: SubtitleLookup,
  extras: string | undefined,
  waitMs: number,
  report?: (outcome: EtherLookupOutcome) => void
): Promise<EtherSubtitleCandidates | undefined> {
  const cached = await cachedSubtitleCandidates(key);
  if (cached) {
    report?.('cached');
    return cached;
  }
  let failed = false;
  const pending = lookup(extras)
    .then(async (subs) => {
      const candidates = groupSubtitleCandidates(subs, [], Infinity);
      await storeSubtitleCandidates(key, candidates);
      return candidates;
    })
    .catch((err) => {
      logger.debug(
        { err: err instanceof Error ? err.message : String(err) },
        'subtitle lookup failed'
      );
      failed = true;
      return undefined;
    });
  let answered = false;
  const result = await raceTimeout(
    pending.then((c) => {
      answered = true;
      return c;
    }),
    waitMs
  );
  report?.(failed ? 'failed' : answered ? 'fresh' : 'late');
  return result;
}

async function raceTimeout<T>(
  promise: Promise<T>,
  ms: number
): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), Math.max(ms, 0));
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** A subtitle file as its provider sent it. */
export interface EtherSubtitleFile {
  body: Buffer;
  contentType: string;
}

/**
 * Whether a download can be a subtitle file. Ether reads the formats itself
 * (SRT, ASS, VTT, SMI, MicroDVD, zip…), so only what plainly isn't one is
 * turned away: nothing, or an error page served with a 200.
 */
export function looksLikeSubtitle(body: Buffer): boolean {
  const head = body
    .subarray(0, 512)
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart()
    .toLowerCase();
  if (!head) return false;
  // `[` alone would refuse ASS, which opens with `[Script Info]`.
  return !/^(?:<!doctype|<html|<head|<body|\{|\[\s*[{"\]])/.test(head);
}

async function fetchSubtitle(
  url: string,
  signal: AbortSignal
): Promise<EtherSubtitleFile> {
  const res = await fetch(url, { signal, redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  let body = await readBodyCapped(res, MAX_BYTES);
  // A gzip file served as is (not as Content-Encoding), which Ether can't read.
  if (body[0] === 0x1f && body[1] === 0x8b) {
    body = gunzipSync(body, { maxOutputLength: MAX_BYTES });
  }
  if (!looksLikeSubtitle(body)) throw new Error('not a subtitle file');
  return {
    body,
    contentType: res.headers.get('content-type') || 'application/octet-stream',
  };
}

async function cachedFile(
  bodyKey: string
): Promise<EtherSubtitleFile | undefined> {
  const cached = await bodyCache.get(bodyKey).catch(() => undefined);
  return cached
    ? { body: Buffer.from(cached.body, 'base64'), contentType: cached.type }
    : undefined;
}

/**
 * Downloads the first of a track's candidates that answers before the
 * deadline, caching it under `bodyKey`. `tried` is shared across calls so a
 * file that failed isn't asked for twice.
 */
async function downloadTrack(
  candidates: EtherSubtitleCandidates | undefined,
  lang: string,
  track: number,
  deadline: number,
  bodyKey: string,
  tried = new Set<string>()
): Promise<EtherSubtitleFile | undefined> {
  for (const url of trackCandidateOrder(candidates?.[lang] ?? [], track)) {
    const left = deadline - Date.now();
    if (left <= 0) return undefined;
    if (tried.has(url)) continue;
    tried.add(url);
    try {
      const file = await fetchSubtitle(
        url,
        AbortSignal.timeout(Math.min(FETCH_TIMEOUT_MS, left))
      );
      if (file.body.length <= MAX_CACHED_BYTES) {
        const entry = {
          body: file.body.toString('base64'),
          type: file.contentType,
        };
        void bodyCache.set(bodyKey, entry, BODY_TTL).catch(() => undefined);
      }
      return file;
    } catch (err) {
      logger.debug(
        { lang, err: err instanceof Error ? err.message : String(err) },
        'subtitle candidate failed'
      );
    }
  }
  return undefined;
}

const titleBodyKey = (titleKey: string, lang: string, track: number) =>
  `${titleKey}:${lang}:${track}`;

/** Fetches ahead in the background, so a fallback is served at once. */
const WARM_BUDGET_MS = 15_000;
const warming = new Set<string>();

/**
 * Downloads the title's file for every listed track ahead of Ether asking,
 * so a track whose release-matched file is slow or missing still answers at
 * once. Runs in the background, one title at a time per key.
 */
export function warmEtherSubtitles(
  titleKey: string,
  candidates: EtherSubtitleCandidates
): void {
  if (warming.has(titleKey)) return;
  warming.add(titleKey);
  const started = Date.now();
  let fetched = 0;
  let failed = 0;
  void (async () => {
    for (const [lang, urls] of Object.entries(candidates)) {
      const tracks = Math.min(ETHER_TRACKS_PER_LANGUAGE, urls.length);
      for (let track = 1; track <= tracks; track++) {
        const key = titleBodyKey(titleKey, lang, track);
        if (await cachedFile(key)) continue;
        const file = await downloadTrack(
          candidates,
          lang,
          track,
          Date.now() + WARM_BUDGET_MS,
          key
        );
        if (file) fetched++;
        else failed++;
      }
    }
    if (fetched || failed) {
      logger.info(
        {
          title: titleKey.slice(0, 8),
          fetched,
          failed,
          ms: Date.now() - started,
        },
        'Ether subtitles fetched ahead'
      );
    }
  })()
    .catch(() => undefined)
    .finally(() => warming.delete(titleKey));
}

/**
 * The file for a listed track, as its provider sent it: the release's own
 * file if the addons, asked with its extras, give one quickly; else the
 * title's, usually already fetched ahead by `/stream`.
 */
export async function etherSubtitleFile(options: {
  titleKey: string;
  lang: string;
  track: number;
  extras: SubtitleExtras;
  lookup: SubtitleLookup;
  /** Filled in with how the track was served, for its log line. */
  stats?: EtherSubtitleStats;
}): Promise<EtherSubtitleFile | undefined> {
  const { titleKey, lang, track, lookup } = options;
  const stats = options.stats ?? { source: 'none' };
  const started = Date.now();
  const extras = subtitleExtrasString(options.extras);
  const tried = new Set<string>();

  if (extras) {
    const releaseKey = getSimpleTextHash(`${titleKey}:${extras}`).slice(0, 40);
    const bodyKey = `${releaseKey}:${lang}:${track}`;
    const kept = await cachedFile(bodyKey);
    if (kept) {
      stats.source = 'release-cached';
      return kept;
    }
    const file = await downloadTrack(
      await lookupCandidates(
        releaseKey,
        lookup,
        extras,
        RELEASE_LOOKUP_MS,
        (outcome) => (stats.releaseLookup = outcome)
      ),
      lang,
      track,
      started + RELEASE_BUDGET_MS,
      bodyKey,
      tried
    );
    if (file) {
      stats.source = 'release';
      return file;
    }
  }

  const bodyKey = titleBodyKey(titleKey, lang, track);
  const ahead = await cachedFile(bodyKey);
  if (ahead) {
    stats.source = 'title-ahead';
    return ahead;
  }
  const deadline = started + SERVE_BUDGET_MS;
  if (Date.now() >= deadline) return undefined;
  const file = await downloadTrack(
    await lookupCandidates(
      titleKey,
      lookup,
      undefined,
      Math.min(RELEASE_LOOKUP_MS, deadline - Date.now()),
      (outcome) => (stats.titleLookup = outcome)
    ),
    lang,
    track,
    deadline,
    bodyKey,
    tried
  );
  if (file) stats.source = 'title';
  return file;
}

/** How a track was served, for its log line. */
export interface EtherSubtitleStats {
  /**
   * The release's file (kept from an earlier fetch, or fetched now), the
   * title's file fetched ahead by `/stream`, the title's fetched now, or none.
   */
  source: 'release-cached' | 'release' | 'title-ahead' | 'title' | 'none';
  releaseLookup?: EtherLookupOutcome;
  titleLookup?: EtherLookupOutcome;
}
