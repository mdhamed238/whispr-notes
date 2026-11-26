/**
 * Persistent background queue for on-device AI work on saved notes:
 * - `enhance`: re-transcribe the recording with the best engine this phone
 *   (and plan) allows, attaching word timings;
 * - `summarize`: write the summary and AI title (runner registered by the
 *   summarizer).
 *
 * Jobs live in SQLite, so a job interrupted by the app being killed resumes
 * on the next launch (see jobState.recoverJobs). The queue runs one job at a
 * time and doesn't start new work while a recording is in progress, so the
 * live transcript keeps the CPU.
 *
 * Results are written with compare-and-swap: if the user edited the
 * transcript while the job ran, their text wins and the result is dropped.
 *
 * What the queue is doing is published (`subscribeQueue`) for the keeper
 * that holds the app alive while it works (services/background/keeper).
 */
import { Platform } from 'react-native';

import { getAppLanguage } from '../../i18n';
import * as notesRepo from '../db/notesRepo';
import { getDb } from '../db/database';
import { isProNow } from '../billing/entitlement';
import { peekSettings, updateSettings } from '../settings';
import { releaseLiveWhisperNow } from '../liveWhisper';
import { saveTimeline } from '../timelineStore';
import { detectTier } from './device';
import { type EngineHealth, HEALTHY, afterLoadFailure, afterLoadSuccess } from './engineHealth';
import { createExecutorchEngine } from './engines/executorchEngine';
import { AbortedError, EngineLoadError, type TranscriptionEngine } from './engines/types';
import { createWhisperRnEngine } from './engines/whisperRnEngine';
import {
  Job,
  JobKind,
  type QueueSnapshot,
  defersFailure,
  isTransientEngineError,
  nextJob,
  queueSnapshot,
  recoverJobs,
} from './jobState';
import { effectiveLanguage, engineLanguage } from './language';
import { MODEL_CATALOG } from './modelCatalog';
import * as modelManager from './modelManager';
import { setEnhanceProgress } from './progressStore';
import { chooseEngine, handlesLongAudio, type EngineId } from './tiers';

/** ExecuTorch engines transcribe the whole file in one call; past this they'd stall for too long. */
const EXECUTORCH_MAX_SECONDS = 1800;

type Runner = (noteId: string, signal: AbortSignal, job: Job) => Promise<void>;
const runners: Partial<Record<JobKind, Runner>> = { enhance: runEnhance };

export function registerJobRunner(kind: JobKind, runner: Runner): void {
  runners[kind] = runner;
}

// Only one heavy model should be in memory at a time. The queue lets go of
// its speech model before a summary job; whoever else holds a large model
// (the summarizer) registers here to let go of it before a speech model loads.
const beforeEngineLoad: (() => Promise<void>)[] = [];

/** `release` is awaited before a speech model is loaded. It should resolve once its own model is out of memory. */
export function onBeforeEngineLoad(release: () => Promise<void>): void {
  beforeEngineLoad.push(release);
}

let started = false;
let busy = false;
let recordingActive = false;
let current: { job: Job; controller: AbortController } | null = null;
let engine: TranscriptionEngine | null = null;
// Whether the app is on screen (see setAppActive), and whether a job that
// failed off screen is waiting for it to come back.
let appActive = true;
let deferred = false;
// Engines that failed to load since the app started: skipped until it
// restarts, whatever the cause. Only a second failure is remembered for good.
const sessionFailed = new Set<string>();
let snapshot: QueueSnapshot = { current: null, noteIds: [] };
const queueListeners = new Set<() => void>();

/** The running job and the notes that still have work queued. */
export function getQueueSnapshot(): QueueSnapshot {
  return snapshot;
}

/** Called whenever a job is queued, started, finished or cancelled. */
export function subscribeQueue(listener: () => void): () => void {
  queueListeners.add(listener);
  return () => {
    queueListeners.delete(listener);
  };
}

