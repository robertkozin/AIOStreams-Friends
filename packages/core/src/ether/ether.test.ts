import assert from 'node:assert/strict';
import { test } from 'node:test';
// Loads the utils graph first: importing utils/cache.js on its own is circular.
import '../utils/index.js';
import type { ParsedStream, Subtitle } from '../db/schemas.js';
import { isEtherStreamRequest, isEtherUserAgent } from './detect.js';
import { etherFailure } from './errors.js';
import {
  hasKnownFileSize,
  prepareEtherStreams,
  streamSubtitleExtras,
} from './streams.js';
import {
  embeddedTextLanguages,
  etherStreamSubtitles,
  etherSubtitleUrl,
  subtitleExtrasFromQuery,
  subtitleExtrasString,
  trackCandidateOrder,
  groupSubtitleCandidates,
  subtitleLangTag,
} from './subtitles.js';
import { etherWinnerKey, etherWinnerTarget } from './winner-memo.js';

const UA = 'Ether/1.4.0 (+https://github.com/braedonsaunders/ether)';
const PLAYBACK =
  'https://tv.example/api/v1/debrid/playback/auth/fbk/info/tt1/f.mkv';

const stream = (over: Partial<ParsedStream>): ParsedStream =>
  ({
    id: 's',
    type: 'usenet',
    addon: { name: 'AIOStreams' },
    url: PLAYBACK,
    size: 40e9,
    folderSize: 40e9,
    ...over,
  }) as ParsedStream;

test('recognises Ether by its User-Agent or the ether variant', () => {
  assert.equal(isEtherUserAgent(UA), true);
  assert.equal(isEtherUserAgent('Mozilla/5.0 Ether/1'), false);
  assert.equal(isEtherUserAgent(undefined), false);
  assert.equal(isEtherStreamRequest('Stremio', ['Ether']), true);
  assert.equal(isEtherStreamRequest('Stremio', ['tv']), false);
  assert.equal(isEtherStreamRequest(UA, undefined), true);
});

test('fails a dead candidate with a plain status Ether moves past', () => {
  for (const code of [
    'NO_MATCHING_FILE',
    'DOWNLOAD_FAILED',
    'download_failed',
    'DOWNLOADING',
    'TIMEOUT',
  ]) {
    assert.equal(etherFailure(code).status, 404, code);
  }
  assert.equal(etherFailure('BAD_REQUEST').status, 400);
  // Never 429, which would pause every AIOStreams link in Ether.
  for (const code of [
    'TOO_MANY_REQUESTS',
    '429',
    'SERVICE_UNAVAILABLE',
    '500',
  ]) {
    assert.equal(etherFailure(code).status, 502, code);
  }
  assert.equal(etherFailure(undefined).status, 502);
});

test('never names a wait in a failure body', () => {
  const pending =
    /preparing|downloading|processing|not ready|please wait|queued/i;
  for (const code of ['DOWNLOADING', 'processing now', 'queued', undefined]) {
    const { body } = etherFailure(code);
    assert.doesNotMatch(body, pending, String(code));
    assert.match(body, /^unavailable: [A-Z0-9_]+$/);
  }
  assert.equal(
    etherFailure('NO_MATCHING_FILE').body,
    'unavailable: NO_MATCHING_FILE'
  );
});

test('drops the size of a playback link whose file is not known', () => {
  assert.equal(hasKnownFileSize(stream({ torrent: { fileIdx: -1 } })), false);
  assert.equal(hasKnownFileSize(stream({ torrent: {} })), false);
  assert.equal(hasKnownFileSize(stream({})), false);
  assert.equal(hasKnownFileSize(stream({ torrent: { fileIdx: 0 } })), true);
  assert.equal(hasKnownFileSize(stream({ torrent: { fileIdx: 3 } })), true);
  // Another addon's link keeps the size it was given.
  assert.equal(
    hasKnownFileSize(stream({ url: 'https://cdn.example/f.mkv' })),
    true
  );

  // A whole-release size is the file's when the release is one file.
  const parsed = (p: object) =>
    ({ parsedFile: { title: 'Show', ...p } }) as Partial<ParsedStream>;
  const episode = parsed({ seasons: [2], episodes: [5] });
  assert.equal(hasKnownFileSize(stream(episode)), true);
  assert.equal(
    hasKnownFileSize(stream({ ...episode, torrent: { fileIdx: -1 } })),
    true
  );
  assert.equal(hasKnownFileSize(stream({ ...episode, proxied: true })), true);
  assert.equal(hasKnownFileSize(stream(parsed({}))), true, 'a movie');
  assert.equal(hasKnownFileSize(stream(parsed({ seasons: [2] }))), false);
  assert.equal(
    hasKnownFileSize(
      stream(parsed({ seasons: [2], episodes: [1, 2], seasonPack: true }))
    ),
    false
  );

  const pack = stream({ torrent: { fileIdx: -1 } });
  const file = stream({ torrent: { fileIdx: 2 }, size: 2e9 });
  const [a, b] = prepareEtherStreams([pack, file]);
  assert.equal(a.size, undefined);
  assert.equal(a.folderSize, undefined);
  assert.notEqual(a, pack, 'a copy, not the cached object');
  assert.equal(pack.size, 40e9, 'the original is untouched');
  assert.equal(b, file, 'an unchanged stream is passed through');
});

