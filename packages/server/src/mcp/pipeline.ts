import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  createFormatter,
  FileParser,
  inspectHls,
  StreamSelector,
  UserDataSchema,
  validateTemplate,
  type ParsedStream,
  type StreamFate,
  type UserData,
} from '@aiostreams/core';
import {
  fateSummary,
  getRun,
  prune,
  runPipeline,
  sizeOf,
  streamSummary,
  type ConfigEdit,
  type PipelineRun,
} from './context.js';
import { credsShape, ok } from './util.js';

export const editShape = z
  .object({
    set: z
      .array(z.object({ path: z.string(), value: z.unknown() }))
      .optional()
      .describe(
        "Values to set at dotted paths, e.g. { path: 'sortCriteria.global', value: [...] } or { path: 'excludedStreamExpressions', value: [...] }"
      ),
    unset: z.array(z.string()).optional().describe('Dotted paths to remove'),
  })
  .describe(
    'An edit to the saved config, applied to a copy. Paths are the same as config_get shows.'
  );

export const shapeInputs = {
  profile: z
    .string()
    .optional()
    .describe(
      "A Jellyfin profile's name or id: the run gets that profile's variants, as when it's signed in. Defaults to the owner."
    ),
  variants: z
    .array(z.string())
    .optional()
    .describe("Variant ids to apply instead of the profile's"),
  userAgent: z
    .string()
    .optional()
    .describe('User agent the auto-variant conditions see'),
};

const TYPES = z
  .enum(['movie', 'series', 'anime', 'channel', 'tv'])
  .or(z.string())
  .describe("Stremio type: 'movie' or 'series'");
const ID = z
  .string()
  .describe(
    "Stremio id: 'tt0111161' for a movie, 'tt0944947:1:1' for an episode (also kitsu:/mal:/anilist: ids)"
  );

// ---------------------------------------------------------------------------

/** A key that names one release across runs (stream ids are random). */
function releaseOf(s: {
  addon?: { name?: string } | string;
  service?: { id?: string } | string;
  filename?: string;
  folderName?: string;
  name?: string;
  originalName?: string;
  size?: number;
}): string {
  const addon = typeof s.addon === 'string' ? s.addon : s.addon?.name;
  const service = typeof s.service === 'string' ? s.service : s.service?.id;
  return [
    addon,
    service,
    s.filename ?? s.folderName ?? s.originalName ?? s.name,
    s.size,
  ].join('|');
}

/** Every stream the run saw, by id, as it was when it last entered a stage. */
function streamsById(run: PipelineRun): Map<string, ParsedStream> {
  const out = new Map<string, ParsedStream>();
  for (const list of run.trace.inputs.values()) {
    for (const s of list) out.set(s.id, s);
  }
  for (const s of run.final) out.set(s.id, s);
  return out;
}

function removalGroups(run: PipelineRun, examples: number) {
  const finalIds = new Set(run.final.map((s) => s.id));
  const groups = new Map<
    string,
    {
      stage: string;
      reason?: string;
      detail?: string;
      count: number;
      examples: string[];
    }
  >();
  for (const f of run.trace.fates.values()) {
    if (finalIds.has(f.id)) continue;
    const stage = f.removedAt ?? 'notInResult';
    const reason =
      f.removedAt === 'dedup'
        ? 'duplicate'
        : (f.reason ??
          (f.removedAt
            ? undefined
            : 'not in result: cut off by dynamic fetching, replaced by service wrapping, or a disabled stream type'));
    const key = `${stage}|${reason ?? ''}|${f.detail ?? ''}`;
    let g = groups.get(key);
    if (!g) {
      g = { stage, reason, detail: f.detail, count: 0, examples: [] };
      groups.set(key, g);
    }
    g.count++;
    if (g.examples.length < examples) {
      g.examples.push(
        `${f.filename ?? f.folderName ?? f.name ?? f.id} [${f.addon}${f.size ? `, ${sizeOf(f.size)}` : ''}]`
      );
    }
  }
  return [...groups.values()]
    .sort((a, b) => b.count - a.count)
    .map((g) => prune(g));
}

function stageTotals(run: PipelineRun) {
  const totals = new Map<string, { calls: number; in: number; out: number }>();
  for (const s of run.trace.stages) {
    const t = totals.get(s.stage) ?? { calls: 0, in: 0, out: 0 };
    t.calls++;
    t.in += s.in;
    t.out += s.out;
    totals.set(s.stage, t);
  }
  return Object.fromEntries(totals);
}

