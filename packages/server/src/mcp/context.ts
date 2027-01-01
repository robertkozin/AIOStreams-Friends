import {
  AIOStreams,
  createFormatter,
  decryptString,
  encryptString,
  getConfigAccessKey,
  getSimpleTextHash,
  ownerOf,
  profilesOf,
  newPipelineTrace,
  StreamSorter,
  UserRepository,
  validateConfig,
  withPipelineTrace,
  type ParsedStream,
  type PipelineTrace,
  type StreamContext,
  type StreamFate,
  type UserData,
  type AIOStreamsError,
  type VariantRequestContext,
} from '@aiostreams/core';
import {
  forgetConfig,
  LoadedConfig,
  loadConfig,
} from '../utils/loaded-config.js';

/**
 * The MCP endpoint's settings. Read straight from the environment so the
 * fork doesn't touch upstream's config schema.
 */
export const mcpSettings = {
  /** Bearer token; the endpoint is off without one. */
  token: process.env.MCP_TOKEN?.trim() || undefined,
  /** The config the tools work on unless a call names another. */
  uuid: process.env.MCP_CONFIG_UUID?.trim() || undefined,
  password: process.env.MCP_CONFIG_PASSWORD || undefined,
  /** Leaves out the tools that change anything. */
  readOnly: process.env.MCP_READ_ONLY === 'true',
};

export interface Credentials {
  uuid?: string;
  password?: string;
}

/**
 * The default config: MCP_CONFIG_UUID and MCP_CONFIG_PASSWORD, else the one
 * JELLYFIN_ROOT_CONFIGURATION (`uuid:encryptedPassword`) names.
 */
function defaultCredentials(): { uuid?: string; password?: string } {
  if (mcpSettings.uuid || mcpSettings.password) {
    return { uuid: mcpSettings.uuid, password: mcpSettings.password };
  }
  const root = process.env.JELLYFIN_ROOT_CONFIGURATION?.trim() ?? '';
  const at = root.indexOf(':');
  if (at <= 0) return {};
  const decrypted = decryptString(root.slice(at + 1));
  return {
    uuid: root.slice(0, at),
    password: decrypted.success ? (decrypted.data ?? undefined) : undefined,
  };
}

export function credentials(c: Credentials = {}): {
  uuid: string;
  password: string;
} {
  const fallback = defaultCredentials();
  const uuid = c.uuid ?? fallback.uuid;
  const password = c.password ?? fallback.password;
  if (!uuid || !password) {
    throw new Error(
      'No config: set MCP_CONFIG_UUID and MCP_CONFIG_PASSWORD (or JELLYFIN_ROOT_CONFIGURATION), or pass uuid and password'
    );
  }
  return { uuid, password };
}

/**
 * The config as the configure page loads and saves it: without a parent
 * config merged in, so saving it back doesn't copy the parent's values.
 */
export async function savedConfig(c?: Credentials): Promise<UserData> {
  const { uuid, password } = credentials(c);
  const raw = await UserRepository.getRawUser(uuid, password);
  if (!raw) throw new Error(`No config ${uuid}`);
  return raw;
}

export interface RequestShape {
  /** A profile's name or id: its variants apply, as when it's signed in. */
  profile?: string;
  /** Variant ids to apply instead of a profile's. */
  variants?: string[];
  /** The user agent variant conditions see. */
  userAgent?: string;
}

/**
 * The config as one request gets it, the way the Stremio and Jellyfin routes
 * build it: the parent merged in, the profile's (or given) variants and any
 * matching auto variants applied, health results resolved, values decrypted.
 */
async function requestConfig(
  creds: Credentials | undefined,
  edit: ConfigEdit | undefined,
  shape: RequestShape & { type?: string; id?: string }
): Promise<{
  userData: UserData;
  setupKey: string;
  variants: string[];
  profile: string;
}> {
  const { uuid, password } = credentials(creds);
  const held = await loadConfig(uuid, password);
  const loaded = edit
    ? new LoadedConfig(
        applyEdit(structuredClone(held.saved), edit),
        '',
        getSimpleTextHash(password)
      )
    : held;
  let selected = shape.variants;
  let profileName = 'owner';
  if (!selected) {
    const wanted = shape.profile?.toLowerCase();
    const profile = wanted
      ? profilesOf(held.saved).find(
          (p) => p.id === wanted || p.name?.toLowerCase() === wanted
        )
      : ownerOf(held.saved);
    if (!profile) {
      throw new Error(
        `No profile ${shape.profile}; profiles: ${profilesOf(held.saved)
          .map((p) => p.name ?? (p.id || 'owner'))
          .join(', ')}`
      );
    }
    selected = profile.variants ?? [];
    profileName = profile.name ?? (profile.id || 'owner');
  }
  const encrypted = encryptString(password);
  const context: VariantRequestContext = {
    resource: 'stream',
    type: shape.type,
    id: shape.id,
    userAgent: shape.userAgent ?? 'AIOStreams-MCP',
    query: {},
    headers: {},
  };
  const config = await loaded.forRequest(selected, context, {
    encryptedPassword: encrypted.success ? encrypted.data : undefined,
    ip: undefined,
  });
  return { ...config, profile: profileName };
}

