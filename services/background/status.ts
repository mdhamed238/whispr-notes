/**
 * What the keeper shows and decides, as pure functions: the line of the
 * ongoing notification, which notes still have work, which have just
 * finished. See keeper.ts for what is done with them.
 */
import type { TKey, TParams } from '../../i18n/types';
import type { WorkContent } from '../../modules/whispr-background';
import type { JobKind, QueueSnapshot } from '../ai/jobState';
import type { EnhanceProgress } from '../ai/progressStore';
import type { SummaryPhase, SummaryState } from '../ai/summarizer';

export type Translate = (key: TKey, params?: TParams) => string;

const SUMMARY_PHASE_LABEL: Record<Exclude<SummaryPhase, 'idle'>, TKey> = {
  'loading-model': 'summary.phase.loading',
  summarizing: 'summary.phase.reading',
  merging: 'summary.phase.merging',
  titling: 'summary.phase.titling',
  answering: 'summary.phase.answering',
};

/**
 * What is happening to a note, in the words its own screen uses, and how
 * far along it is (null when that isn't known). Depends on phases, parts
 * and whole percents only, so text streaming into a summary never changes it.
 *
 * `running`: the kind of queue job running for this note, if one is. A job
 * that has only just started has no progress to show yet, and must not read
 * as "waiting".
 */
export function workLine(
  a: { running?: JobKind | null; enhance: EnhanceProgress | null; summary: SummaryState | null },
  t: Translate
): { text: string; progress: number | null } {
  const summary = a.summary;
  if (summary && summary.phase !== 'idle') {
    if (summary.phase === 'loading-model' && summary.downloadProgress > 0 && summary.downloadProgress < 1) {
      return {
        text: t('summary.phase.downloading', { percent: Math.round(summary.downloadProgress * 100) }),
        progress: summary.downloadProgress,
      };
    }
    const label = t(SUMMARY_PHASE_LABEL[summary.phase]);
    return {
      text: summary.step ? t('summary.phase.part', { label, index: summary.step.index, total: summary.step.total }) : label,
      progress: null,
    };
  }

  const enhance = a.enhance;
  if (enhance) {
    const known = enhance.fraction >= 0;
    const percent = known ? Math.round(enhance.fraction * 100) : 0;
    if (enhance.phase === 'model') {
      return { text: t('note.downloadingModel', { percent }), progress: known ? enhance.fraction : null };
    }
    return known
      ? { text: t('note.transcribingPercent', { percent }), progress: enhance.fraction }
      : { text: t('note.transcribingShort'), progress: null };
  }

  if (a.running === 'enhance') return { text: t('note.transcribingShort'), progress: null };
  if (a.running === 'summarize') return { text: t('summary.phase.reading'), progress: null };
  return { text: t('note.transcribeWaiting'), progress: null };
}

/** Notes with work left: queued or running jobs, and summaries, titles or answers being written. */
export function busyNotes(queueNoteIds: readonly string[], summaryNoteIds: readonly string[]): Set<string> {
  return new Set([...queueNoteIds, ...summaryNoteIds]);
}

/** Notes that had work before and have none now. */
export function settledNotes(before: ReadonlySet<string>, after: ReadonlySet<string>): string[] {
  return [...before].filter((noteId) => !after.has(noteId));
}

/** The note the ongoing notification is about: the running job's, else one being summarized, else the next queued. */
export function shownNote(snapshot: QueueSnapshot, summaryNoteIds: readonly string[]): string | null {
  return snapshot.current?.noteId ?? summaryNoteIds[0] ?? snapshot.noteIds[0] ?? null;
}

const percent = (progress: number | null) => (progress === null ? null : Math.round(progress * 100));

/** Whether the notification would look the same: a move of less than a percent is not worth a refresh. */
export function sameContent(a: WorkContent | null, b: WorkContent): boolean {
  return (
    a !== null &&
    a.title === b.title &&
    a.text === b.text &&
    a.url === b.url &&
    a.channelName === b.channelName &&
    percent(a.progress) === percent(b.progress)
  );
}

/** The app's own link to a note (the scheme is declared in app.json). */
export const noteUrl = (noteId: string): string => `whisprnotes://note/${encodeURIComponent(noteId)}`;

/**
 * Everything about a summary's state that can change what is shown. The
 * summarizer reports every token it writes; two states with the same stamp
 * need no second look.
 */
export function summaryStamp(state: SummaryState): string {
  return `${state.phase}|${state.step?.index ?? 0}/${state.step?.total ?? 0}|${Math.round(state.downloadProgress * 100)}`;
}
