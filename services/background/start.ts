/**
 * Starts background work at launch: the keeper that holds the app alive
 * while notes are processed, the record of whether the app is on screen,
 * and the queue itself.
 *
 * The order matters. Where the previous process ended (on screen or in the
 * background) is read first, because recording the current state overwrites
 * it and the queue needs it to tell a crash from a routine background kill.
 * The keeper listens before the queue starts, so it sees recovered jobs.
 */
import { t } from '../../i18n';
import * as background from '../../modules/whispr-background';
import * as enhanceQueue from '../ai/enhanceQueue';
import { getEnhanceProgress, subscribeEnhanceProgress } from '../ai/progressStore';
import { activeSummaryNotes, getSummaryState, subscribeSummaryState } from '../ai/summarizer';
import * as notesRepo from '../db/notesRepo';
import { createKeeper } from './keeper';
import { isAppActive, readLastAppState, startLifecycle } from './lifecycle';
import { ensureNotificationPermission } from './notificationPermission';
import { summaryStamp } from './status';

let started: Promise<void> | null = null;

/** Call once at launch. Resolves once the queue has recovered its jobs and is running. */
export function startBackgroundWork(): Promise<void> {
  started ??= start();
  return started;
}

async function start(): Promise<void> {

  const keeper = createKeeper({
    native: background,
    queue: enhanceQueue.getQueueSnapshot,
    summaryNotes: activeSummaryNotes,
    enhanceProgress: getEnhanceProgress,
    summaryState: getSummaryState,
    note: async (noteId) => {
      const note = await notesRepo.getNote(noteId);
      return note ? { title: note.title, enhancement: note.enhancement } : null;
    },
    appActive: isAppActive,
    t,
    askPermission: () => void ensureNotificationPermission(),
  });

  const refresh = () => void keeper.refresh();
  enhanceQueue.subscribeQueue(refresh);
  subscribeEnhanceProgress(refresh);
  // The summarizer reports every token: only a change that can be seen is passed on.
  const stamps = new Map<string, string>();
  subscribeSummaryState((noteId, state) => {
    const stamp = summaryStamp(state);
    if (stamps.get(noteId) === stamp) return;
    if (state.phase === 'idle') stamps.delete(noteId);
    else stamps.set(noteId, stamp);
    refresh();
  });
  background.addWorkStoppedListener(() => keeper.workStopped());

  const last = await readLastAppState().catch((error) => {
    console.warn('Could not read where the app was last:', error);
    return null;
  });
  startLifecycle((active) => {
    enhanceQueue.setAppActive(active);
    if (active) void keeper.appBecameActive();
  });
  await enhanceQueue.start({ diedInBackground: last === 'background' });
}
