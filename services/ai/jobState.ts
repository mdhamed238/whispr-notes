/**
 * Background job bookkeeping for the AI queue. Pure; persistence and
 * execution live in enhanceQueue.ts.
 */

export type JobKind = 'enhance' | 'summarize';

export interface Job {
  noteId: string;
  kind: JobKind;
  state: 'pending' | 'running' | 'failed';
  attempts: number;
  createdAt: string;
}

/**
 * Load failures caused by the network (a model still downloading) are
 * temporary; only real load failures (memory, corrupt model) should make
 * the queue give up on an engine for good.
 */
export function isTransientEngineError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /network|download|offline|internet|timed? ?out|connection|socket|unreachable|host/i.test(message);
}

/** A note restored by Undo must not claim work is still running for it. */
export function restoredEnhancement<T extends string>(state: T): T | 'none' {
  return state === 'pending' || state === 'running' ? 'none' : state;
}

/** A job that crashed the app this many times is given up on. */
export const MAX_ATTEMPTS = 3;

/**
 * Run at launch: jobs a killed app left "running" go back to pending.
 *
 * A process that died while the app was in the background was most likely
 * stopped by the system, which is routine and says nothing about the job.
 * Its attempt is handed back, so the retry is neither made in safe mode nor
 * counted towards giving up. A death in the foreground still counts.
 */
export function recoverJobs(jobs: Job[], o: { diedInBackground?: boolean } = {}): Job[] {
  return jobs.map((job) => {
    if (job.state !== 'running') return job;
    if (o.diedInBackground) return { ...job, state: 'pending', attempts: Math.max(0, job.attempts - 1) };
    return { ...job, state: job.attempts >= MAX_ATTEMPTS ? 'failed' : 'pending' };
  });
}

/**
 * Whether a job that just failed should be tried again later instead of
 * being marked failed. iOS refuses GPU work to an app in the background, so
 * a failure there says the app left the screen, not that the job is bad.
 * Android keeps working under its foreground service; a failure there is real.
 */
export function defersFailure(a: { platform: string; appActive: boolean }): boolean {
  return a.platform === 'ios' && !a.appActive;
}

/** What the queue is doing, for whoever keeps the app alive while it works. */
export interface QueueSnapshot {
  current: { noteId: string; kind: JobKind } | null;
  /** Notes with pending or running work, oldest job first. */
  noteIds: string[];
}

export function queueSnapshot(jobs: Job[], current: Job | null): QueueSnapshot {
  const live = jobs.filter((job) => job.state !== 'failed').sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  return {
    current: current ? { noteId: current.noteId, kind: current.kind } : null,
    noteIds: [...new Set(live.map((job) => job.noteId))],
  };
}

/** Enhancements first (summaries read their text), then oldest first. */
export function nextJob(jobs: Job[]): Job | null {
  const pending = jobs.filter((job) => job.state === 'pending');
  if (pending.length === 0) return null;
  const rank = (job: Job) => (job.kind === 'enhance' ? 0 : 1);
  return pending.reduce((best, job) =>
    rank(job) < rank(best) || (rank(job) === rank(best) && job.createdAt < best.createdAt) ? job : best
  );
}
