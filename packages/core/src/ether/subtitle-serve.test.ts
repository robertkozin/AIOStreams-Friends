import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from 'undici';
// Loads the utils graph first: importing utils/cache.js on its own is circular.
import '../utils/index.js';
import type { Subtitle } from '../db/schemas.js';
import { etherSubtitleFile, looksLikeSubtitle } from './subtitles.js';

const SRT = '1\n00:00:01,000 --> 00:00:02,000\nHello\n';

function mockSubs(t: { after(fn: () => void): void }) {
  const agent = new MockAgent();
  agent.disableNetConnect();
  const previous = getGlobalDispatcher();
  setGlobalDispatcher(agent);
  t.after(() => setGlobalDispatcher(previous));
  return agent.get('https://s.example');
}

test('serves the release-matched file first, asking with its extras', async (t) => {
  const pool = mockSubs(t);
  pool
    .intercept({ path: '/release.srt' })
    .reply(200, SRT.replace('Hello', 'Release'));
  const asked: (string | undefined)[] = [];
  const lookup = async (extras?: string): Promise<Subtitle[]> => {
    asked.push(extras);
    return [{ id: 'r', lang: 'eng', url: 'https://s.example/release.srt' }];
  };
  const titleKey = 'title-release-first';
  const body = await etherSubtitleFile({
    titleKey,
    lang: 'en',
    track: 1,
    extras: { filename: 'Show.S01E02.mkv', videoSize: 5 },
    lookup,
  });
  assert.match(body?.body.toString() ?? '', /Release/);
  assert.deepEqual(asked, ['videoSize=5&filename=Show.S01E02.mkv']);
});

test('falls back to the title results when the release file fails', async (t) => {
  const pool = mockSubs(t);
  pool.intercept({ path: '/dead.srt' }).reply(404, 'gone');
  pool.intercept({ path: '/title.srt' }).reply(200, SRT);
  const titleKey = 'title-fallback';
  const body = await etherSubtitleFile({
    titleKey,
    lang: 'en',
    track: 1,
    extras: { filename: 'Other.mkv' },
    // With extras the addon finds the release's file, without them the title's.
    lookup: async (extras) => [
      extras
        ? { id: 'd', lang: 'eng', url: 'https://s.example/dead.srt' }
        : { id: 't', lang: 'eng', url: 'https://s.example/title.srt' },
    ],
  });
  assert.match(body?.body.toString() ?? '', /Hello/);
});

test('answers nothing for a language with no candidates', async (t) => {
  mockSubs(t);
  const body = await etherSubtitleFile({
    titleKey: 'title-empty',
    lang: 'ja',
    track: 1,
    extras: {},
    lookup: async () => [],
  });
  assert.equal(body, undefined);
});

test('passes any subtitle format through, refusing only error pages', async (t) => {
  const ass =
    '[Script Info]\nTitle: x\n\n[Events]\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Hi\n';
  const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
  assert.equal(looksLikeSubtitle(Buffer.from(ass)), true);
  assert.equal(looksLikeSubtitle(zip), true);
  assert.equal(
    looksLikeSubtitle(
      Buffer.from('\uFEFF1\n00:00:01,000 --> 00:00:02,000\nHi')
    ),
    true
  );
  assert.equal(
    looksLikeSubtitle(Buffer.from('<SAMI><BODY></BODY></SAMI>')),
    true
  );
  assert.equal(
    looksLikeSubtitle(Buffer.from('  <!DOCTYPE html><html>')),
    false
  );
  assert.equal(looksLikeSubtitle(Buffer.from('{"error":"limit"}')), false);
  assert.equal(looksLikeSubtitle(Buffer.from('[{"error":"limit"}]')), false);
  assert.equal(looksLikeSubtitle(Buffer.alloc(0)), false);

  const pool = mockSubs(t);
  pool.intercept({ path: '/page.srt' }).reply(200, '<html>rate limited</html>');
  pool
    .intercept({ path: '/styled.ass' })
    .reply(200, ass, { headers: { 'content-type': 'text/x-ssa' } });
  const file = await etherSubtitleFile({
    titleKey: 'title-passthrough',
    lang: 'ja',
    track: 1,
    extras: {},
    lookup: async () => [
      { id: 'p', lang: 'jpn', url: 'https://s.example/page.srt' },
      { id: 's', lang: 'jpn', url: 'https://s.example/styled.ass' },
    ],
  });
  assert.equal(file?.body.toString(), ass, 'unchanged, styling kept');
  assert.equal(file?.contentType, 'text/x-ssa');
});

test('unzips a gzip file served as is, which Ether cannot read', async (t) => {
  const pool = mockSubs(t);
  pool
    .intercept({ path: '/packed.srt.gz' })
    .reply(200, gzipSync(Buffer.from(SRT)));
  const file = await etherSubtitleFile({
    titleKey: 'title-gzip',
    lang: 'en',
    track: 1,
    extras: {},
    lookup: async () => [
      { id: 'g', lang: 'eng', url: 'https://s.example/packed.srt.gz' },
    ],
  });
  assert.equal(file?.body.toString(), SRT);
});
