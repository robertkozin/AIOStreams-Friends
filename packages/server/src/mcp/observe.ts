import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  AnalyticsRepository,
  AppReportRepository,
  Cache,
  describeDiskCaches,
  formatReportCode,
  getBandwidthOverview,
  getLiveStreams,
  getStreamHistory,
  getUsenetStatsOverview,
  logRingBuffer,
  mediaInfoProber,
  mediaInfoSummary,
  MediaInfoProbeRepository,
  TaskManager,
  type AnalyticsRange,
} from '@aiostreams/core';
import { getSystemMetrics } from '../utils/system-metrics.js';
import { credentials, getPath, savedConfig, setupAio } from './context.js';
import { ok, credsShape, secretsRedacted } from './util.js';
import { shapeInputs } from './pipeline.js';

const RANGES = ['24h', '7d', '30d', 'all'] as const;

export function registerObserveTools(server: McpServer): void {
  server.registerTool(
    'logs_search',
    {
      description:
        "Search the server's in-memory log buffer (recent logs only; what it holds depends on LOG_LEVEL). Newest first by default.",
      inputSchema: {
        q: z.string().optional().describe('Text (or regex with regex=true)'),
        regex: z.boolean().optional(),
        levels: z
          .array(z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']))
          .optional(),
        modules: z
          .array(z.string())
          .optional()
          .describe('Logger scopes, e.g. core, fetcher, hls, usenet'),
        sinceMinutes: z.number().positive().optional(),
        untilMinutesAgo: z.number().nonnegative().optional(),
        limit: z.number().int().min(1).max(1000).default(100),
        order: z.enum(['asc', 'desc']).default('desc'),
      },
    },
    async (a) => {
      const now = Date.now();
      const { records } = logRingBuffer.query({
        q: a.q,
        regex: a.regex,
        levels: a.levels,
        modules: a.modules,
        since: a.sinceMinutes ? now - a.sinceMinutes * 60_000 : undefined,
        until:
          a.untilMinutesAgo !== undefined
            ? now - a.untilMinutesAgo * 60_000
            : undefined,
        limit: a.limit,
        order: a.order,
      });
      return ok({
        buffer: logRingBuffer.stats(),
        logs: records.map((r) => ({
          t: new Date(r.ts).toISOString(),
          level: r.level,
          module: r.module,
          line: r.line,
        })),
      });
    }
  );

  server.registerTool(
    'system_status',
    {
      description:
        'Host and process metrics (CPU, memory, event loop, disk), scheduled tasks, and cache sizes.',
      inputSchema: {},
    },
    async () => {
      const described = await Cache.describe();
      return ok({
        system: await getSystemMetrics(),
        tasks: await TaskManager.list(),
        caches: {
          totals: described.totals,
          instances: [
            ...described.instances,
            ...describeDiskCaches().map((c) => ({
              name: c.name,
              backend: 'disk',
              items: c.stats.memCount + c.stats.diskCount,
              estBytes: c.stats.memBytes + c.stats.diskBytes,
            })),
          ],
        },
      });
    }
  );

  server.registerTool(
    'analytics',
    {
      description:
        'Request analytics: overview, requests over time, per-addon latency and errors, feature use, user activity.',
      inputSchema: {
        section: z.enum([
          'overview',
          'requests',
          'addons',
          'features',
          'users',
        ]),
        range: z.enum(RANGES).default('7d'),
      },
    },
    async ({ section, range }) => {
      const r = range as AnalyticsRange;
      switch (section) {
        case 'overview':
          return ok(await AnalyticsRepository.overview());
        case 'requests':
          return ok(await AnalyticsRepository.requests(r));
        case 'addons':
          return ok(await AnalyticsRepository.addons(r));
        case 'features':
          return ok(await AnalyticsRepository.features(r));
        case 'users':
          return ok({
            growth: await AnalyticsRepository.userGrowth(r),
            topUsers: await AnalyticsRepository.topUsers(r),
          });
      }
    }
  );

  server.registerTool(
    'playback_sessions',
    {
      description:
        'Streams being watched now (usenet and proxied), finished sessions with their bytes and errors, or bandwidth totals. Sessions carry the Jellyfin profile (username).',
      inputSchema: {
        view: z.enum(['live', 'history', 'bandwidth']),
        q: z.string().optional().describe('history: search text'),
        username: z.string().optional().describe('history: one profile'),
        transport: z.enum(['usenet', 'proxy']).optional(),
        limit: z.number().int().min(1).max(200).default(30),
        offset: z.number().int().min(0).default(0),
        window: z.enum(['24h', '7d', '30d']).default('24h'),
      },
    },
    async (a) => {
      if (a.view === 'live') return ok(await getLiveStreams());
      if (a.view === 'bandwidth')
        return ok(await getBandwidthOverview(a.window));
      return ok(
        await getStreamHistory({
          limit: a.limit,
          offset: a.offset,
          username: a.username,
          transport: a.transport,
          search: a.q,
        })
      );
    }
  );

  server.registerTool(
    'usenet_stats',
    {
      description:
        'The native usenet engine: live connections and throughput, per-provider success/failure and article stats, time series.',
      inputSchema: {
        window: z.enum(['24h', '7d', '30d', 'all']).default('24h'),
      },
    },
    async ({ window }) => ok(await getUsenetStatsOverview(window as never))
  );

  server.registerTool(
    'media_info',
    {
      description:
        'Media probing (ffprobe of streams for codecs/tracks): summary, the live probe queue, or the probe attempt log.',
      inputSchema: {
        view: z.enum(['summary', 'live', 'probes']),
        q: z.string().optional(),
        outcome: z.string().optional().describe('probes: filter by outcome'),
        limit: z.number().int().min(1).max(200).default(30),
      },
    },
    async (a) => {
      if (a.view === 'summary') return ok(await mediaInfoSummary());
      if (a.view === 'live') return ok(mediaInfoProber.snapshot());
      return ok(
        await MediaInfoProbeRepository.list({
          limit: a.limit,
          offset: 0,
          search: a.q,
          outcome: a.outcome as never,
        })
      );
    }
  );

  server.registerTool(
    'app_reports',
    {
      description:
        'Crash and problem reports the apps (web, desktop, Android, TVs) sent. Without code, a page of them newest first; with code, one in full with its details/logs.',
      inputSchema: {
        code: z.string().optional(),
        page: z.number().int().min(1).default(1),
      },
    },
    async ({ code, page }) => {
      if (code) {
        const report = await AppReportRepository.get(code);
        if (!report) throw new Error('No report has that code');
        return ok({ ...report, code: formatReportCode(report.code) });
      }
      const { items, total } = await AppReportRepository.list(
        25,
        (page - 1) * 25
      );
      return ok({
        total,
        items: items.map((r) => ({
          ...r,
          code: formatReportCode(r.code),
          details: undefined,
        })),
      });
    }
  );

  server.registerTool(
    'config_get',
    {
      description:
        "Read the config (as the configure page saves it, without a parent config merged in). Without path, an outline: each top-level key with its type and size. With a dotted path (e.g. 'sortCriteria.global', 'presets.0.options', 'formatter'), that value. Secrets are masked unless includeSecrets.",
      inputSchema: {
        path: z.string().optional(),
        includeSecrets: z.boolean().default(false),
        ...credsShape,
      },
    },
    async ({ path, includeSecrets, uuid, password }) => {
      const config = await savedConfig({ uuid, password });
      if (!path) {
        return ok({
          uuid: credentials({ uuid, password }).uuid,
          outline: Object.fromEntries(
            Object.entries(config).map(([k, v]) => [
              k,
              Array.isArray(v)
                ? `array(${v.length})`
                : v && typeof v === 'object'
                  ? `object{${Object.keys(v).slice(0, 12).join(', ')}${Object.keys(v).length > 12 ? ', …' : ''}}`
                  : JSON.stringify(v)?.slice(0, 80),
            ])
          ),
          addons: (config.presets ?? []).map((p, i) => ({
            index: i,
            type: p.type,
            instanceId: p.instanceId,
            name: (p.options as { name?: string })?.name,
            enabled: p.enabled,
          })),
        });
      }
      const value = getPath(config, path);
      return ok(
        includeSecrets ? value : secretsRedacted(value, path.split('.').at(-1))
      );
    }
  );

  server.registerTool(
    'addons_status',
    {
      description:
        'Resolve the config into addons as a request would: each addon with its resources and types, and the ones whose manifest failed to load.',
      inputSchema: { ...shapeInputs, ...credsShape },
    },
    async ({ uuid, password, ...shape }) => {
      const aio = await setupAio({ uuid, password }, shape);
      return ok({
        resources: aio.getResources(),
        catalogs: aio
          .getCatalogs()
          .map((c) => `${c.type}/${c.id} ${c.name ?? ''}`),
        failed: aio.getFailedAddons().map((a) => ({
          name: a.name,
          manifestUrl: a.manifestUrl?.replace(/\/[^/]{24,}\//g, '/…/'),
        })),
      });
    }
  );
}