test('tags subtitle languages the way Ether matches them', () => {
  for (const [lang, tag] of [
    ['eng', 'en'],
    ['en', 'en'],
    ['English', 'en'],
    ['spa', 'es'],
    ['fre', 'fr'],
    ['jpn', 'ja'],
    ['pob', 'pt-br'],
    ['pt-BR', 'pt-br'],
    ['por', 'pt'],
    ['zh-TW', 'zh-tw'],
    ['zht', 'zh-tw'],
    ['zh-CN', 'zh-cn'],
    ['chi', 'zh'],
    // Ether reads `heb` as the old `iw`, which no "he" preference matches.
    ['heb', 'he'],
  ] as const) {
    assert.equal(subtitleLangTag(lang), tag, lang);
  }
  assert.equal(subtitleLangTag(undefined), undefined);
});
test('counts only full text tracks as embedded cover', () => {
  const s = stream({
    parsedFile: {
      subtitleTracks: [
        { lang: 'eng', codec: 'subrip' },
        { lang: 'spa', codec: 'hdmv_pgs_subtitle' },
        { lang: 'fre', codec: 'ass', forced: true },
      ],
    } as ParsedStream['parsedFile'],
  });
  assert.deepEqual([...embeddedTextLanguages(s)], ['en']);
});

test('starts each track at its own candidate, then falls back', () => {
  const urls = ['a', 'b', 'c'];
  assert.deepEqual(trackCandidateOrder(urls, 1), ['a', 'b', 'c']);
  assert.deepEqual(trackCandidateOrder(urls, 2), ['b', 'c', 'a']);
  assert.deepEqual(trackCandidateOrder(['a'], 2), ['a']);
  assert.deepEqual(trackCandidateOrder([], 2), []);
});

test('groups every language the addons return, full tracks only', () => {
  const subs: Subtitle[] = [
    { id: '1', lang: 'jpn', url: 'https://s.example/ja.srt' },
    {
      id: '2',
      lang: 'eng',
      url: 'https://s.example/en-forced.srt',
      forced: true,
    },
    { id: '3', lang: 'English', url: 'https://s.example/en.srt' },
    { id: '4', lang: 'eng', url: 'https://s.example/en.srt' },
    { id: '5', lang: 'eng', url: 'https://s.example/en-2.srt' },
    { id: '6', lang: 'spa', url: 'https://s.example/es.srt' },
    { id: '7', lang: 'eng', url: 'relative/en.srt' },
  ];
  const grouped = groupSubtitleCandidates(subs);
  assert.deepEqual(Object.keys(grouped), ['ja', 'en', 'es']);
  assert.deepEqual(grouped.en, [
    'https://s.example/en.srt',
    'https://s.example/en-2.srt',
  ]);
  assert.deepEqual(groupSubtitleCandidates([]), {});
});

test('keeps at most 8 languages, so two tracks each fit in 16', () => {
  const langs = ['eng', 'spa', 'jpn', 'fra', 'deu', 'ita', 'por', 'rus', 'kor'];
  const subs = langs.map((lang) => ({
    id: lang,
    lang,
    url: `https://s.example/${lang}.srt`,
  }));
  assert.deepEqual(Object.keys(groupSubtitleCandidates(subs)), [
    'en',
    'es',
    'ja',
    'fr',
    'de',
    'it',
    'pt',
    'ru',
  ]);
  // The user's languages come first, so they survive the cap.
  assert.deepEqual(
    Object.keys(groupSubtitleCandidates(subs, ['Korean', 'Spanish'])).slice(
      0,
      3
    ),
    ['ko', 'es', 'en']
  );
});

test('adds tracks where the file and stream lack the language', () => {
  const link = (lang: string, track: number) => `${lang}#${track}`;
  const candidates = {
    en: [
      'https://s.example/a.srt',
      'https://s.example/b.srt',
      'https://s.example/c.srt',
    ],
    es: ['https://s.example/es.srt'],
  };
  assert.deepEqual(
    etherStreamSubtitles(stream({}), candidates, link)?.map((s) => [
      s.id,
      s.lang,
      s.url,
    ]),
    [
      ['ether-en', 'en', 'en#1'],
      ['ether-en-2', 'en', 'en#2'],
      ['ether-es', 'es', 'es#1'],
    ]
  );
  const covered = stream({
    parsedFile: {
      subtitleTracks: [{ lang: 'eng', codec: 'subrip' }],
    } as ParsedStream['parsedFile'],
    subtitles: [{ id: 'x', lang: 'es', url: 'https://addon.example/es.srt' }],
  });
  assert.equal(etherStreamSubtitles(covered, candidates, link), undefined);
  assert.equal(etherStreamSubtitles(stream({}), {}, link), undefined);
});