async function publish(): Promise<void> {
  try {
    snapshot = queueSnapshot(await loadJobs(), current?.job ?? null);
  } catch (error) {
    console.warn('Could not read the AI queue:', error);
    return;
  }
  queueListeners.forEach((listener) => listener());
}

type JobRow = { note_id: string; kind: string; state: string; attempts: number; created_at: string };
const toJob = (r: JobRow): Job => ({
  noteId: r.note_id,
  kind: r.kind as JobKind,
  state: r.state as Job['state'],
  attempts: r.attempts,
  createdAt: r.created_at,
});

async function loadJobs(): Promise<Job[]> {
  const db = await getDb();
  return (await db.getAllAsync<JobRow>('SELECT * FROM jobs')).map(toJob);
}

async function saveJob(job: Job): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    'INSERT OR REPLACE INTO jobs (note_id, kind, state, attempts, created_at) VALUES (?, ?, ?, ?, ?)',
    job.noteId,
    job.kind,
    job.state,
    job.attempts,
    job.createdAt
  );
}

// A job's `createdAt` is its identity: asking again for the same note and
// kind replaces the row with a new one. Stamps never repeat, even within a
// millisecond.
let lastStamp = 0;
function nextStamp(): string {
  lastStamp = Math.max(Date.now(), lastStamp + 1);
  return new Date(lastStamp).toISOString();
}

/*
 * When a run ends it may only touch the row it was started for. That row is
 * gone once the job was cancelled, and replaced once it was asked for again
 * while the run was in flight; whatever is in the table then belongs to
 * someone else. So a run's last writes name its own stamp, in one statement:
 * reading first and writing after would leave a gap for a new request to
 * land in.
 */

/** Removes the job this run was started for, if it is still there. */
async function removeOwn(job: Job): Promise<void> {
  const db = await getDb();
  await db.runAsync('DELETE FROM jobs WHERE note_id = ? AND kind = ? AND created_at = ?', job.noteId, job.kind, job.createdAt);
}

/** Records how this run's job ended. False when the row is no longer this run's, and nothing was written. */
async function updateOwn(job: Job): Promise<boolean> {
  const db = await getDb();
  const result = await db.runAsync(
    'UPDATE jobs SET state = ?, attempts = ? WHERE note_id = ? AND kind = ? AND created_at = ?',
    job.state,
    job.attempts,
    job.noteId,
    job.kind,
    job.createdAt
  );
  return result.changes > 0;
}

/** The summary (or just the AI title) for a note whose transcript is settled. */
async function queueSummary(noteId: string): Promise<void> {
  if (!runners.summarize) return;
  await saveJob({ noteId, kind: 'summarize', state: 'pending', attempts: 0, createdAt: nextStamp() });
}

async function removeJob(noteId: string, kind?: JobKind): Promise<void> {
  const db = await getDb();
  if (kind) await db.runAsync('DELETE FROM jobs WHERE note_id = ? AND kind = ?', noteId, kind);
  else await db.runAsync('DELETE FROM jobs WHERE note_id = ?', noteId);
}

/**
 * Call once at launch. `diedInBackground`: the previous process ended while
 * the app was off screen, so a job it left running was stopped by the
 * system rather than by a crash (see jobState.recoverJobs).
 */
export async function start(o: { diedInBackground?: boolean } = {}): Promise<void> {
  if (started) return;
  started = true;
  try {
    const jobs = await loadJobs();
    const recovered = recoverJobs(jobs, o);
    for (const [i, job] of recovered.entries()) {
      // Only jobs a killed app left running need touching.
      if (jobs[i].state !== 'running') continue;
      await saveJob(job);
      if (job.kind === 'enhance') {
        await notesRepo
          .updateNote(job.noteId, { enhancement: job.state === 'failed' ? 'failed' : 'pending', enhancementProgress: 0 })
          .catch(() => undefined);
      }
    }
    // Notes that claim work in progress with no job behind it (e.g. a
    // cancel racing the pump) would show "Enhancing…" forever.
    const db = await getDb();
    const orphans = await db.getAllAsync<{ id: string }>(
      `SELECT id FROM notes WHERE enhancement IN ('pending', 'running')
       AND id NOT IN (SELECT note_id FROM jobs WHERE kind = 'enhance')`
    );
    for (const { id } of orphans) {
      await notesRepo.updateNote(id, { enhancement: 'none', enhancementProgress: 0 }).catch(() => undefined);
    }
  } catch (error) {
    console.warn('Failed to recover AI jobs:', error);
  }
  await publish();
  void pump();
}

