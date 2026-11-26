/**
 * Sorts the note files on disk that no note refers to. Only files matching
 * the app's own naming are considered. Pure.
 *
 * A recording without a note is one of two things, and they must not be
 * confused:
 *  - a take that was never saved because the app died (while recording, or
 *    after Stop and before Save). It is the user's and is recovered;
 *  - the recording of a note the user deleted, left behind when the app was
 *    killed before the undo window ran out. `purging` names those, and they
 *    are removed. A deleted recording must never come back. Nor must any
 *    recording made before a "Delete all data" (`purgedBefore`) that was
 *    interrupted before its files were gone.
 */
import { recoverablePcmBytes } from '../wavRecovery';

export function orphanedFiles(
  files: { audio: { name: string; size: number }[]; timelines: string[] },
  notes: { id: string; audioUri: string | null }[],
  o: {
    /** Recordings named after this time (ms) may still be in progress and are left alone. */
    createdBefore: number;
    /** File names of recordings whose note was deleted. */
    purging: string[];
    /** When everything was last erased (ms): no recording older than this is to be kept. */
    purgedBefore?: number | null;
  }
): { recover: string[]; remove: string[]; timelines: string[] } {
  const createdAt = (name: string) => Number(name.match(/(\d+)\.wav$/i)?.[1] ?? 0);
  const inUse = new Set(notes.map((n) => n.audioUri?.split('/').pop()).filter(Boolean) as string[]);
  const purging = new Set(o.purging);
  const ids = new Set(notes.map((n) => n.id));

  const recover: string[] = [];
  const remove: string[] = [];
  for (const file of files.audio) {
    if (!/\.wav$/i.test(file.name) || inUse.has(file.name) || createdAt(file.name) >= o.createdBefore) continue;
    const erased = o.purgedBefore != null && createdAt(file.name) < o.purgedBefore;
    if (erased || purging.has(file.name) || recoverablePcmBytes(file.size) === 0) remove.push(file.name);
    else recover.push(file.name);
  }

  return {
    recover,
    remove,
    timelines: files.timelines.filter((name) => {
      const m = name.match(/^([A-Za-z0-9_-]+)(\.peaks)?\.json$/);
      return Boolean(m) && !ids.has(m![1]);
    }),
  };
}