test("links each stream's tracks with its own file", () => {
  const known = stream({
    torrent: { fileIdx: 2 },
    size: 2e9,
    filename: 'Show.S01E02.1080p.WEB-DL-GRP.mkv',
    videoHash: 'abc123',
  });
  const pack = stream({
    torrent: { fileIdx: -1 },
    filename: 'Show.S01.1080p-GRP',
  });
  assert.deepEqual(streamSubtitleExtras(known), {
    filename: 'Show.S01E02.1080p.WEB-DL-GRP.mkv',
    videoSize: 2e9,
    videoHash: 'abc123',
  });
  // A pack's NZB size isn't the file's, so it isn't passed on.
  assert.equal(streamSubtitleExtras(pack).videoSize, undefined);

  const seen: unknown[] = [];
  const [out] = prepareEtherStreams([known], {
    candidates: { es: ['https://s.example/es.srt'] },
    link: (lang, track, extras) => {
      seen.push(extras);
      return `${lang}-${track}`;
    },
  });
  assert.deepEqual(
    out.subtitles?.map((s) => s.url),
    ['es-1']
  );
  assert.deepEqual(seen, [streamSubtitleExtras(known)]);
});

test('carries the release through the track URL and back', () => {
  const user = {
    uuid: '00000000-0000-4000-8000-000000000000',
    encryptedPassword: 'pw',
    activeVariants: ['ether'],
    variantSelectorLocation: 'path' as const,
  };
  const extras = {
    filename: 'Show S01E02 & more.mkv',
    videoSize: 2000000000,
    videoHash: 'abc123',
  };
  const url = new URL(
    etherSubtitleUrl(user, 'series', 'tt1:1:2', 'pt-br', 2, extras)
  );
  assert.equal(
    url.pathname,
    `/stremio/${user.uuid}/pw/v/ether/ether/subtitles/series/tt1%3A1%3A2/pt-br_2.srt`
  );
  const back = subtitleExtrasFromQuery(Object.fromEntries(url.searchParams));
  assert.deepEqual(back, extras);
  assert.equal(
    subtitleExtrasString(back),
    'videoHash=abc123&videoSize=2000000000&filename=Show%20S01E02%20%26%20more.mkv'
  );
  assert.equal(
    etherSubtitleUrl(user, 'movie', 'tt9', 'es', 1, {}).endsWith('/es.srt'),
    true
  );
  assert.deepEqual(
    subtitleExtrasFromQuery({ videoSize: 'x', videoHash: '../' }),
    {
      filename: undefined,
      videoSize: undefined,
      videoHash: undefined,
    }
  );
});

test("drops a proxied stream's size unless its file is known", () => {
  const proxied = (over: Partial<ParsedStream>) =>
    stream({
      url: 'https://tv.example/api/v1/proxy/abc/f.mkv',
      proxied: true,
      ...over,
    });
  assert.equal(hasKnownFileSize(proxied({})), false);
  assert.equal(hasKnownFileSize(proxied({ torrent: { fileIdx: -1 } })), false);
  assert.equal(hasKnownFileSize(proxied({ torrent: { fileIdx: 4 } })), true);
});

test('finds the engine or proxy token a winner URL is served by', () => {
  assert.equal(
    etherWinnerTarget('https://tv.example/api/v1/engine/stream/TOKEN/f.mkv'),
    'TOKEN'
  );
  assert.equal(
    etherWinnerTarget('https://tv.example/api/v1/proxy/P1/f.mkv'),
    'P1'
  );
  assert.equal(etherWinnerTarget('https://cdn.example/f.mkv'), undefined);
});

test('keys a playback winner by link and client', () => {
  const parts = {
    encryptedStoreAuth: 'a',
    fallbackKey: 'b',
    fileInfo: 'c',
    metadataId: 'd',
    filename: 'e.mkv',
  };
  assert.equal(etherWinnerKey(parts), etherWinnerKey({ ...parts }));
  assert.notEqual(
    etherWinnerKey(parts),
    etherWinnerKey({ ...parts, clientIp: '10.0.0.1' })
  );
  assert.notEqual(
    etherWinnerKey(parts),
    etherWinnerKey({ ...parts, fileInfo: 'x' })
  );
});
