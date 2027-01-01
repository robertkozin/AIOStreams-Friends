import { timingSafeEqual } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createLogger } from '@aiostreams/core';
import { mcpSettings } from './context.js';
import { registerObserveTools } from './observe.js';
import { registerPipelineTools } from './pipeline.js';
import { registerActTools } from './act.js';

const logger = createLogger('mcp');

const INSTRUCTIONS = `AIOStreams debugging and tuning. One instance, one config (the default for every tool), shared by friends as Jellyfin profiles.

Seeing what happens:
- logs_search, system_status, analytics, playback_sessions, usenet_stats, media_info, app_reports (reports the apps sent) show the running instance.
- config_get (outline, then a dotted path) and addons_status show the config and the addons it resolves to.

Why a title's results look the way they do:
- streams_explain type+id runs the real pipeline and reports every removal by stage and reason plus the ranked result. Then streams_find (one stream in full: fate, parsed fields, sort key, what the formatter shows) and expression_test (SEL against that run) drill in.
- hls_inspect shows how the remuxer handles a usenet stream URL for browser/TV playback.

Improving results:
- Try a change with streams_compare (or streams_explain with edit) before config_update, which validates with dryRun=true by default. config_schema says what a key takes. format_preview renders a formatter template against a run.
- Syntax references (in the repo): packages/docs/content/docs/reference/stream-expressions.mdx, custom-formatter.mdx, config-expressions.mdx, and guides/scored-sorting.mdx.

Good test ids: a movie 'tt…', an episode 'tt…:<season>:<episode>'. Addon results are live, so two runs can differ slightly.`;

function buildServer(): McpServer {
  const server = new McpServer(
    { name: 'aiostreams', version: '1.0.0' },
    { instructions: INSTRUCTIONS }
  );
  registerObserveTools(server);
  registerPipelineTools(server);
  if (!mcpSettings.readOnly) registerActTools(server);
  return server;
}

function authorised(req: Request): boolean {
  const token = mcpSettings.token;
  const header = req.headers.authorization ?? '';
  const given = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

const router: Router = Router();

router.use((req, res, next) => {
  if (!mcpSettings.token) {
    res.status(404).end();
    return;
  }
  if (!authorised(req)) {
    res.status(401).json({ error: 'unauthorised' });
    return;
  }
  next();
});

// Stateless: a server and transport per request, as the SDK's example does.
router.post('/', async (req: Request, res: Response) => {
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    logger.error(
      { err: err instanceof Error ? err.message : err },
      'mcp request failed'
    );
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal server error' },
        id: null,
      });
    }
  }
});

router.all('/', (_req, res) => {
  res.status(405).json({
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Method not allowed.' },
    id: null,
  });
});

export default router;
