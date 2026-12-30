import { Router, type Request, type Response } from 'express';
import {
  AIOStreams,
  createLogger,
  etherSubtitleFile,
  etherTitleKey,
  type EtherSubtitleStats,
  subtitleExtrasFromQuery,
} from '@aiostreams/core';

const logger = createLogger('ether');
const router: Router = Router();

interface Params {
  type: string;
  id: string;
  track: string;
}

function notFound(res: Response) {
  res.status(404).type('text/plain').send('not found');
}

/**
 * A subtitle track listed on Ether's streams, under the user's config URL.
 * It asks the user's subtitle addons the way Stremio would for the stream's
 * file (the `filename` / `videoSize` / `videoHash` in the query), and serves
 * the first file that downloads, as the provider sent it. Ether keeps only a
 * 200, so anything else is a plain 404 and Ether moves on.
 */
router.get(
  '/:type/:id/:track.srt',
  async (req: Request<Params>, res: Response) => {
    const userData = req.userData;
    // `en` or `pt-br` is a language's first track, `en_2` its second.
    const track = /^([a-z]{2,3}(?:-[a-z0-9]{2,4})?)(?:_([2-9]))?$/.exec(
      req.params.track
    );
    if (!userData || !track) return notFound(res);
    const { type, id } = req.params;
    const started = Date.now();
    const extras = subtitleExtrasFromQuery(req.query);
    const stats: EtherSubtitleStats = { source: 'none' };
    let engine: Promise<AIOStreams> | undefined;
    const served = (bytes: number) =>
      logger.info(
        {
          id,
          lang: track[1],
          track: Number(track[2] ?? 1),
          file: extras.filename,
          ...stats,
          bytes,
          ms: Date.now() - started,
        },
        bytes ? 'Ether subtitle served' : 'Ether subtitle not found'
      );
    try {
      const file = await etherSubtitleFile({
        titleKey: etherTitleKey(
          { ...userData, uuid: req.uuid ?? userData.uuid },
          type,
          id
        ),
        lang: track[1],
        track: Number(track[2] ?? 1),
        extras,
        stats,
        lookup: async (extras) => {
          engine ??= new AIOStreams(userData, {
            setupKey: req.setupKey,
          }).initialise();
          return (await (await engine).getSubtitles(type, id, extras)).data;
        },
      });
      served(file?.body.length ?? 0);
      if (!file) return notFound(res);
      res.setHeader('Content-Type', file.contentType);
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.send(file.body);
    } catch (err) {
      logger.warn(
        {
          id,
          lang: track[1],
          err: err instanceof Error ? err.message : String(err),
        },
        'Ether subtitle failed'
      );
      notFound(res);
    }
  }
);

export default router;
