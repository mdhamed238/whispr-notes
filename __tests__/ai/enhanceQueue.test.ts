/**
 * The real queue, driven over an in-memory job table. Everything native it
 * reaches (database, speech engines, settings storage) is replaced; the
 * pump, the job bookkeeping and the write rules are the code under test.
 */
import type { Note } from '../../types';

type Row = { note_id: string; kind: string; state: string; attempts: number; created_at: string };
type Result = { text: string; segments: never[]; language: string } | null;
interface FakeEngine {
  id: string;
  transcribeFile: jest.Mock;
  release: jest.Mock;
}
type Transcribe = (uri: string, o: { signal: AbortSignal }) => Promise<Result>;

let mockPlatform: 'ios' | 'android' = 'android';
let mockJobs: Row[] = [];
let mockNotes = new Map<string, Partial<Note> & { id: string }>();
let mockSettings: { failedEngines: string[]; engineStrikes: Record<string, number>; tierOverride: null; transcriptionLanguage: string };
let mockPro = false;
let mockEngines: FakeEngine[] = [];
let mockTranscribe: Transcribe;
/** Throw from here to make an engine fail to load. */
let mockLoad: (id: string) => void = () => {};
let mockOnUpdateNote: (id: string, patch: Partial<Note>) => void = () => {};
let mockOnGetNote: (id: string) => void = () => {};
/** Called before each write to the job table, as another writer getting in first would be. */
let mockBeforeJobWrite: (sql: string, args: (string | number)[]) => void = () => {};
const mockSummarize = jest.fn(async (_noteId: string) => {});
/** Everything that happened, in order, for tests about ordering. */
let mockLog: string[] = [];
let mockTick = 0;

