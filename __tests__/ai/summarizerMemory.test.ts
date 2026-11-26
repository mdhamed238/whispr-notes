/**
 * The summary model and a speech model must not sit in memory together:
 * when the queue is about to load a speech model, the summarizer lets go of
 * its own first, but never from under a generation in flight.
 */
let mockBeforeEngineLoad: (() => Promise<void>) | null = null;
let mockGenerate: () => Promise<string> = async () => 'A title';
const mockDelete = jest.fn();
const mockLoadModel = jest.fn();

jest.mock('react-native-executorch/legacy', () => ({
  models: { llm: { qwen3_0_6b: () => ({}), qwen3_1_7b: () => ({}) } },
  LLMModule: {
    fromModelName: async () => {
      mockLoadModel();
      return { configure() {}, generate: () => mockGenerate(), delete: mockDelete, interrupt() {} };
    },
  },
}));
jest.mock('../../services/ai/enhanceQueue', () => ({
  registerJobRunner: () => {},
  onBeforeEngineLoad: (release: () => Promise<void>) => {
    mockBeforeEngineLoad = release;
  },
}));
jest.mock('../../services/db/notesRepo', () => ({
  getNote: async () => ({ id: '1', title: 'Note', titleIsAuto: true, transcription: 'we met to plan the launch', language: 'en', summary: null }),
  updateNote: async () => true,
}));
jest.mock('../../services/settings', () => ({
  peekSettings: () => ({ tierOverride: null, summaryLanguage: 'transcript', summaryLog: [], summaryStyle: 'meeting', summaryInstructions: '' }),
  updateSettings: async () => ({}),
}));
jest.mock('../../services/billing/entitlement', () => ({ isProNow: () => false }));
jest.mock('../../services/ai/device', () => ({ detectTier: () => 'standard' }));
jest.mock('../../i18n', () => ({ getAppLanguage: () => 'en' }));

// Required here, not imported: an import would run before the variables
// above are initialised, and the hook the summarizer registers would be lost.
const summarizer = require('../../services/ai/summarizer') as typeof import('../../services/ai/summarizer');

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

beforeEach(async () => {
  // Start every test with no model loaded.
  await mockBeforeEngineLoad?.();
  mockDelete.mockClear();
  mockLoadModel.mockClear();
  mockGenerate = async () => 'A title';
  jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
});
afterEach(() => jest.useRealTimers());

test('the summarizer offers the queue a way to make it let go of its model', () => {
  expect(mockBeforeEngineLoad).toBeInstanceOf(Function);
});

test('the summary model is unloaded when a speech model is about to load, and loaded again when next needed', async () => {
  await summarizer.generateTitle('1');
  expect(mockLoadModel).toHaveBeenCalledTimes(1);
  expect(mockDelete).not.toHaveBeenCalled();

  await mockBeforeEngineLoad!();
  expect(mockDelete).toHaveBeenCalledTimes(1);

  await summarizer.generateTitle('1');
  expect(mockLoadModel).toHaveBeenCalledTimes(2);
});

test('it is not pulled from under a generation in flight: the speech model waits', async () => {
  let finish!: (text: string) => void;
  mockGenerate = () => new Promise<string>((resolve) => (finish = resolve));
  const writing = summarizer.generateTitle('1');
  await settle();

  let roomMade = false;
  const waiting = mockBeforeEngineLoad!().then(() => {
    roomMade = true;
  });
  await settle();
  expect(roomMade).toBe(false);
  expect(mockDelete).not.toHaveBeenCalled();

  finish('A title');
  await writing;
  await waiting;
  expect(mockDelete).toHaveBeenCalledTimes(1);
});

test('with no summary model loaded there is nothing to do', async () => {
  await mockBeforeEngineLoad!();
  expect(mockDelete).not.toHaveBeenCalled();
});
