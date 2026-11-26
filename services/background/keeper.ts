/**
 * Decides whether the app needs holding alive, and says when a note is done.
 *
 * While any note has work left (a queued or running transcription, a
 * summary, title or answer being written) the native processing service is
 * kept running, with a notification showing the note being worked on and
 * how far along it is. Android only lets that service start while the app
 * is on screen, so it starts with the work, not when the user leaves.
 *
 * When a note's work ends and the app is not on screen, a notification says
 * the note is ready (or that its transcript could not be finished).
 *
 * Everything the keeper reads and does comes in as `deps`, so its behaviour
 * is tested without any native module; start.ts wires in the real ones.
 */
import type { ReadyNotice, WorkContent } from '../../modules/whispr-background';
import type { EnhancementState } from '../../types';
import type { QueueSnapshot } from '../ai/jobState';
import type { EnhanceProgress } from '../ai/progressStore';
import type { SummaryState } from '../ai/summarizer';
import { type Translate, busyNotes, noteUrl, sameContent, settledNotes, shownNote, workLine } from './status';

export interface KeeperDeps {
  native: {
    startWork(content: WorkContent): Promise<boolean>;
    updateWork(content: WorkContent): Promise<void>;
    stopWork(): Promise<void>;
    notify(notice: ReadyNotice): Promise<void>;
  };
  queue(): QueueSnapshot;
  /** Notes whose summary, title or answer is being written right now. */
  summaryNotes(): string[];
  enhanceProgress(noteId: string): EnhanceProgress | null;
  summaryState(noteId: string): SummaryState;
  note(noteId: string): Promise<{ title: string; enhancement: EnhancementState } | null>;
  appActive(): boolean;
  t: Translate;
  /** Asks for the notification permission if it was never asked. Only called while the app is on screen. */
  askPermission(): void;
}

export interface Keeper {
  /** Something changed: look again. Calls made while one is running are folded into one more pass. */
  refresh(): Promise<void>;
  /** The app is on screen again: a service that could not start, or was stopped by the system, may be tried again. */
  appBecameActive(): Promise<void>;
  /** The system ended the service by itself (its daily time limit). */
  workStopped(): void;
}

const APP_NAME = 'WhisprNotes';
/** Phases that produce something the user would call a finished note. An answer is not one. */
const NOTE_PHASES = new Set(['summarizing', 'merging', 'titling']);

export function createKeeper(deps: KeeperDeps): Keeper {
  let busy = new Set<string>();
  /** Busy notes whose work will leave a transcript, summary or title behind. */
  const announceable = new Set<string>();
  const titles = new Map<string, string>();
  let serviceOn = false;
  let shown: WorkContent | null = null;
  // A start was refused: wait for the app to be on screen, or for new work.
  let refused = false;
  // The system stopped the service: wait for the app to be on screen.
  let stoppedBySystem = false;
  // The app is back on screen: the service may have gone while it was away
  // without a word (swiped away, or iOS ran out its grace), so start it again.
  // Starting a service that is running only refreshes its notification.
  let reassert = false;

  async function contentFor(noteId: string, snapshot: QueueSnapshot): Promise<WorkContent> {
    let title = titles.get(noteId);
    if (title === undefined) {
      title = (await deps.note(noteId).catch(() => null))?.title ?? '';
      titles.set(noteId, title);
    }
    const line = workLine(
      {
        running: snapshot.current?.noteId === noteId ? snapshot.current.kind : null,
        enhance: deps.enhanceProgress(noteId),
        summary: deps.summaryState(noteId),
      },
      deps.t
    );
    return {
      title: title || APP_NAME,
      text: line.text,
      progress: line.progress,
      url: noteUrl(noteId),
      channelName: deps.t('background.channelProcessing'),
    };
  }

  async function announce(noteId: string): Promise<void> {
    const note = await deps.note(noteId).catch(() => null);
    // Deleted while it was being worked on: nothing to open.
    if (!note) return;
    const title = note.title || deps.t('note.untitled');
    const failed = note.enhancement === 'failed';
    await deps.native.notify({
      id: noteId,
      title: failed ? title : deps.t('background.noteReady'),
      body: failed ? deps.t('note.transcribeFailed') : title,
      url: noteUrl(noteId),
      channelName: deps.t('background.channelReady'),
    });
  }

  async function pass(): Promise<void> {
    if (reassert) {
      reassert = false;
      serviceOn = false;
      shown = null;
    }
    const snapshot = deps.queue();
    const summaryNotes = deps.summaryNotes();
    const now = busyNotes(snapshot.noteIds, summaryNotes);
    const settled = settledNotes(busy, now);
    const grew = [...now].some((noteId) => !busy.has(noteId));
    busy = now;

    for (const noteId of now) {
      if (snapshot.noteIds.includes(noteId) || NOTE_PHASES.has(deps.summaryState(noteId).phase)) announceable.add(noteId);
    }

    // Said while the service is still up, before anything is torn down.
    for (const noteId of settled) {
      titles.delete(noteId);
      const worthSaying = announceable.delete(noteId);
      if (worthSaying && !deps.appActive()) await announce(noteId);
    }

    const noteId = shownNote(snapshot, summaryNotes);
    if (now.size === 0 || noteId === null) {
      refused = false;
      if (serviceOn) {
        serviceOn = false;
        shown = null;
        await deps.native.stopWork();
      }
      return;
    }

    const content = await contentFor(noteId, snapshot);
    if (serviceOn) {
      if (!sameContent(shown, content)) {
        shown = content;
        await deps.native.updateWork(content);
      }
      return;
    }

    if (grew) refused = false;
    if (refused || stoppedBySystem) return;
    if (deps.appActive()) deps.askPermission();
    if (await deps.native.startWork(content)) {
      serviceOn = true;
      shown = content;
    } else {
      refused = true;
    }
  }

  let running: Promise<void> | null = null;
  let again = false;

  function refresh(): Promise<void> {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          again = false;
          await pass();
        } while (again);
      } catch (error) {
        console.warn('Background keeper failed:', error);
      } finally {
        running = null;
      }
    })();
    return running;
  }

  return {
    refresh,
    appBecameActive() {
      refused = false;
      stoppedBySystem = false;
      reassert = true;
      return refresh();
    },
    workStopped() {
      serviceOn = false;
      shown = null;
      stoppedBySystem = true;
    },
  };
}