const engineHealth = (): EngineHealth => ({ strikes: peekSettings().engineStrikes, failed: peekSettings().failedEngines });
const saveEngineHealth = (health: EngineHealth) =>
  updateSettings({ engineStrikes: { ...health.strikes }, failedEngines: [...health.failed] });

/** Every model gets another chance: after the user picks a model size, or asks to transcribe again. */
export async function forgetEngineFailures(): Promise<void> {
  sessionFailed.clear();
  await saveEngineHealth(HEALTHY);
}

/** `freshStart`: asked for by hand ("Transcribe again"), so models that failed before are tried again. */
export async function enqueue(noteId: string, kind: JobKind, o: { freshStart?: boolean } = {}): Promise<void> {
  if (o.freshStart) await forgetEngineFailures();
  await saveJob({ noteId, kind, state: 'pending', attempts: 0, createdAt: nextStamp() });
  if (kind === 'enhance') {
    await notesRepo.updateNote(noteId, { enhancement: 'pending', enhancementProgress: 0 }).catch(() => undefined);
  }
  await publish();
  void pump();
}

/** Cancels queued and running work for a note. */
export async function cancel(noteId: string, kind?: JobKind): Promise<void> {
  if (current && current.job.noteId === noteId && (!kind || current.job.kind === kind)) {
    current.controller.abort();
  }
  await removeJob(noteId, kind);
  if (!kind || kind === 'enhance') {
    await notesRepo.updateNote(noteId, { enhancement: 'none', enhancementProgress: 0 }).catch(() => undefined);
  }
  await publish();
}

export function isJobRunning(noteId: string, kind: JobKind): boolean {
  return current?.job.noteId === noteId && current.job.kind === kind;
}

/** The record screen flips this so heavy passes wait while the mic is live. */
export function setRecordingActive(active: boolean): void {
  recordingActive = active;
  if (!active) void pump();
}

/**
 * The app came to the screen or left it. A job that failed while it was off
 * screen (see jobState.defersFailure) is tried again once it is back.
 */
export function setAppActive(active: boolean): void {
  appActive = active;
  if (active && deferred) {
    deferred = false;
    void pump();
  }
}