function perAddon(run: PipelineRun) {
  const out: Record<string, { fetched: number; final: number }> = {};
  for (const f of run.trace.fates.values()) {
    (out[f.addon] ??= { fetched: 0, final: 0 }).fetched++;
  }
  for (const s of run.final) {
    (out[s.addon.name] ??= { fetched: 0, final: 0 }).final++;
  }
  return out;
}

function finalList(run: PipelineRun, limit: number, formatted: boolean) {
  return run.final.slice(0, limit).map((s, i) =>
    prune({
      rank: i + 1,
      ...streamSummary(s),
      shown: formatted ? run.formatted.get(s.id) : undefined,
    })
  );
}

function explainRun(
  run: PipelineRun,
  opts: { limit: number; examples: number; formatted: boolean }
) {
  return {
    runId: run.runId,
    request: `${run.type}/${run.id}`,
    profile: run.profile,
    variants: run.variants.length ? run.variants : undefined,
    edited: run.edit ? true : undefined,
    ms: run.ms,
    counts: {
      fetched: run.trace.fates.size,
      final: run.final.length,
    },
    stages: stageTotals(run),
    perAddon: perAddon(run),
    errors: run.errors,
    failedAddons: run.failedAddons.length ? run.failedAddons : undefined,
    removed: removalGroups(run, opts.examples),
    final: finalList(run, opts.limit, opts.formatted),
    hint: 'streams_find shows one stream in full (parsed fields, fate, sort key); expression_test and format_preview work on this run by runId.',
  };
}

// ---------------------------------------------------------------------------