/** The config resolved into addons and manifests, as a request would. */
export async function setupAio(
  c?: Credentials,
  shape: RequestShape = {}
): Promise<AIOStreams> {
  const { userData, setupKey } = await requestConfig(c, undefined, shape);
  return new AIOStreams(userData, { setupKey }).initialise();
}

// ---------------------------------------------------------------------------
// Config edits: dotted paths into the saved config
// ---------------------------------------------------------------------------

export interface ConfigEdit {
  set?: { path: string; value: unknown }[];
  unset?: string[];
}

const UNSAFE = new Set(['__proto__', 'prototype', 'constructor']);

function splitPath(path: string): (string | number)[] {
  const parts = path.split('.').filter(Boolean);
  if (parts.some((p) => UNSAFE.has(p))) throw new Error(`Unsafe path ${path}`);
  return parts.map((p) => (/^\d+$/.test(p) ? Number(p) : p));
}

export function getPath(obj: unknown, path: string): unknown {
  let cur = obj as any;
  for (const part of splitPath(path)) {
    if (cur == null) return undefined;
    cur = cur[part];
  }
  return cur;
}

export function applyEdit(config: UserData, edit: ConfigEdit): UserData {
  const out = structuredClone(config) as any;
  for (const { path, value } of edit.set ?? []) {
    const parts = splitPath(path);
    if (!parts.length) throw new Error('empty path');
    let cur = out;
    for (const [i, part] of parts.slice(0, -1).entries()) {
      if (cur[part] == null) {
        cur[part] = typeof parts[i + 1] === 'number' ? [] : {};
      }
      cur = cur[part];
    }
    cur[parts.at(-1)!] = structuredClone(value);
  }
  for (const path of edit.unset ?? []) {
    const parts = splitPath(path);
    const parent = getPath(out, parts.slice(0, -1).join('.')) as any;
    if (parent == null) continue;
    const last = parts.at(-1)!;
    if (Array.isArray(parent) && typeof last === 'number') {
      parent.splice(last, 1);
    } else {
      delete parent[last];
    }
  }
  return out;
}

/** Validates an edited config and, unless `dryRun`, saves it. */
export async function saveConfig(
  config: UserData,
  c?: Credentials,
  dryRun = false
): Promise<void> {
  const { uuid, password } = credentials(c);
  // Throws with the schema's message when the edit doesn't fit.
  await validateConfig(structuredClone(config), {
    skipErrorsFromAddonsOrProxies: true,
    decryptValues: true,
  });
  if (dryRun) return;
  const key = getConfigAccessKey();
  const toSave = { ...config, uuid } as UserData & { accessKey?: string };
  if (key) toSave.accessKey = key;
  await UserRepository.updateUser(uuid, password, toSave);
  await forgetConfig(uuid);
}

// ---------------------------------------------------------------------------
// Pipeline runs
// ---------------------------------------------------------------------------

export interface PipelineRun {
  runId: string;
  type: string;
  id: string;
  startedAt: number;
  ms: number;
  userData: UserData;
  context: StreamContext;
  trace: PipelineTrace;
  final: ParsedStream[];
  errors: AIOStreamsError[];
  statistics: { title: string; description: string }[];
  /** What Stremio would show for each final stream. */
  formatted: Map<string, { name: string; description: string }>;
  sorter: StreamSorter;
  failedAddons: string[];
  /** Set when the run used an edited copy of the config. */
  edit?: ConfigEdit;
  /** Whose view of the config the run took, and the variants it applied. */
  profile: string;
  variants: string[];
}

const MAX_RUNS = 12;
const runs = new Map<string, PipelineRun>();
let runCount = 0;

export function getRun(runId?: string): PipelineRun {
  const run = runId ? runs.get(runId) : [...runs.values()].at(-1);
  if (!run) {
    throw new Error(
      runId
        ? `No run ${runId} (only the last ${MAX_RUNS} are kept); run streams_explain again`
        : 'No runs yet: call streams_explain first'
    );
  }
  return run;
}

