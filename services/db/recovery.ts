/**
 * At launch: brings back recordings that were never saved, and clears away
 * what deleted notes left behind (see orphans.ts for how the two are told
 * apart).
 *
 * A recovered take becomes an ordinary note with its audio; the caller
 * queues its transcription. Everything the function touches comes in as
 * `deps`, so the whole procedure is tested without a database or a disk;
 * notesRepo supplies the real ones.
 */
import type { Note } from '../../types';
import { orphanedFiles } from './orphans';

export interface RecoveryDeps {
  listAudio(): { name: string; size: number }[];
  listTimelines(): string[];
  notes(): Promise<{ id: string; audioUri: string | null }[]>;
  /** File names of recordings whose note was deleted. */
  purging(): Promise<string[]>;
  forgetPurging(names: string[]): Promise<void>;
  removeAudio(name: string): void;
  removeTimeline(name: string): void;
  /** Makes the file a valid recording again. Null when it can't be. */
  repair(name: string): { uri: string; durationSeconds: number } | null;
  createNote(note: Note): Promise<void>;
}

/** Returns the ids of the notes created for recovered takes. */
export async function recoverUnsavedRecordings(
  deps: RecoveryDeps,
  launchedAt: number,
  titleFor: (recordedAt: Date) => string
): Promise<string[]> {
  const audio = deps.listAudio();
  const notes = await deps.notes();
  const purging = await deps.purging();
  const plan = orphanedFiles({ audio, timelines: deps.listTimelines() }, notes, { createdBefore: launchedAt, purging });

  for (const name of plan.remove) deps.removeAudio(name);
  for (const name of plan.timelines) deps.removeTimeline(name);

  // A mark has done its work once its recording is gone, or belongs to a
  // note again (the delete was undone). Marks made after `purging` was read
  // are not in this list and stay.
  const onDisk = new Set(audio.map((file) => file.name));
  const inUse = new Set(notes.map((n) => n.audioUri?.split('/').pop()));
  const settled = purging.filter((name) => !onDisk.has(name) || inUse.has(name) || plan.remove.includes(name));
  if (settled.length > 0) await deps.forgetPurging(settled);

  const recovered: string[] = [];
  for (const name of plan.recover) {
    try {
      const repaired = deps.repair(name);
      // Left on disk: the next launch tries again.
      if (!repaired) continue;
      const stamp = Number(name.match(/(\d+)\.wav$/i)?.[1]);
      const recordedAt = new Date(Number.isFinite(stamp) && stamp > 0 ? stamp : launchedAt);
      const note: Note = {
        // Not a number alone: a note saved in that same millisecond would have it.
        id: `rec_${recordedAt.getTime()}`,
        // A placeholder until the AI title is written from the transcript.
        title: titleFor(recordedAt),
        transcription: '',
        audioUri: repaired.uri,
        duration: repaired.durationSeconds,
        tags: [],
        pinned: false,
        createdAt: recordedAt,
        updatedAt: new Date(),
        summary: null,
        language: null,
        source: 'recording',
        enhancement: 'none',
        enhancementProgress: 0,
        titleIsAuto: true,
        contentHash: null,
      };
      await deps.createNote(note);
      recovered.push(note.id);
    } catch (error) {
      console.warn(`Could not recover the recording ${name}:`, error);
    }
  }
  return recovered;
}
