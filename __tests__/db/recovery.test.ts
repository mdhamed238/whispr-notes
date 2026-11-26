import { type RecoveryDeps, recoverUnsavedRecordings } from '../../services/db/recovery';
import type { Note } from '../../types';

const wav = (name: string, seconds = 5) => ({ name, size: 44 + seconds * 32000 });
const titleFor = (recordedAt: Date) => `Recovered ${recordedAt.getTime()}`;
const LAUNCHED_AT = 1_000_000;

function setup(o: {
  audio?: { name: string; size: number }[];
  timelines?: string[];
  notes?: { id: string; audioUri: string | null }[];
  purging?: string[];
  purgedBefore?: number;
  /** Files the disk refuses to delete. */
  stuck?: string[];
}) {
  const state = {
    purging: [...(o.purging ?? [])],
    purgedBefore: (o.purgedBefore ?? null) as number | null,
    removedAudio: [] as string[],
    removedTimelines: [] as string[],
    created: [] as Note[],
    log: [] as string[],
  };
  const deps: RecoveryDeps = {
    listAudio: () => o.audio ?? [],
    listTimelines: () => o.timelines ?? [],
    notes: async () => o.notes ?? [],
    purging: async () => [...state.purging],
    forgetPurging: async (names) => {
      state.purging = state.purging.filter((name) => !names.includes(name));
    },
    purgedBefore: async () => state.purgedBefore,
    forgetPurgedBefore: async () => {
      state.purgedBefore = null;
    },
    removeAudio: (name) => {
      if (o.stuck?.includes(name)) return false;
      state.removedAudio.push(name);
      return true;
    },
    queue: async (noteId) => void state.log.push(`queue ${noteId}`),
    removeTimeline: (name) => void state.removedTimelines.push(name),
    repair: (name) => ({ uri: `file:///docs/audio/${name}`, durationSeconds: 5 }),
    createNote: async (note) => {
      state.created.push(note);
      state.log.push(`create ${note.id}`);
    },
  };
  return { state, deps };
}

beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => jest.restoreAllMocks());

test('an unsaved take becomes a note with its audio, its length and the time it was recorded', async () => {
  const { state, deps } = setup({ audio: [wav('note-500000.wav')] });
  const ids = await recoverUnsavedRecordings(deps, LAUNCHED_AT, titleFor);
  expect(state.created).toHaveLength(1);
  expect(state.created[0]).toMatchObject({
    title: 'Recovered 500000',
    transcription: '',
    audioUri: 'file:///docs/audio/note-500000.wav',
    duration: 5,
    source: 'recording',
    enhancement: 'none',
    titleIsAuto: true,
    summary: null,
    pinned: false,
    tags: [],
  });
  expect(state.created[0].createdAt.getTime()).toBe(500000);
  expect(ids).toEqual([state.created[0].id]);
  expect(state.removedAudio).toEqual([]);
});

test('a recording the user deleted is removed for good, and its mark with it', async () => {
  const { state, deps } = setup({ audio: [wav('note-500000.wav')], purging: ['note-500000.wav'] });
  expect(await recoverUnsavedRecordings(deps, LAUNCHED_AT, titleFor)).toEqual([]);
  expect(state.created).toEqual([]);
  expect(state.removedAudio).toEqual(['note-500000.wav']);
  expect(state.purging).toEqual([]);
});

test('a deleted recording that cannot be removed keeps its mark: it is removed next time, not recovered', async () => {
  const { state, deps } = setup({ audio: [wav('note-500000.wav')], purging: ['note-500000.wav'], stuck: ['note-500000.wav'] });
  expect(await recoverUnsavedRecordings(deps, LAUNCHED_AT, titleFor)).toEqual([]);
  expect(state.created).toEqual([]);
  expect(state.purging).toEqual(['note-500000.wav']);
});

