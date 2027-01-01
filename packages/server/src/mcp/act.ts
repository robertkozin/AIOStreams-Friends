import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  BLOCKLIST_VERDICTS,
  Cache,
  clearDiskCacheByName,
  createLogger,
  isValidReleaseKey,
  ReleaseBlocklistRepository,
  stopStream,
  TaskManager,
  type BlocklistVerdict,
} from '@aiostreams/core';
import { applyEdit, getPath, savedConfig, saveConfig } from './context.js';
import { editShape } from './pipeline.js';
import { credsShape, ok, secretsRedacted } from './util.js';

const logger = createLogger('mcp');

const leaf = (path: string) => path.split('.').at(-1) ?? '';

export function registerActTools(server: McpServer): void {
  server.registerTool(
    'config_update',
    {
      description:
        "Edit the saved config: set values at dotted paths and remove others, validated against the schema. dryRun (the default) only validates and shows each changed path's value before and after; dryRun=false saves it, as the configure page would, and the next request uses it. Try the edit with streams_compare first.",
      inputSchema: {
        edit: editShape,
        dryRun: z.boolean().default(true),
        ...credsShape,
      },
    },
    async ({ edit, dryRun, uuid, password }) => {
      const creds = { uuid, password };
      const before = await savedConfig(creds);
      const after = applyEdit(before, edit);
      await saveConfig(after, creds, dryRun);
      const paths = [
        ...(edit.set ?? []).map((s) => s.path),
        ...(edit.unset ?? []),
      ];
      if (!dryRun) logger.warn({ paths }, 'config updated over MCP');
      return ok({
        saved: !dryRun,
        changes: paths.map((path) => ({
          path,
          before: secretsRedacted(getPath(before, path), leaf(path)),
          after: secretsRedacted(getPath(after, path), leaf(path)),
        })),
      });
    }
  );

  server.registerTool(
    'tasks_run',
    {
      description:
        'Run a scheduled task now (see system_status for the ids). Destructive tasks need confirm=true.',
      inputSchema: { id: z.string(), confirm: z.boolean().default(false) },
    },
    async ({ id, confirm }) => {
      const task = TaskManager.get(id);
      if (!task) throw new Error('Unknown task');
      if (TaskManager.isRunning(task.id))
        throw new Error('Task already running');
      if (task.destructive && !confirm) {
        throw new Error('This task is destructive: pass confirm=true');
      }
      logger.info({ task: task.id }, 'task run requested over MCP');
      return ok(await TaskManager.requestRun(task.id));
    }
  );

  server.registerTool(
    'cache_clear',
    {
      description:
        'Clear one cache by its name/prefix (see system_status caches), e.g. to make addons fetch fresh results for the next streams_explain.',
      inputSchema: { prefix: z.string().min(1) },
    },
    async ({ prefix }) => {
      if (await clearDiskCacheByName(prefix)) return ok({ cleared: prefix });
      if (!(await Cache.clearPrefix(prefix))) {
        throw new Error('Unknown cache prefix');
      }
      logger.warn({ prefix }, 'cache cleared over MCP');
      return ok({ cleared: prefix });
    }
  );

  server.registerTool(
    'blocklist_mark',
    {
      description:
        "Mark releases on the release blocklist (so they're filtered out) or, with verdict 'allow', lift a verdict and override remote ones. Keys are release keys from streams_find: wd1:…, btih:<infohash> or nh1:….",
      inputSchema: {
        keys: z.array(z.string()).min(1).max(50),
        verdict: z.enum([
          ...(BLOCKLIST_VERDICTS as [BlocklistVerdict, ...BlocklistVerdict[]]),
          'allow',
        ]),
      },
    },
    async ({ keys, verdict }) => {
      const normalised = keys.map((k) =>
        /^[a-f0-9]{40}$/i.test(k) ? `btih:${k.toLowerCase()}` : k
      );
      const bad = normalised.filter((k) => !isValidReleaseKey(k));
      if (bad.length)
        throw new Error(`Invalid release keys: ${bad.join(', ')}`);
      for (const key of normalised) {
        if (verdict === 'allow') await ReleaseBlocklistRepository.retract(key);
        else {
          await ReleaseBlocklistRepository.markVerdict(
            key,
            verdict as BlocklistVerdict,
            []
          );
        }
      }
      logger.warn({ keys: normalised, verdict }, 'blocklist changed over MCP');
      return ok({ done: normalised.length, verdict });
    }
  );

  server.registerTool(
    'stream_stop',
    {
      description:
        'Stop one live stream session (ids from playback_sessions live).',
      inputSchema: { sessionId: z.string() },
    },
    async ({ sessionId }) => {
      if (!(await stopStream(sessionId))) throw new Error('stream not found');
      return ok({ stopped: true });
    }
  );
}
