import { orphanedFiles } from '../../services/db/orphans';

/** A recording with `seconds` of audio after its header. */
const wav = (name: string, seconds = 5) => ({ name, size: 44 + seconds * 32000 });
const LAUNCH = { createdBefore: 10_000, purging: [] as string[] };

describe('recordings no note refers to', () => {
  const notes = [
    { id: '100', audioUri: 'file:///docs/audio/note-100.wav' },
    { id: 'imp_1_0', audioUri: null },
  ];

  test('an unsaved take is recovered, not deleted', () => {
    expect(orphanedFiles({ audio: [wav('note-100.wav'), wav('note-200.wav')], timelines: [] }, notes, LAUNCH)).toEqual({
      recover: ['note-200.wav'],
      remove: [],
      timelines: [],
    });
  });

  test('a recording the user deleted is removed, never recovered', () => {
    const result = orphanedFiles({ audio: [wav('note-200.wav')], timelines: [] }, notes, { ...LAUNCH, purging: ['note-200.wav'] });
    expect(result).toEqual({ recover: [], remove: ['note-200.wav'], timelines: [] });
  });

  test('a take that started after launch is left alone: it may still be recording', () => {
    const result = orphanedFiles({ audio: [wav('note-1000.wav'), wav('note-50000.wav')], timelines: [] }, [], LAUNCH);
    expect(result).toEqual({ recover: ['note-1000.wav'], remove: [], timelines: [] });
  });

  test('a file with less than a second of audio is removed: there is nothing to recover', () => {
    const files = [{ name: 'note-200.wav', size: 44 + 31_999 }, { name: 'note-300.wav', size: 44 }, { name: 'note-400.wav', size: 0 }];
    expect(orphanedFiles({ audio: files, timelines: [] }, notes, LAUNCH)).toEqual({
      recover: [],
      remove: ['note-200.wav', 'note-300.wav', 'note-400.wav'],
      timelines: [],
    });
  });

  test('a recording a note refers to is never touched, even when marked for purging', () => {
    const result = orphanedFiles({ audio: [wav('note-100.wav')], timelines: [] }, notes, { ...LAUNCH, purging: ['note-100.wav'] });
    expect(result).toEqual({ recover: [], remove: [], timelines: [] });
  });

  test('files that are not ours are ignored', () => {
    const files = [{ name: 'readme.txt', size: 99_999 }, { name: 'song.mp3', size: 99_999 }];
    expect(orphanedFiles({ audio: files, timelines: ['notes.txt'] }, notes, LAUNCH)).toEqual({ recover: [], remove: [], timelines: [] });
  });
});

test('after "Delete all data", every recording older than the erase is removed, never recovered', () => {
  const files = [wav('note-100.wav'), wav('note-4999.wav'), wav('note-6000.wav')];
  expect(orphanedFiles({ audio: files, timelines: [] }, [], { ...LAUNCH, purgedBefore: 5000 })).toEqual({
    recover: ['note-6000.wav'],
    remove: ['note-100.wav', 'note-4999.wav'],
    timelines: [],
  });
});

test('timelines and peaks of missing notes are orphaned', () => {
  const notes = [{ id: '100', audioUri: null }];
  expect(
    orphanedFiles({ audio: [], timelines: ['100.json', '100.peaks.json', '300.json', '300.peaks.json'] }, notes, LAUNCH).timelines
  ).toEqual(['300.json', '300.peaks.json']);
});
