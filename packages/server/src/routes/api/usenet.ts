import { Router, type Request, type Response } from 'express';
import { corsMiddleware } from '../../middlewares/cors.js';
import { serveEngineStream } from './engine.js';
import { hlsMasterUrl } from './hls.js';

const router: Router = Router();

router.use(corsMiddleware);

// Links handed out before streams moved to /api/v1/engine/stream.
router.get('/stream/:token{/:filename}', serveEngineStream);

/**
 * The same stream as HLS, for players that cannot open the file itself. The
 * playlist lives under the HLS route, whose relative paths need it there.
 */
router.get('/hls/:token/master.m3u8', (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.redirect(302, hlsMasterUrl(String(req.params.token)));
});

export default router;