async function pump(): Promise<void> {
  if (busy || recordingActive || deferred) return;
  busy = true;
  try {
    for (;;) {
      if (recordingActive || deferred) break;
      const job = nextJob(await loadJobs());
      if (!job) break;

      const running: Job = { ...job, state: 'running', attempts: job.attempts + 1 };
      await saveJob(running);
      const controller = new AbortController();
      current = { job: running, controller };
      await publish();
      // A summary loads its own large model: the speech model leaves first.
      if (job.kind !== 'enhance') await releaseEngine();

      let failure: unknown = null;
      let failed = false;
      try {
        const runner = runners[job.kind];
        if (runner) await runner(job.noteId, controller.signal, running);
      } catch (error) {
        failure = error;
        failed = true;
      }

      try {
        if (!failed || failure instanceof AbortedError || controller.signal.aborted) {
          await removeOwn(running);
        } else if (defersFailure({ platform: Platform.OS, appActive })) {
          // Off screen on iOS: this says the app was in the background, not
          // that the job or the engine is bad. Nothing is counted or
          // blacklisted; the job waits for the app to come back. The flag is
          // set first: if the app returns during the writes below, it is
          // cleared again and the loop carries straight on.
          deferred = true;
          console.warn(`AI job ${job.kind} for ${job.noteId} was interrupted in the background:`, failure);
          const own = await updateOwn({ ...running, state: 'pending', attempts: Math.max(0, running.attempts - 1) });
          if (own && job.kind === 'enhance') {
            await notesRepo.updateNote(job.noteId, { enhancement: 'pending', enhancementProgress: 0 }).catch(() => undefined);
          }
          await releaseEngine();
        } else if (failure instanceof EngineLoadError && !isTransientEngineError(failure)) {
          // A real load failure (memory, corrupt model). The model is skipped
          // for the rest of this session and the job goes straight to the
          // next one down; with none left, that run fails the note visibly.
          // Nothing crashed, so the attempt is handed back: the next run is
          // not the cautious retry kept for a job that took the app down.
          console.warn(failure.message);
          sessionFailed.add(failure.engine);
          await saveEngineHealth(afterLoadFailure(engineHealth(), failure.engine));
          await updateOwn({ ...running, state: 'pending', attempts: Math.max(0, running.attempts - 1) });
          await releaseEngine();
        } else {
          // Includes transient load failures (model still downloading while
          // offline): the note is marked failed and can be re-transcribed,
          // without blacklisting the engine. Not when the job was asked for
          // again meanwhile: that request is still to run.
          console.warn(`AI job ${job.kind} failed for ${job.noteId}:`, failure);
          const own = await updateOwn({ ...running, state: 'failed' });
          if (own && job.kind === 'enhance') {
            await notesRepo.updateNote(job.noteId, { enhancement: 'failed', enhancementProgress: 0 }).catch(() => undefined);
          }
        }
      } finally {
        current = null;
      }
      await publish();
    }
  } finally {
    busy = false;
    // Free the large models' memory once there's nothing left to do.
    if (!current) await releaseEngine();
    await publish();
  }
}

async function releaseEngine(): Promise<void> {
  const e = engine;
  engine = null;
  await e?.release().catch(() => undefined);
}

async function getEngine(id: EngineId): Promise<TranscriptionEngine> {
  if (engine?.id === id) return engine;
  await releaseEngine();
  // The live preview keeps its model for a moment after a recording; free it
  // first so two speech models are never loaded together.
  await releaseLiveWhisperNow();
  for (const release of beforeEngineLoad) {
    // Best effort: a model that can't be let go of must not cost the transcript.
    await release().catch((error) => console.warn('Could not make room for the speech model:', error));
  }
  engine =
    id === 'whisper-large-v3-turbo' || id === 'whisper-base'
      ? await createWhisperRnEngine(id)
      : await createExecutorchEngine(id === 'whisper-small' ? 'small' : 'base');
  // It loads after all: whatever was held against it is forgotten.
  const health = engineHealth();
  const cleared = afterLoadSuccess(health, id);
  if (cleared !== health) await saveEngineHealth(cleared);
  return engine;
}

/**
 * The engine for this recording and the language to give it, or null when
 * nothing on this phone can do it (the transcript it already has is kept).
 */
function pickEngine(durationSeconds: number): { id: EngineId; language: string } | null {
  const settings = peekSettings();
  const appLanguage = getAppLanguage();
  const pro = isProNow();
  const turboReady = modelManager.status('whisper-large-v3-turbo') === 'ready';
  const unusable = new Set([...settings.failedEngines, ...sessionFailed]);
  const failed = [...unusable];
  // Turbo is a large download the user starts themselves: skip it until installed.
  if (!turboReady) failed.push('whisper-large-v3-turbo');

  let id: EngineId | null = chooseEngine({
    tier: detectTier(),
    isPro: pro,
    override: settings.tierOverride,
    failedEngines: failed,
    language: effectiveLanguage(settings.transcriptionLanguage, appLanguage),
  });
  // Long recordings need an engine that reads the file in windows.
  if (!handlesLongAudio(id) && durationSeconds > EXECUTORCH_MAX_SECONDS) {
    const longForm: EngineId[] = pro && turboReady ? ['whisper-large-v3-turbo', 'whisper-base'] : ['whisper-base'];
    id = longForm.find((candidate) => !unusable.has(candidate)) ?? null;
  }
  if (!id || unusable.has(id)) return null;
  return { id, language: engineLanguage(id, settings.transcriptionLanguage, appLanguage) };
}