describe('"Delete all data" that was interrupted', () => {
  test('is finished at the next launch: nothing that was erased comes back', async () => {
    const { state, deps } = setup({ audio: [wav('note-100.wav'), wav('note-200.wav')], purgedBefore: 5000 });
    expect(await recoverUnsavedRecordings(deps, LAUNCHED_AT, titleFor)).toEqual([]);
    expect(state.created).toEqual([]);
    expect(state.removedAudio).toEqual(['note-100.wav', 'note-200.wav']);
    expect(state.purgedBefore).toBeNull();
  });

  test('the erase is remembered for as long as one of those files is still on disk', async () => {
    const { state, deps } = setup({ audio: [wav('note-100.wav'), wav('note-200.wav')], purgedBefore: 5000, stuck: ['note-200.wav'] });
    await recoverUnsavedRecordings(deps, LAUNCHED_AT, titleFor);
    expect(state.created).toEqual([]);
    expect(state.purgedBefore).toBe(5000);
  });

  test('a take recorded after the erase is recovered as usual', async () => {
    const { state, deps } = setup({ audio: [wav('note-100.wav'), wav('note-600000.wav')], purgedBefore: 5000 });
    const ids = await recoverUnsavedRecordings(deps, LAUNCHED_AT, titleFor);
    expect(ids).toHaveLength(1);
    expect(state.created[0].audioUri).toBe('file:///docs/audio/note-600000.wav');
    expect(state.removedAudio).toEqual(['note-100.wav']);
  });
});

test('each recovered take is queued for transcription as soon as its note exists', async () => {
  const { state, deps } = setup({ audio: [wav('note-500000.wav'), wav('note-600000.wav')] });
  await recoverUnsavedRecordings(deps, LAUNCHED_AT, titleFor);
  expect(state.log).toEqual(['create rec_500000', 'queue rec_500000', 'create rec_600000', 'queue rec_600000']);
});

test('a take whose transcription cannot be queued is still recovered', async () => {
  const { state, deps } = setup({ audio: [wav('note-500000.wav')] });
  deps.queue = async () => {
    throw new Error('queue down');
  };
  expect(await recoverUnsavedRecordings(deps, LAUNCHED_AT, titleFor)).toEqual(['rec_500000']);
  expect(state.created).toHaveLength(1);
});

test('a mark for a recording that is already gone is forgotten', async () => {
  const { state, deps } = setup({ audio: [], purging: ['note-1.wav'] });
  await recoverUnsavedRecordings(deps, LAUNCHED_AT, titleFor);
  expect(state.purging).toEqual([]);
});

test('a mark for a recording a note refers to again (delete undone) is forgotten and the recording kept', async () => {
  const { state, deps } = setup({
    audio: [wav('note-1.wav')],
    notes: [{ id: '1', audioUri: 'file:///docs/audio/note-1.wav' }],
    purging: ['note-1.wav'],
  });
  await recoverUnsavedRecordings(deps, LAUNCHED_AT, titleFor);
  expect(state.removedAudio).toEqual([]);
  expect(state.created).toEqual([]);
  expect(state.purging).toEqual([]);
});

test('a take that cannot be repaired is left on disk for the next launch', async () => {
  const { state, deps } = setup({ audio: [wav('note-500000.wav')] });
  deps.repair = () => null;
  expect(await recoverUnsavedRecordings(deps, LAUNCHED_AT, titleFor)).toEqual([]);
  expect(state.created).toEqual([]);
  expect(state.removedAudio).toEqual([]);
});

test('one take that cannot be saved does not cost the next', async () => {
  const { state, deps } = setup({ audio: [wav('note-500000.wav'), wav('note-600000.wav')] });
  const save = deps.createNote;
  let first = true;
  deps.createNote = async (note) => {
    if (first) {
      first = false;
      throw new Error('disk full');
    }
    await save(note);
  };
  const ids = await recoverUnsavedRecordings(deps, LAUNCHED_AT, titleFor);
  expect(ids).toHaveLength(1);
  expect(state.created[0].audioUri).toBe('file:///docs/audio/note-600000.wav');
});

test('two takes recovered at once get different notes', async () => {
  const { state, deps } = setup({ audio: [wav('note-500000.wav'), wav('note-600000.wav')] });
  const ids = await recoverUnsavedRecordings(deps, LAUNCHED_AT, titleFor);
  expect(new Set(ids).size).toBe(2);
  expect(state.created.map((note) => note.createdAt.getTime())).toEqual([500000, 600000]);
});

test('a take still being recorded (started after launch) is not touched', async () => {
  const { state, deps } = setup({ audio: [wav('note-2000000.wav')] });
  expect(await recoverUnsavedRecordings(deps, LAUNCHED_AT, titleFor)).toEqual([]);
  expect(state.created).toEqual([]);
  expect(state.removedAudio).toEqual([]);
});

test('timelines of notes that no longer exist are removed, as before', async () => {
  const { state, deps } = setup({ timelines: ['7.json', '7.peaks.json', '9.json'], notes: [{ id: '9', audioUri: null }] });
  await recoverUnsavedRecordings(deps, LAUNCHED_AT, titleFor);
  expect(state.removedTimelines).toEqual(['7.json', '7.peaks.json']);
});
