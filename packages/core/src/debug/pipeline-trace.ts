import { AsyncLocalStorage } from 'node:async_hooks';
import type { ParsedStream } from '../db/schemas.js';

/**
 * What became of every stream one stream request saw: where it came from,
 * which stage dropped it and why, or which stream it was merged into. The
 * pipeline records into it through the `trace*` hooks, which do nothing
 * outside `withPipelineTrace`, so normal requests pay one ALS lookup per hook.
 */
export interface StreamFate {
  id: string;
  addon: string;
  /** The name and description the addon sent, before formatting. */
  name?: string;
  description?: string;
  filename?: string;
  folderName?: string;
  type: string;
  size?: number;
  service?: string;
  cached?: boolean;
  indexer?: string;
  /** What the release blocklist knows it by. */
  releaseKey?: string;
  infoHash?: string;
  /** Set when the stream left the pipeline. */
  removedAt?: string;
  reason?: string;
  detail?: string;
  /** The id of the stream that won the deduplication this one lost. */
  mergedInto?: string;
}

export interface PipelineTrace {
  startedAt: number;
  fates: Map<string, StreamFate>;
  /** Reasons noted for a stream before the stage that drops it finishes. */
  pending: Map<string, { reason: string; detail?: string }>;
  stages: { stage: string; in: number; out: number }[];
  /** What each stage was given, appended across its calls. */
  inputs: Map<string, ParsedStream[]>;
}

const storage = new AsyncLocalStorage<PipelineTrace>();

export function newPipelineTrace(): PipelineTrace {
  return {
    startedAt: Date.now(),
    fates: new Map(),
    pending: new Map(),
    stages: [],
    inputs: new Map(),
  };
}

export function withPipelineTrace<T>(
  trace: PipelineTrace,
  fn: () => Promise<T>
): Promise<T> {
  return storage.run(trace, fn);
}

export function activePipelineTrace(): PipelineTrace | undefined {
  return storage.getStore();
}

/** Streams as an addon returned them. */
export function traceFetched(streams: ParsedStream[]): void {
  const trace = storage.getStore();
  if (!trace) return;
  for (const s of streams) {
    if (trace.fates.has(s.id)) continue;
    trace.fates.set(s.id, {
      id: s.id,
      addon: s.addon?.name ?? '?',
      name: s.originalName,
      description: s.originalDescription,
      filename: s.filename,
      folderName: s.folderName,
      type: s.type,
      size: s.size,
      service: s.service?.id,
      cached: s.service?.cached,
      indexer: s.indexer,
      releaseKey: s.releaseKey,
      infoHash: s.torrent?.infoHash,
    });
  }
}

/** Why a stage is about to drop a stream; the stage's diff assigns it. */
export function traceReason(
  stream: { id: string },
  reason: string,
  detail?: string
): void {
  const trace = storage.getStore();
  if (!trace || trace.pending.has(stream.id)) return;
  trace.pending.set(stream.id, { reason, detail });
}

/** The streams a stage kept, of those it was given. Returns `output`. */
export function traceStage<T extends { id: string }>(
  stage: string,
  input: readonly T[],
  output: T[],
  /** The reason for drops no hook explained. */
  fallbackReason?: string
): T[] {
  const trace = storage.getStore();
  if (!trace) return output;
  trace.stages.push({ stage, in: input.length, out: output.length });
  const seen = trace.inputs.get(stage) ?? [];
  seen.push(...(input as unknown as ParsedStream[]));
  trace.inputs.set(stage, seen);
  const kept = new Set(output.map((s) => s.id));
  for (const s of input) {
    if (kept.has(s.id)) continue;
    const fate = trace.fates.get(s.id);
    const pending = trace.pending.get(s.id);
    trace.pending.delete(s.id);
    if (!fate || fate.removedAt) continue;
    fate.removedAt = stage;
    fate.reason = pending?.reason ?? fate.reason ?? fallbackReason;
    fate.detail = pending?.detail ?? fate.detail;
  }
  // Reasons noted for streams the stage kept after all (an included
  // expression rescued them) don't belong to a later stage.
  for (const id of kept) trace.pending.delete(id);
  return output;
}

/** Streams deduplication merged into `winner`. */
export function traceDuplicates(
  winner: ParsedStream,
  removed: ParsedStream[]
): void {
  const trace = storage.getStore();
  if (!trace) return;
  for (const s of removed) {
    const fate = trace.fates.get(s.id);
    // A later dedup overrides an earlier one: dynamic fetching dedups
    // provisional snapshots to evaluate its exit condition.
    if (!fate || (fate.removedAt && fate.removedAt !== 'dedup')) continue;
    fate.removedAt = 'dedup';
    fate.mergedInto = winner.id;
  }
}