/**
 * Runs the stream pipeline for one title exactly as a Stremio request would,
 * bypassing the pipeline result cache and skipping preloads and precaching,
 * and records what happened to every stream.
 */
export async function runPipeline(opts: {
  type: string;
  id: string;
  edit?: ConfigEdit;
  creds?: Credentials;
  shape?: RequestShape;
}): Promise<PipelineRun> {
  const { userData, setupKey, variants, profile } = await requestConfig(
    opts.creds,
    opts.edit,
    { ...opts.shape, type: opts.type, id: opts.id }
  );
  const trace = newPipelineTrace();
  const startedAt = Date.now();
  const run = await withPipelineTrace(trace, async () => {
    const aio = await new AIOStreams(userData, { setupKey }).initialise();
    const response = await aio.getStreams(opts.id, opts.type, true);
    const context = aio.getStreamContext();
    if (!context) throw new Error('the pipeline made no stream context');
    const final = response.data.streams;
    const formatter = createFormatter(context.toFormatterContext(final));
    const formatted = new Map<string, { name: string; description: string }>();
    for (const s of final) {
      formatted.set(
        s.id,
        s.addon.formatPassthrough
          ? {
              name: s.originalName || s.addon.name,
              description: s.originalDescription ?? '',
            }
          : await formatter.format(s)
      );
    }
    return {
      context,
      final,
      formatted,
      errors: response.errors,
      statistics: response.data.statistics ?? [],
      failedAddons: aio.getFailedAddons().map((a) => a.name),
    };
  });
  const runId = `r${++runCount}`;
  const result: PipelineRun = {
    runId,
    type: opts.type,
    id: opts.id,
    startedAt,
    ms: Date.now() - startedAt,
    userData,
    trace,
    sorter: new StreamSorter(userData),
    edit: opts.edit,
    profile,
    variants,
    ...run,
  };
  runs.set(runId, result);
  if (runs.size > MAX_RUNS) runs.delete(runs.keys().next().value!);
  return result;
}

// ---------------------------------------------------------------------------
// Compact views of streams
// ---------------------------------------------------------------------------

const GB = 1024 ** 3;

export function sizeOf(bytes?: number): string | undefined {
  return bytes ? `${(bytes / GB).toFixed(2)} GB` : undefined;
}

/** The fields that decide filtering and sorting, without the noise. */
export function streamSummary(s: ParsedStream): Record<string, unknown> {
  const p = s.parsedFile;
  return prune({
    id: s.id,
    addon: s.addon?.name,
    type: s.type,
    service: s.service
      ? `${s.service.id}${s.service.cached ? ' (cached)' : ' (uncached)'}`
      : undefined,
    filename: s.filename ?? s.folderName,
    size: sizeOf(s.size),
    bitrate: s.bitrate ? `${(s.bitrate / 1e6).toFixed(1)} Mbps` : undefined,
    resolution: p?.resolution,
    quality: p?.quality,
    encode: p?.encode,
    visualTags: p?.visualTags?.length ? p.visualTags : undefined,
    audioTags: p?.audioTags?.length ? p.audioTags : undefined,
    audioChannels: p?.audioChannels?.length ? p.audioChannels : undefined,
    languages: p?.languages?.length ? p.languages : undefined,
    releaseGroup: p?.releaseGroup,
    seeders: s.torrent?.seeders,
    age: s.age,
    indexer: s.indexer,
    library: s.library || undefined,
    seadex: s.seadex ? true : undefined,
    regexMatched: s.regexMatched?.name,
    regexScore: s.regexScore,
    seMatched: s.streamExpressionMatched?.name,
    seScore: s.streamExpressionScore,
    duplicates: s.duplicates?.length,
    releaseKey: s.releaseKey,
  });
}

export function fateSummary(f: StreamFate): Record<string, unknown> {
  return prune({
    id: f.id,
    addon: f.addon,
    type: f.type,
    service:
      f.service &&
      `${f.service}${f.cached === undefined ? '' : f.cached ? ' (cached)' : ' (uncached)'}`,
    filename: f.filename ?? f.folderName ?? f.name,
    size: sizeOf(f.size),
    removedAt: f.removedAt,
    reason: f.reason,
    detail: f.detail,
    mergedInto: f.mergedInto,
    releaseKey: f.releaseKey,
    infoHash: f.infoHash,
  });
}

export function prune<T extends Record<string, unknown>>(o: T): T {
  return Object.fromEntries(
    Object.entries(o).filter(([, v]) => v !== undefined && v !== null)
  ) as T;
}
