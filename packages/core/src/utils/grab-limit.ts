/**
 * One NZB grab at a time per indexer.
 *
 * Failover resolves several attempts in parallel, and the variants of one
 * release often come from the same indexer. Sent together, their grabs can
 * trip an indexer's burst limit (NZBgeek answers 429), which then puts the
 * indexer's searches into cooldown too. A grab takes well under a second, so
 * queueing them costs little.
 */

const PER_INDEXER = 1;

interface Lane {
  running: number;
  waiting: (() => void)[];
}

const lanes = new Map<string, Lane>();

/** The indexer a grab URL belongs to: an indexer manager serves each under its own path. */
function indexerOf(url: string): string {
  try {
    const { origin, pathname } = new URL(url);
    return origin + pathname.slice(0, pathname.lastIndexOf('/'));
  } catch {
    return url;
  }
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Aborted', 'AbortError');
}

/** Runs `grab` once fewer than {@link PER_INDEXER} grabs of its indexer run. */
export async function limitGrab<T>(
  url: string,
  grab: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  const key = indexerOf(url);
  let lane = lanes.get(key);
  if (!lane) {
    lane = { running: 0, waiting: [] };
    lanes.set(key, lane);
  }
  // A finished grab hands its slot straight to the next one waiting, so no
  // caller arriving in between can take it.
  if (lane.running < PER_INDEXER) lane.running++;
  else {
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(abortReason(signal));
      const go = () => {
        signal?.removeEventListener('abort', cancel);
        resolve();
      };
      const cancel = () => {
        lane.waiting.splice(lane.waiting.indexOf(go), 1);
        reject(abortReason(signal!));
      };
      signal?.addEventListener('abort', cancel, { once: true });
      lane.waiting.push(go);
    });
  }
  try {
    return await grab();
  } finally {
    const next = lane.waiting.shift();
    if (next) next();
    else if (--lane.running === 0) lanes.delete(key);
  }
}