// Only the platform is read from React Native here; the rest is what Expo's test setup looks for.
jest.mock('react-native', () => ({
  Platform: {
    get OS() {
      return mockPlatform;
    },
  },
  NativeModules: {},
  TurboModuleRegistry: { get: () => null },
}));
jest.mock('../../i18n', () => ({ getAppLanguage: () => 'en' }));
jest.mock('../../services/billing/entitlement', () => ({ isProNow: () => mockPro }));
jest.mock('../../services/settings', () => ({
  peekSettings: () => mockSettings,
  updateSettings: async (patch: object) => Object.assign(mockSettings, patch),
}));
jest.mock('../../services/liveWhisper', () => ({ releaseLiveWhisperNow: async () => {} }));
jest.mock('../../services/timelineStore', () => ({ saveTimeline: () => {} }));
jest.mock('../../services/ai/device', () => ({ detectTier: () => 'standard' }));
jest.mock('../../services/ai/modelManager', () => ({
  status: () => 'ready',
  progress: () => 1,
  ensure: async () => {},
  subscribeModels: () => () => {},
}));
const mockCreateEngine = async (id: string): Promise<FakeEngine> => {
  mockLog.push(`load ${id}`);
  mockLoad(id);
  const engine: FakeEngine = {
    id,
    transcribeFile: jest.fn((uri: string, o: { signal: AbortSignal }) => {
      mockLog.push(`transcribe ${id}`);
      return mockTranscribe(uri, o);
    }),
    release: jest.fn(async () => {
      mockLog.push(`release ${id}`);
    }),
  };
  mockEngines.push(engine);
  return engine;
};
jest.mock('../../services/ai/engines/executorchEngine', () => ({
  createExecutorchEngine: (kind: 'small' | 'base') => mockCreateEngine(kind === 'small' ? 'whisper-small' : 'whisper-base-en'),
}));
jest.mock('../../services/ai/engines/whisperRnEngine', () => ({
  createWhisperRnEngine: (id: string) => mockCreateEngine(id),
}));
jest.mock('../../services/db/notesRepo', () => ({
  getNote: async (id: string) => {
    mockOnGetNote(id);
    const note = mockNotes.get(id);
    return note ? { ...note } : null;
  },
  updateNote: async (id: string, patch: Partial<Note>, o: { expectUpdatedAt?: Date } = {}) => {
    const note = mockNotes.get(id);
    if (!note) return false;
    if (o.expectUpdatedAt && note.updatedAt?.getTime() !== o.expectUpdatedAt.getTime()) return false;
    Object.assign(note, patch, { updatedAt: new Date(++mockTick) });
    mockOnUpdateNote(id, patch);
    return true;
  },
}));
jest.mock('../../services/db/database', () => ({
  getDb: async () => ({
    getAllAsync: async (sql: string) => {
      if (sql.startsWith('SELECT * FROM jobs')) return mockJobs.map((row) => ({ ...row }));
      // Notes that claim work in progress with no enhance job behind it.
      return [...mockNotes.values()]
        .filter((n) => n.enhancement === 'pending' || n.enhancement === 'running')
        .filter((n) => !mockJobs.some((row) => row.note_id === n.id && row.kind === 'enhance'))
        .map((n) => ({ id: n.id }));
    },
    runAsync: async (sql: string, ...args: (string | number)[]) => {
      mockBeforeJobWrite(sql, args);
      const before = mockJobs.length;
      if (sql.startsWith('INSERT OR REPLACE INTO jobs')) {
        const [note_id, kind, state, attempts, created_at] = args as [string, string, string, number, string];
        mockJobs = mockJobs.filter((row) => !(row.note_id === note_id && row.kind === kind));
        mockJobs.push({ note_id, kind, state, attempts, created_at });
        return { changes: 1 };
      }
      if (sql.startsWith('UPDATE jobs SET state = ?, attempts = ? WHERE note_id = ? AND kind = ? AND created_at = ?')) {
        const [state, attempts, note_id, kind, created_at] = args as [string, number, string, string, string];
        const own = mockJobs.find((row) => row.note_id === note_id && row.kind === kind && row.created_at === created_at);
        if (own) Object.assign(own, { state, attempts });
        return { changes: own ? 1 : 0 };
      }
      if (sql.startsWith('DELETE FROM jobs WHERE note_id = ? AND kind = ? AND created_at = ?')) {
        mockJobs = mockJobs.filter((row) => !(row.note_id === args[0] && row.kind === args[1] && row.created_at === args[2]));
      } else if (sql.startsWith('DELETE FROM jobs WHERE note_id = ? AND kind = ?')) {
        mockJobs = mockJobs.filter((row) => !(row.note_id === args[0] && row.kind === args[1]));
      } else if (sql.startsWith('DELETE FROM jobs WHERE note_id = ?')) {
        mockJobs = mockJobs.filter((row) => row.note_id !== args[0]);
      } else {
        throw new Error(`Unexpected SQL: ${sql}`);
      }
      return { changes: before - mockJobs.length };
    },
  }),
}));

type Queue = typeof import('../../services/ai/enhanceQueue');
type Errors = typeof import('../../services/ai/engines/types');

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const RESULT: Result = { text: 'Final text', segments: [], language: 'en' };

/** Lets everything that can run, run. */
const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

/** A new app session: fresh module state over whatever the job table and the settings hold. */
function loadQueue(o: { platform?: 'ios' | 'android' } = {}): { queue: Queue; errors: Errors } {
  mockPlatform = o.platform ?? 'android';
  let queue!: Queue;
  let errors!: Errors;
  jest.isolateModules(() => {
    queue = require('../../services/ai/enhanceQueue');
    errors = require('../../services/ai/engines/types');
  });
  queue.registerJobRunner('summarize', async (noteId) => {
    mockLog.push(`summarize ${noteId}`);
    await mockSummarize(noteId);
  });
  return { queue, errors };
}

/** A transcription that stays in flight until the test ends it. It cannot be interrupted, like an ExecuTorch pass. */
function blocked(errors: Errors) {
  const gate = deferred<Result>();
  mockTranscribe = async (_uri, o) => {
    mockTranscribe = async () => RESULT;
    const result = await gate.promise;
    if (o.signal.aborted) throw new errors.AbortedError();
    return result;
  };
  return gate;
}