export function registerPipelineTools(server: McpServer): void {
  server.registerTool(
    'streams_explain',
    {
      description:
        'Run the real stream pipeline for one title (as Stremio/Jellyfin would request it, bypassing the pipeline result cache; addon caches still apply) and report what happened: per-stage counts, per-addon fetched vs kept, every removal grouped by stage and reason (filter rule, excluded expression, duplicate, limit…), errors, and the final ranked list with what the formatter shows. Optionally with an edit to the config applied to a copy (nothing is saved). Returns a runId other tools use.',
      inputSchema: {
        type: TYPES,
        id: ID,
        edit: editShape.optional(),
        limit: z
          .number()
          .int()
          .min(0)
          .max(200)
          .default(20)
          .describe('How many final streams to list'),
        examples: z
          .number()
          .int()
          .min(0)
          .max(20)
          .default(3)
          .describe('Example streams per removal group'),
        formatted: z
          .boolean()
          .default(true)
          .describe('Include the formatted name/description'),
        ...shapeInputs,
        ...credsShape,
      },
    },
    async (a) => {
      const run = await runPipeline({
        type: a.type,
        id: a.id,
        edit: a.edit as ConfigEdit | undefined,
        creds: { uuid: a.uuid, password: a.password },
        shape: a,
      });
      return ok(explainRun(run, a));
    }
  );

  server.registerTool(
    'streams_find',
    {
      description:
        'Look up streams of a run by a case-insensitive regex over filename, folder, names, release group, indexer and id: what became of each (kept at rank N, or removed where and why, or merged into which stream), its parsed fields, the sort key that placed it, and what the formatter shows. Use it to answer "why is X missing / ranked below Y".',
      inputSchema: {
        runId: z.string().optional().describe('Defaults to the latest run'),
        match: z.string(),
        limit: z.number().int().min(1).max(50).default(10),
      },
    },
    async ({ runId, match, limit }) => {
      const run = getRun(runId);
      const re = new RegExp(match, 'i');
      const byId = streamsById(run);
      const rank = new Map(run.final.map((s, i) => [s.id, i + 1]));
      const hits: Record<string, unknown>[] = [];
      const consider = (id: string, fate?: StreamFate) => {
        const s = byId.get(id);
        const text = [
          id,
          s?.filename,
          s?.folderName,
          s?.originalName,
          s?.originalDescription,
          s?.parsedFile?.releaseGroup,
          s?.indexer,
          fate?.filename,
          fate?.name,
        ]
          .filter(Boolean)
          .join('\n');
        if (!re.test(text)) return;
        hits.push(
          prune({
            rank: rank.get(id),
            fate: fate
              ? fateSummary(fate)
              : 'appeared after fetching (service wrapping)',
            stream: s ? streamSummary(s) : undefined,
            parsed: s?.parsedFile,
            sortKey:
              s && rank.has(id)
                ? run.sorter.explainSortKey(s, run.context)
                : undefined,
            shown: run.formatted.get(id),
            url: s?.url,
            mergedDuplicates: s?.duplicates?.length
              ? s.duplicates.map(
                  (d) => `${d.addon?.name} ${d.service?.id ?? ''}`
                )
              : undefined,
          })
        );
      };
      for (const [id, fate] of run.trace.fates) {
        if (hits.length >= limit) break;
        consider(id, fate);
      }
      for (const s of run.final) {
        if (hits.length >= limit) break;
        if (!run.trace.fates.has(s.id)) consider(s.id);
      }
      return ok({ runId: run.runId, matches: hits.length, hits });
    }
  );

  server.registerTool(
    'streams_compare',
    {
      description:
        'Run the pipeline for a title twice, with the saved config and with an edit (nothing is saved), and diff the results: final counts, removal reasons, the top N of each, and which releases entered, left or moved. The way to try a sort, filter, expression or limit change before saving it with config_update.',
      inputSchema: {
        type: TYPES,
        id: ID,
        edit: editShape,
        limit: z.number().int().min(1).max(100).default(15),
        ...shapeInputs,
        ...credsShape,
      },
    },
    async (a) => {
      const creds = { uuid: a.uuid, password: a.password };
      const base = await runPipeline({
        type: a.type,
        id: a.id,
        creds,
        shape: a,
      });
      const next = await runPipeline({
        type: a.type,
        id: a.id,
        creds,
        shape: a,
        edit: a.edit as ConfigEdit,
      });
      const ranks = (run: PipelineRun) =>
        new Map(run.final.map((s, i) => [releaseOf(s), i + 1]));
      const br = ranks(base);
      const nr = ranks(next);
      const label = (s: ParsedStream) =>
        `${s.filename ?? s.folderName ?? s.originalName} [${s.addon.name}${s.service ? ` ${s.service.id}${s.service.cached ? '+' : ''}` : ''}${s.size ? `, ${sizeOf(s.size)}` : ''}]`;
      const top = (run: PipelineRun, other: Map<string, number>) =>
        run.final.slice(0, a.limit).map((s, i) => {
          const was = other.get(releaseOf(s));
          return `${i + 1}. ${label(s)}${was === undefined ? ' (new)' : was !== i + 1 ? ` (was ${was})` : ''}`;
        });
      const reasons = (run: PipelineRun) =>
        Object.fromEntries(
          removalGroups(run, 0).map((g) => [
            [g.stage, g.reason, g.detail].filter(Boolean).join(': '),
            g.count,
          ])
        );
      const br2 = reasons(base);
      const nr2 = reasons(next);
      const reasonDiff = Object.fromEntries(
        [...new Set([...Object.keys(br2), ...Object.keys(nr2)])]
          .map((k) => [k, { before: br2[k] ?? 0, after: nr2[k] ?? 0 }])
          .filter(([, v]) => (v as any).before !== (v as any).after)
      );
      const left = base.final
        .filter((s) => !nr.has(releaseOf(s)))
        .slice(0, a.limit)
        .map(label);
      return ok({
        baseRunId: base.runId,
        editedRunId: next.runId,
        final: { before: base.final.length, after: next.final.length },
        removalReasonChanges: reasonDiff,
        topBefore: top(base, nr),
        topAfter: top(next, br),
        leftTheResult: left,
        note: 'Addon results can differ between runs (live scrapers); compare what the edit touches.',
      });
    }
  );

  server.registerTool(
    'expression_test',
    {
      description:
        "Evaluate a stream expression (SEL, as used by excluded/required/included/ranked stream expressions, preferred expressions and the preload selector) against a run's streams, with that run's context (title, season, episode, metadata). Returns the streams it selects, or the error. stage picks which streams: 'final' (the result), 'beforeExpressions' (what the excluded/required expressions saw), 'fetched' (what the filters were given).",
      inputSchema: {
        expression: z.string(),
        runId: z.string().optional(),
        stage: z
          .enum(['final', 'beforeExpressions', 'fetched'])
          .default('beforeExpressions'),
        limit: z.number().int().min(1).max(100).default(25),
      },
    },
    async ({ expression, runId, stage, limit }) => {
      const run = getRun(runId);
      const streams =
        stage === 'final'
          ? run.final
          : (run.trace.inputs.get(
              stage === 'fetched' ? 'filter' : 'streamExpressions'
            ) ?? []);
      const rank = new Map(run.final.map((s, i) => [s.id, i + 1]));
      const selector = new StreamSelector(run.context.toExpressionContext());
      const selected = await selector.select(streams, expression);
      return ok({
        runId: run.runId,
        stage,
        of: streams.length,
        selected: selected.length,
        streams: selected.slice(0, limit).map((s) =>
          prune({
            rank: rank.get(s.id),
            id: s.id,
            addon: s.addon.name,
            filename: s.filename ?? s.folderName ?? s.originalName,
            size: sizeOf(s.size),
            service: s.service?.id,
            cached: s.service?.cached,
          })
        ),
        pins: Object.fromEntries(selector.getPinInstructions()),
      });
    }
  );

  server.registerTool(
    'format_preview',
    {
      description:
        "Render a run's final streams with a formatter: a custom template { name, description } (the custom formatter syntax, see packages/docs/content/docs/reference/custom-formatter.mdx), or a built-in formatterId (torrentio, torbox, gdrive, lightgdrive, minimalisticgdrive, prism, tamtaro). Shows the current output next to the new one, and template diagnostics. Nothing is saved: save with config_update on 'formatter'.",
      inputSchema: {
        runId: z.string().optional(),
        template: z
          .object({ name: z.string(), description: z.string() })
          .optional(),
        formatterId: z.string().optional(),
        limit: z.number().int().min(1).max(50).default(8),
      },
    },
    async ({ runId, template, formatterId, limit }) => {
      const run = getRun(runId);
      let userData: UserData = run.userData;
      if (template) {
        userData = {
          ...userData,
          formatter: {
            ...userData.formatter,
            id: 'custom',
            selectedSaved: undefined,
            definitions: {
              ...userData.formatter?.definitions,
              custom: template,
            },
          } as UserData['formatter'],
        };
      } else if (formatterId) {
        userData = {
          ...userData,
          formatter: {
            ...userData.formatter,
            id: formatterId,
          } as UserData['formatter'],
        };
      }
      const streams = run.final.slice(0, limit);
      const formatter = createFormatter({
        ...run.context.toFormatterContext(run.final),
        userData,
      });
      const diagnostics = template
        ? {
            name: validateTemplate(template.name),
            description: validateTemplate(template.description),
          }
        : undefined;
      const rendered = [];
      for (const [i, s] of streams.entries()) {
        rendered.push({
          rank: i + 1,
          current: run.formatted.get(s.id),
          preview:
            template || formatterId ? await formatter.format(s) : undefined,
        });
      }
      return ok({ runId: run.runId, diagnostics, rendered });
    }
  );

  server.registerTool(
    'parse_filename',
    {
      description:
        'Parse a release/file name the way the pipeline does: resolution, quality, encode, visual and audio tags, languages, release group, seasons and episodes, title, year.',
      inputSchema: { filename: z.string() },
    },
    async ({ filename }) => ok(FileParser.parse(filename))
  );

  server.registerTool(
    'config_schema',
    {
      description:
        "The config schema as JSON Schema, for a top-level key (e.g. 'sortCriteria', 'formatter', 'excludedStreamExpressions', 'deduplicator', 'resultLimits'), to know what config_update may set. Without key, the list of keys.",
      inputSchema: { key: z.string().optional() },
    },
    async ({ key }) => {
      const shape = (
        UserDataSchema as unknown as { shape: Record<string, z.ZodType> }
      ).shape;
      if (!key) return ok(Object.keys(shape));
      const field = shape[key];
      if (!field) throw new Error(`No key ${key}`);
      return ok(z.toJSONSchema(field, { unrepresentable: 'any', io: 'input' }));
    }
  );

  server.registerTool(
    'hls_inspect',
    {
      description:
        "What the HLS remuxer makes of a usenet stream (a stream URL from a run or the player, or its token): the file, whether it's remuxable, the remux service's jobs and cache. With build=true it builds (or reads the cached) master playlist and shows it with the head of each media playlist: renditions, codecs, which audio is copied vs transcoded to AAC, subtitles, Dolby Vision signalling.",
      inputSchema: {
        url: z.string(),
        build: z.boolean().default(false),
      },
    },
    async ({ url, build }) => ok(await inspectHls(url, { build }))
  );
}
