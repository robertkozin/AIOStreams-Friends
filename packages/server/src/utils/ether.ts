import type { Request, Response } from 'express';
import {
  etherFailure,
  etherSubtitleUrl,
  etherTitleKey,
  etherWinnerKey,
  forgetEtherWinnerTarget,
  isEtherStreamRequest,
  isEtherUserAgent,
  prepareEtherStreams,
  recallEtherWinner,
  rememberEtherWinner,
  startEtherSubtitleLookup,
  createLogger,
  type AIOStreams,
} from '@aiostreams/core';

/** Every Ether line shares this module, so one grep reads as a timeline. */
const logger = createLogger('ether');

/** Where a URL leads, without its tokens. */
function urlKind(url: string): string {
  if (url.includes('/api/v1/engine/stream/')) return 'engine';
  if (url.includes('/api/v1/proxy/')) return 'proxy';
  try {
    return new URL(url).host;
  } catch {
    return 'relative';
  }
}

type StreamsResponse = Awaited<ReturnType<AIOStreams['getStreams']>>;

/**
 * Ether's side of `/stream`; undefined for any other client. The subtitle
 * lookup starts now, beside `getStreams`, and `after` applies the post-pass.
 */
export function etherStreams(
  req: Pick<Request, 'get' | 'userData' | 'uuid'>,
  aiostreams: AIOStreams,
  type: string,
  id: string
) {
  const userData = req.userData;
  if (
    !userData ||
    !isEtherStreamRequest(req.get('user-agent'), userData.activeVariants)
  ) {
    return undefined;
  }
  const started = Date.now();
  const userAgent = req.get('user-agent');
  const byUserAgent = isEtherUserAgent(userAgent);
  if (!byUserAgent) {
    // Playback links are only recognised by Ether's User-Agent, so an Ether
    // that sends another one gets static clips there again.
    logger.warn(
      { userAgent, type, id },
      'stream on the ether variant without an Ether User-Agent'
    );
  }
  const user = { ...userData, uuid: req.uuid ?? userData.uuid };
  const subtitles = startEtherSubtitleLookup(
    etherTitleKey(user, type, id),
    async () => (await aiostreams.getSubtitles(type, id)).data ?? [],
    userData.preferredLanguages
  );
  return {
    async after(response: StreamsResponse): Promise<StreamsResponse> {
      const settled = await subtitles.settle();
      const { candidates } = settled;
      const before = response.data.streams;
      const streams = prepareEtherStreams(
        before,
        candidates && {
          candidates,
          link: (lang, track, extras) =>
            etherSubtitleUrl(user, type, id, lang, track, extras),
        }
      );
      logger.info(
        {
          type,
          id,
          userAgent: byUserAgent ? userAgent?.split(' ')[0] : 'variant only',
          streams: streams.length,
          // Ether keeps our order, so these are what it opens first.
          top: streams
            .slice(0, 3)
            .map((s) => s.filename ?? s.folderName ?? s.id),
          sizesDropped: streams.filter(
            (s, i) => before[i].size !== undefined && s.size === undefined
          ).length,
          subtitleLanguages: Object.keys(candidates ?? {}),
          subtitlesCached: settled.cached,
          subtitlesLate: settled.late,
          subtitleWaitMs: settled.waitedMs,
          ms: Date.now() - started,
        },
        'Ether streams'
      );
      return { ...response, data: { ...response.data, streams } };
    },
  };
}

/**
 * Answers a failed playback request from Ether with a plain status, never a
 * static clip: Ether waits out its Play deadline on a short video, and moves
 * to its next candidate at once on anything else that isn't 206.
 */
export function sendEtherFailure(
  res: Response,
  code: string | undefined,
  /** Where an engine or proxy link failed, so its memo is dropped and logged. */
  failed?: { route: 'engine' | 'proxy'; target?: string }
) {
  const { status, body } = etherFailure(code);
  if (failed) {
    void (async () => {
      const memoCleared = failed.target
        ? await forgetEtherWinnerTarget(failed.target)
        : false;
      logger.warn(
        { route: failed.route, code, status, memoCleared },
        'Ether link failed'
      );
    })();
  }
  if (res.headersSent) return;
  res.status(status).type('text/plain').setHeader('Cache-Control', 'no-store');
  res.send(body);
}

/** Ether's side of the playback route; undefined for any other client. */
export function etherPlayback(
  req: Request<{
    encryptedStoreAuth: string;
    fallbackKey?: string;
    fileInfo: string;
    metadataId: string;
    filename: string;
  }>,
  res: Response
) {
  if (!isEtherUserAgent(req.get('user-agent'))) return undefined;
  const key = etherWinnerKey({ ...req.params, clientIp: req.userIp });
  const started = Date.now();
  const base = {
    title: req.params.metadataId,
    file: req.params.filename,
  };
  return {
    /** Redirects to the URL this link last won, when there is one. */
    async replay(): Promise<boolean> {
      const url = await recallEtherWinner(key);
      if (!url) return false;
      res.setHeader('Cache-Control', 'no-store');
      res.redirect(307, url);
      logger.info(
        {
          ...base,
          outcome: 'memo',
          to: urlKind(url),
          ms: Date.now() - started,
        },
        'Ether playback'
      );
      return true;
    },
    async remember(url: string, failedOver: boolean): Promise<void> {
      logger.info(
        {
          ...base,
          outcome: failedOver ? 'failed over' : 'clicked',
          to: urlKind(url),
          ms: Date.now() - started,
        },
        'Ether playback'
      );
      if (!url.includes('/static/')) await rememberEtherWinner(key, url);
    },
    fail(code: string | undefined) {
      const { status } = etherFailure(code);
      logger.warn(
        { ...base, outcome: 'failed', code, status, ms: Date.now() - started },
        'Ether playback'
      );
      sendEtherFailure(res, code);
    },
  };
}
