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
jest.mock('../../services/db/notesRepo', () => ({ getNote: async () => ({ title: 'Standup', enhancement: 'done' }) }));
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

test('the last state is read before it is overwritten and before the queue recovers', async () => {
  launch();
  await flush();
  expect(calls).toEqual(['readLastAppState', 'startLifecycle', 'queue.start']);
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