const note = (id = '1') => mockNotes.get(id)!;
const row = (kind: string, id = '1') => mockJobs.find((r) => r.note_id === id && r.kind === kind);
const transcriptions = () => mockLog.filter((entry) => entry.startsWith('transcribe')).length;

beforeEach(() => {
  mockJobs = [];
  mockNotes = new Map([
    ['1', { id: '1', title: 'Standup', transcription: 'live preview', audioUri: 'file:///audio/note-1.wav', duration: 60, enhancement: 'none', updatedAt: new Date(0) }],
    ['2', { id: '2', title: 'Lecture', transcription: 'second', audioUri: 'file:///audio/note-2.wav', duration: 60, enhancement: 'none', updatedAt: new Date(0) }],
  ]);
  mockSettings = { failedEngines: [], engineStrikes: {}, tierOverride: null, transcriptionLanguage: 'auto' };
  mockPro = false;
  mockEngines = [];
  mockTranscribe = async () => RESULT;
  mockLoad = () => {};
  mockOnUpdateNote = () => {};
  mockOnGetNote = () => {};
  mockBeforeJobWrite = () => {};
  mockSummarize.mockReset().mockResolvedValue(undefined);
  mockLog = [];
  mockTick = 0;
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

test('a queued job is transcribed, summarized and leaves nothing behind', async () => {
  const { queue } = loadQueue();
  await queue.enqueue('1', 'enhance');
  await flush();
  expect(mockLog).toEqual(['load whisper-base-en', 'transcribe whisper-base-en', 'release whisper-base-en', 'summarize 1']);
  expect(note()).toMatchObject({ transcription: 'Final text', enhancement: 'done' });
  expect(mockJobs).toEqual([]);
});

describe('a run only touches its own job', () => {
  test('cancel, then transcribe again: the new request survives the old run and is carried out', async () => {
    const { queue, errors } = loadQueue();
    const first = blocked(errors);
    await queue.enqueue('1', 'enhance');
    await flush();
    await queue.cancel('1', 'enhance');
    await queue.enqueue('1', 'enhance');
    first.resolve(RESULT);
    await flush();
    expect(transcriptions()).toBe(2);
    expect(note()).toMatchObject({ transcription: 'Final text', enhancement: 'done' });
    expect(mockJobs).toEqual([]);
  });

  test('transcribe again during a run: exactly one more run follows it', async () => {
    const { queue, errors } = loadQueue();
    const first = blocked(errors);
    await queue.enqueue('1', 'enhance');
    await flush();
    await queue.enqueue('1', 'enhance');
    await queue.enqueue('1', 'enhance');
    first.resolve(RESULT);
    await flush();
    expect(transcriptions()).toBe(2);
    expect(note().enhancement).toBe('done');
    expect(mockJobs).toEqual([]);
  });

  test('a run that fails after it was replaced does not fail the newer request', async () => {
    const { queue, errors } = loadQueue();
    const first = blocked(errors);
    await queue.enqueue('1', 'enhance');
    await flush();
    await queue.enqueue('1', 'enhance');
    first.reject(new Error('boom'));
    await flush();
    expect(transcriptions()).toBe(2);
    expect(note().enhancement).toBe('done');
    expect(mockJobs).toEqual([]);
  });

  test('a cancelled transcription that is not asked for again leaves the note with no claim of work', async () => {
    const { queue, errors } = loadQueue();
    const first = blocked(errors);
    await queue.enqueue('1', 'enhance');
    await flush();
    await queue.cancel('1', 'enhance');
    first.resolve(RESULT);
    await flush();
    expect(transcriptions()).toBe(1);
    expect(note()).toMatchObject({ transcription: 'live preview', enhancement: 'none' });
    expect(mockJobs).toEqual([]);
  });
});

describe('a request that lands in the very instant the old run is being cleared away', () => {
  /** Another writer replacing the job, as `enqueue` does, just before the write `when` describes. */
  const askAgainJustBefore = (when: (sql: string, args: (string | number)[]) => boolean) => {
    let done = false;
    mockBeforeJobWrite = (sql, args) => {
      if (done || !when(sql, args)) return;
      done = true;
      mockJobs = mockJobs.filter((row) => !(row.note_id === '1' && row.kind === 'enhance'));
      mockJobs.push({ note_id: '1', kind: 'enhance', state: 'pending', attempts: 0, created_at: '2999-01-01T00:00:00.000Z' });
    };
  };

  test('is not removed with it', async () => {
    const { queue } = loadQueue();
    askAgainJustBefore((sql, args) => sql.startsWith('DELETE FROM jobs WHERE note_id = ? AND kind = ?') && args[1] === 'enhance');
    await queue.enqueue('1', 'enhance');
    await flush();
    expect(transcriptions()).toBe(2);
    expect(mockJobs).toEqual([]);
  });

  test('is not marked failed with it', async () => {
    const { queue } = loadQueue();
    mockTranscribe = async () => {
      mockTranscribe = async () => RESULT;
      throw new Error('boom');
    };
    askAgainJustBefore((_sql, args) => args.includes('failed'));
    await queue.enqueue('1', 'enhance');
    await flush();
    expect(transcriptions()).toBe(2);
    expect(note().enhancement).toBe('done');
    expect(mockJobs).toEqual([]);
  });
});

test('a transcription cancelled just as it finishes writes nothing and queues no summary', async () => {
  const { queue } = loadQueue();
  let finished = false;
  mockTranscribe = async () => {
    finished = true;
    return RESULT;
  };
  // The engine has returned; the user cancels while the result is being stored.
  mockOnGetNote = () => {
    if (finished) {
      finished = false;
      void queue.cancel('1', 'enhance');
    }
  };
  await queue.enqueue('1', 'enhance');
  await flush();
  expect(note()).toMatchObject({ transcription: 'live preview', enhancement: 'none' });
  expect(mockSummarize).not.toHaveBeenCalled();
  expect(mockJobs).toEqual([]);
});

describe('at launch', () => {
  const leftRunning = () => {
    mockJobs = [{ note_id: '1', kind: 'enhance', state: 'running', attempts: 1, created_at: '2026-01-01T00:00:00.000Z' }];
    note().enhancement = 'running';
  };

  test('a job a crashed app left running is run again, cautiously', async () => {
    leftRunning();
    const { queue } = loadQueue();
    await queue.start();
    await flush();
    expect(note()).toMatchObject({ transcription: 'Final text', enhancement: 'done' });
    expect(mockEngines[0].transcribeFile.mock.calls[0][1]).toMatchObject({ safeMode: true });
    expect(mockJobs).toEqual([]);
  });

  test('a job the system stopped in the background is run again as a normal attempt', async () => {
    leftRunning();
    const { queue } = loadQueue();
    await queue.start({ diedInBackground: true });
    await flush();
    expect(note().enhancement).toBe('done');
    expect(mockEngines[0].transcribeFile.mock.calls[0][1]).toMatchObject({ safeMode: false });
  });

  test('a job that took the app down three times is given up on, visibly', async () => {
    leftRunning();
    mockJobs[0].attempts = 3;
    const { queue } = loadQueue();
    await queue.start();
    await flush();
    expect(transcriptions()).toBe(0);
    expect(note().enhancement).toBe('failed');
  });

  test('a note that claims work no job stands behind is put right', async () => {
    note().enhancement = 'pending';
    const { queue } = loadQueue();
    await queue.start();
    await flush();
    expect(note().enhancement).toBe('none');
  });
});

test('an edit made while transcribing keeps the edit and still gets its summary and title', async () => {
  const { queue, errors } = loadQueue();
  const first = blocked(errors);
  await queue.enqueue('1', 'enhance');
  await flush();
  Object.assign(note(), { transcription: 'My own words', updatedAt: new Date(++mockTick) });
  first.resolve(RESULT);
  await flush();
  expect(note()).toMatchObject({ transcription: 'My own words', enhancement: 'done' });
  expect(mockSummarize).toHaveBeenCalledWith('1');
  expect(mockJobs).toEqual([]);
});

describe('one heavy model at a time', () => {
  test('the speech model has left before the summary job starts', async () => {
    const { queue } = loadQueue();
    await queue.enqueue('1', 'enhance');
    await flush();
    expect(mockLog.indexOf('release whisper-base-en')).toBeLessThan(mockLog.indexOf('summarize 1'));
    expect(mockEngines[0].release).toHaveBeenCalledTimes(1);
  });

  test('two notes in a row are transcribed by the same loaded model, which leaves before their summaries', async () => {
    const { queue } = loadQueue();
    await queue.enqueue('1', 'enhance');
    await queue.enqueue('2', 'enhance');
    await flush();
    expect(mockLog).toEqual([
      'load whisper-base-en',
      'transcribe whisper-base-en',
      'transcribe whisper-base-en',
      'release whisper-base-en',
      'summarize 1',
      'summarize 2',
    ]);
  });

  test('other models are asked to make room, and have, before a speech model loads', async () => {
    const { queue } = loadQueue();
    queue.onBeforeEngineLoad(async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      mockLog.push('room made');
    });
    await queue.enqueue('1', 'enhance');
    await flush();
    expect(mockLog.slice(0, 2)).toEqual(['room made', 'load whisper-base-en']);
  });

  test('a model that cannot make room does not stop the transcription', async () => {
    const { queue } = loadQueue();
    queue.onBeforeEngineLoad(async () => {
      throw new Error('stuck');
    });
    await queue.enqueue('1', 'enhance');
    await flush();
    expect(note().enhancement).toBe('done');
  });
});

describe('a model that fails to load', () => {
  const outOfMemory = (errors: Errors, engine: string) => (id: string) => {
    if (id === engine) throw new errors.EngineLoadError(id as never, new Error('out of memory'));
  };

  test('once: the note is transcribed by the next model down, as a normal attempt', async () => {
    const { queue, errors } = loadQueue();
    mockLoad = outOfMemory(errors, 'whisper-base-en');
    await queue.enqueue('1', 'enhance');
    await flush();
    expect(mockLog.filter((entry) => !entry.startsWith('release'))).toEqual([
      'load whisper-base-en',
      'load whisper-base',
      'transcribe whisper-base',
      'summarize 1',
    ]);
    expect(note()).toMatchObject({ transcription: 'Final text', enhancement: 'done' });
    // Not the cautious decoding kept for a job that crashed the app: word timings are kept.
    expect(mockEngines[0].transcribeFile.mock.calls[0][1]).toMatchObject({ safeMode: false });
    expect(mockSettings).toMatchObject({ failedEngines: [], engineStrikes: { 'whisper-base-en': 1 } });
  });

  test('once: it is not tried again in that session, but is in the next, where a load that works clears it', async () => {
    const first = loadQueue();
    mockLoad = outOfMemory(first.errors, 'whisper-base-en');
    await first.queue.enqueue('1', 'enhance');
    await flush();
    mockLoad = () => {};
    mockLog = [];
    await first.queue.enqueue('2', 'enhance');
    await flush();
    expect(mockLog).not.toContain('load whisper-base-en');

    const next = loadQueue();
    mockLog = [];
    await next.queue.enqueue('1', 'enhance');
    await flush();
    expect(mockLog).toContain('transcribe whisper-base-en');
    expect(mockSettings).toMatchObject({ failedEngines: [], engineStrikes: {} });
  });

  test('again in a later session: it is skipped from then on', async () => {
    for (const noteId of ['1', '2']) {
      const session = loadQueue();
      mockLoad = outOfMemory(session.errors, 'whisper-base-en');
      await session.queue.enqueue(noteId, 'enhance');
      await flush();
    }
    expect(mockSettings).toMatchObject({ failedEngines: ['whisper-base-en'], engineStrikes: { 'whisper-base-en': 2 } });

    const later = loadQueue();
    mockLoad = () => {};
    mockLog = [];
    await later.queue.enqueue('1', 'enhance');
    await flush();
    expect(mockLog).not.toContain('load whisper-base-en');
    expect(mockLog).toContain('transcribe whisper-base');
  });

  test('when no model is left, the note says the transcript failed instead of silently having none', async () => {
    const { queue } = loadQueue();
    mockSettings.failedEngines = ['whisper-base-en', 'whisper-base'];
    await queue.enqueue('1', 'enhance');
    await flush();
    expect(note().enhancement).toBe('failed');
    expect(note().transcription).toBe('live preview');
    expect(transcriptions()).toBe(0);
  });

  test('every model failing in one go ends as a visible failure, not a loop', async () => {
    const { queue, errors } = loadQueue();
    mockLoad = (id) => {
      throw new errors.EngineLoadError(id as never, new Error('out of memory'));
    };
    await queue.enqueue('1', 'enhance');
    await flush();
    expect(mockLog).toEqual(['load whisper-base-en', 'load whisper-base']);
    expect(note().enhancement).toBe('failed');
    expect(row('enhance')).toMatchObject({ state: 'failed' });
  });

  test('"Transcribe again" gives every model another chance', async () => {
    const { queue } = loadQueue();
    mockSettings.failedEngines = ['whisper-base-en', 'whisper-base'];
    mockSettings.engineStrikes = { 'whisper-base-en': 2, 'whisper-base': 2 };
    await queue.enqueue('1', 'enhance', { freshStart: true });
    await flush();
    expect(mockLog).toContain('transcribe whisper-base-en');
    expect(note().enhancement).toBe('done');
    expect(mockSettings).toMatchObject({ failedEngines: [], engineStrikes: {} });
  });

  test('a model still downloading is not a broken model: nothing is recorded against it', async () => {
    const { queue, errors } = loadQueue();
    mockLoad = (id) => {
      throw new errors.EngineLoadError(id as never, new Error('Network request failed'));
    };
    await queue.enqueue('1', 'enhance');
    await flush();
    expect(mockSettings).toMatchObject({ failedEngines: [], engineStrikes: {} });
    expect(note().enhancement).toBe('failed');
  });
});

describe('on iOS, off screen', () => {
  test('a job that fails waits for the app, uncounted, with no engine blacklisted', async () => {
    const { queue } = loadQueue({ platform: 'ios' });
    mockTranscribe = async () => {
      mockTranscribe = async () => RESULT;
      throw new Error('GPU work is not permitted in the background');
    };
    queue.setAppActive(false);
    await queue.enqueue('1', 'enhance');
    await flush();
    expect(row('enhance')).toMatchObject({ state: 'pending', attempts: 0 });
    expect(note().enhancement).toBe('pending');
    expect(mockSettings.failedEngines).toEqual([]);
    expect(transcriptions()).toBe(1);

    queue.setAppActive(true);
    await flush();
    expect(transcriptions()).toBe(2);
    expect(note().enhancement).toBe('done');
  });

  test('coming back on screen in the same instant still runs the job', async () => {
    const { queue } = loadQueue({ platform: 'ios' });
    let failed = false;
    mockTranscribe = async () => {
      mockTranscribe = async () => RESULT;
      failed = true;
      throw new Error('GPU work is not permitted in the background');
    };
    // The user returns while the failed job is being put back.
    mockOnUpdateNote = (_id, patch) => {
      if (failed && patch.enhancement === 'pending') {
        failed = false;
        queue.setAppActive(true);
      }
    };
    queue.setAppActive(false);
    await queue.enqueue('1', 'enhance');
    await flush();
    expect(transcriptions()).toBe(2);
    expect(note().enhancement).toBe('done');
  });
});