/** Resolves with the task, or rejects as soon as the signal aborts. */
function raceAbort<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new AbortedError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new AbortedError());
    signal.addEventListener('abort', onAbort, { once: true });
    task.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * Fetches a model WhisprNotes hosts itself (the multilingual Base model) the
 * first time a recording needs it. Cancelling the note's job stops the wait,
 * not the download: the next recording will want the model too.
 */
async function ensureModel(id: EngineId, noteId: string, signal: AbortSignal): Promise<void> {
  if (MODEL_CATALOG[id].delivery !== 'manual' || modelManager.status(id) === 'ready') return;
  setEnhanceProgress(noteId, { phase: 'model', fraction: modelManager.progress(id) });
  const unsubscribe = modelManager.subscribeModels((modelId, _status, fraction) => {
    if (modelId === id) setEnhanceProgress(noteId, { phase: 'model', fraction });
  });
  try {
    await raceAbort(modelManager.ensure(id), signal);
  } finally {
    unsubscribe();
  }
}

async function runEnhance(noteId: string, signal: AbortSignal, job: Job): Promise<void> {
  const note = await notesRepo.getNote(noteId);
  if (!note?.audioUri) return;

  const picked = pickEngine(note.duration);
  if (!picked) {
    // Every model that could transcribe it has failed to load. The note
    // keeps whatever text it has, and says so: failing here marks it failed,
    // which the user can see and retry ("Transcribe again" starts afresh).
    throw new Error('No speech model on this phone could be loaded for this recording');
  }

  // Cancelled before getting here: don't resurrect the banner.
  if (signal.aborted) return;
  await notesRepo.updateNote(noteId, { enhancement: 'running', enhancementProgress: 0 });
  const transcriptAtStart = note.transcription;

  try {
    await ensureModel(picked.id, noteId, signal);
    setEnhanceProgress(noteId, { phase: 'transcribing', fraction: 0 });

    const e = await getEngine(picked.id);
    const result = await e.transcribeFile(note.audioUri, {
      language: picked.language,
      languageHint: getAppLanguage(),
      // A job that already took the app down once is retried conservatively.
      safeMode: job.attempts > 1,
      onProgress: (fraction) => setEnhanceProgress(noteId, { phase: 'transcribing', fraction }),
      signal,
    });

    const stored = await notesRepo.getNote(noteId);
    // Deleted, or cancelled in the moment the engine finished: write nothing.
    if (!stored || signal.aborted) return;
    // The user's edit wins outright; timings would describe replaced words.
    // Their text still gets its summary and title.
    const edited = stored.transcription !== transcriptAtStart;
    if (!result || edited) {
      await notesRepo.updateNote(noteId, { enhancement: 'done', enhancementProgress: 1 });
      if (edited) await queueSummary(noteId);
      return;
    }

    const written = await notesRepo.updateNote(
      noteId,
      { transcription: result.text, language: result.language, enhancement: 'done', enhancementProgress: 1 },
      { expectUpdatedAt: stored.updatedAt }
    );
    if (!written) {
      // An edit landed between the read and the write: keep it.
      await notesRepo.updateNote(noteId, { enhancement: 'done', enhancementProgress: 1 });
      await queueSummary(noteId);
      return;
    }
    // Only once the text it describes is the stored text.
    if (result.segments.length > 0) saveTimeline(noteId, result.segments);

    // Summary or AI title next (the runner decides which, see summarizer).
    await queueSummary(noteId);
  } finally {
    setEnhanceProgress(noteId, null);
  }
}
