import assert from 'node:assert/strict';
import { test } from 'node:test';
import { engineStreamPath } from '../engine/urls.js';
import { encodeUsenetStreamToken } from '../usenet/integration/tokens.js';
import { remuxableUsenetToken, usenetStreamToken } from './input.js';

const token = (filename: string) =>
  encodeUsenetStreamToken({
    nzb: 'https://indexer.example/nzb/1',
    hash: 'abc123',
    filename,
  });

test('reads the token of an engine stream URL', () => {
  const t = token('Movie.2024.mkv');
  const url = `https://tv.example${engineStreamPath(t, 'Movie.2024.mkv')}`;
  assert.equal(usenetStreamToken(url), t);
  assert.equal(remuxableUsenetToken(url), t);
});

test('reads the token of a usenet stream URL handed out before the engine', () => {
  const t = token('Movie.2024.mkv');
  const url = `https://tv.example/api/v1/usenet/stream/${t}/Movie.2024.mkv`;
  assert.equal(remuxableUsenetToken(url), t);
});

test('offers no remux of a container the remuxer cannot read', () => {
  const t = token('Movie.2024.avi');
  const url = `https://tv.example${engineStreamPath(t, 'Movie.2024.avi')}`;
  assert.equal(usenetStreamToken(url), t);
  assert.equal(remuxableUsenetToken(url), undefined);
});
