/**
 * The order of things at launch: where the last process ended must be read
 * before anything overwrites it, and before the queue recovers its jobs.
 */
const calls: string[] = [];
let mockLastState: () => Promise<'active' | 'background' | null>;
let mockLifecycleListener: ((active: boolean) => void) | null;
const mockQueueStart = jest.fn(async (_o?: { diedInBackground?: boolean }) => {
  calls.push('queue.start');
});
const mockSetAppActive = jest.fn();
let mockSummaryListener: ((noteId: string, state: object) => void) | null;
const mockStartWork = jest.fn(async () => true);

jest.mock('../../services/ai/enhanceQueue', () => ({
  start: (o?: { diedInBackground?: boolean }) => mockQueueStart(o),
  setAppActive: (active: boolean) => mockSetAppActive(active),
  enqueue: (noteId: string, kind: string) => mockEnqueue(noteId, kind),
  getQueueSnapshot: () => ({ current: null, noteIds: [] }),
  subscribeQueue: () => () => {},
}));
jest.mock('../../services/ai/summarizer', () => ({
  activeSummaryNotes: () => (mockSummaryListener ? ['1'] : []),
  getSummaryState: () => ({ phase: 'summarizing', downloadProgress: 0, partial: '', step: null }),
  subscribeSummaryState: (listener: (noteId: string, state: object) => void) => {
    mockSummaryListener = listener;
    return () => {};
  },
}));
const mockEnqueue = jest.fn(async (_noteId: string, _kind: string) => {});
let mockRecoveredIds: string[] = [];
const mockRecover = jest.fn(
  async (_launchedAt: number, _titleFor: (recordedAt: Date) => string, queue: (noteId: string) => Promise<void>) => {
    calls.push('recover');
    for (const noteId of mockRecoveredIds) await queue(noteId);
    return mockRecoveredIds;
  }
);
jest.mock('../../services/db/notesRepo', () => ({
  getNote: async () => ({ title: 'Standup', enhancement: 'done' }),
  recoverUnsavedRecordings: (launchedAt: number, titleFor: (recordedAt: Date) => string, queue: (noteId: string) => Promise<void>) =>
    mockRecover(launchedAt, titleFor, queue),
}));
jest.mock('../../modules/whispr-background', () => ({
  startWork: () => mockStartWork(),
  updateWork: async () => {},
  stopWork: async () => {},
  notify: async () => {},
  addWorkStoppedListener: () => ({ remove() {} }),
}));
jest.mock('../../services/background/notificationPermission', () => ({ ensureNotificationPermission: async () => {} }));
jest.mock('../../services/background/lifecycle', () => ({
  readLastAppState: () => {
    calls.push('readLastAppState');
    return mockLastState();
  },
  startLifecycle: (listener: (active: boolean) => void) => {
    calls.push('startLifecycle');
    mockLifecycleListener = listener;
  },
  isAppActive: () => true,
}));

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function launch() {
  let start!: () => void;
  jest.isolateModules(() => {
    start = require('../../services/background/start').startBackgroundWork;
  });
  start();
  return start;
}

beforeEach(() => {
  calls.length = 0;
  mockLifecycleListener = null;
  mockSummaryListener = null;
  mockLastState = async () => null;
  mockQueueStart.mockClear();
  mockSetAppActive.mockClear();
  mockStartWork.mockClear();
  mockEnqueue.mockClear();
  mockRecover.mockClear();
  mockRecoveredIds = [];
});

test('a process that ended in the background is recovered without penalty', async () => {
  mockLastState = async () => 'background';
  launch();
  await flush();
  expect(mockQueueStart).toHaveBeenCalledWith({ diedInBackground: true });
});

test('a process that ended on screen, or an unknown ending, counts as before', async () => {
  mockLastState = async () => 'active';
  launch();
  await flush();
  expect(mockQueueStart).toHaveBeenLastCalledWith({ diedInBackground: false });
  mockLastState = async () => null;
  launch();
  await flush();
  expect(mockQueueStart).toHaveBeenLastCalledWith({ diedInBackground: false });
});

test('the last state is read before it is overwritten and before the queue recovers; unsaved recordings come after', async () => {
  launch();
  await flush();
  expect(calls).toEqual(['readLastAppState', 'startLifecycle', 'queue.start', 'recover']);
});

describe('recordings the last session never saved', () => {
  test('are recovered once the queue is running, and queued for transcription', async () => {
    mockRecoveredIds = ['rec_1', 'rec_2'];
    launch();
    await flush();
    expect(mockEnqueue.mock.calls).toEqual([['rec_1', 'enhance'], ['rec_2', 'enhance']]);
  });

  test('are looked for once, however often the app asks to start', async () => {
    const start = launch();
    start();
    start();
    await flush();
    expect(mockRecover).toHaveBeenCalledTimes(1);
  });

  test('are told apart from a take in progress by when the app launched, not by when the search ran', async () => {
    let start!: () => Promise<void>;
    jest.isolateModules(() => {
      start = require('../../services/background/start').startBackgroundWork;
    });
    const loadedBy = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 20));
    void start();
    await flush();
    expect(mockRecover.mock.calls[0][0]).toBeLessThanOrEqual(loadedBy);
  });

  test('a recovery that fails does not fail the launch', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockRecover.mockRejectedValueOnce(new Error('disk'));
    let start!: () => Promise<void>;
    jest.isolateModules(() => {
      start = require('../../services/background/start').startBackgroundWork;
    });
    await expect(start()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  test('carry the time they were recorded in their placeholder title', async () => {
    launch();
    await flush();
    const titleFor = mockRecover.mock.calls[0][1];
    expect(titleFor(new Date(2026, 10, 26, 9, 5))).toMatch(/^Recovered recording — .*26/);
  });
});

test('a database that cannot be read still starts the queue', async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  mockLastState = async () => {
    throw new Error('disk');
  };
  launch();
  await flush();
  expect(mockQueueStart).toHaveBeenCalledWith({ diedInBackground: false });
  expect(warn).toHaveBeenCalled();
  warn.mockRestore();
});

test('starting twice does everything once', async () => {
  const start = launch();
  start();
  await flush();
  expect(mockQueueStart).toHaveBeenCalledTimes(1);
});

test('the queue is told when the app comes to the screen and when it leaves', async () => {
  launch();
  await flush();
  mockLifecycleListener?.(false);
  mockLifecycleListener?.(true);
  expect(mockSetAppActive.mock.calls).toEqual([[false], [true]]);
});

test('tokens streaming into a summary are not each looked at: the service starts once', async () => {
  launch();
  await flush();
  const state = { phase: 'summarizing', downloadProgress: 0, partial: 'The', step: null };
  mockSummaryListener?.('1', state);
  mockSummaryListener?.('1', { ...state, partial: 'The meeting' });
  mockSummaryListener?.('1', { ...state, partial: 'The meeting covered' });
  await flush();
  expect(mockStartWork).toHaveBeenCalledTimes(1);
});
