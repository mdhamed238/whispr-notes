import { t } from '../../i18n';
import type { QueueSnapshot } from '../../services/ai/jobState';
import type { EnhanceProgress } from '../../services/ai/progressStore';
import type { SummaryState } from '../../services/ai/summarizer';
import { createKeeper } from '../../services/background/keeper';
import type { EnhancementState } from '../../types';

const IDLE: SummaryState = { phase: 'idle', downloadProgress: 0, partial: '', step: null };
const PROCESSING_CHANNEL = 'Transcription and summaries';

/** A keeper over fakes the test drives: what the queue and the summarizer report, and whether the app is on screen. */
function setup() {
  const state = {
    queue: { current: null, noteIds: [] } as QueueSnapshot,
    summaryNotes: [] as string[],
    progress: new Map<string, EnhanceProgress>(),
    summary: new Map<string, SummaryState>(),
    notes: new Map<string, { title: string; enhancement: EnhancementState }>([
      ['1', { title: 'Standup', enhancement: 'running' }],
      ['2', { title: 'Lecture', enhancement: 'pending' }],
    ]),
    active: true,
  };
  const native = {
    startWork: jest.fn(async (_c: unknown) => true),
    updateWork: jest.fn(async (_c: unknown) => {}),
    stopWork: jest.fn(async () => {}),
    notify: jest.fn(async (_n: unknown) => {}),
  };
  const askPermission = jest.fn();
  const keeper = createKeeper({
    native,
    queue: () => state.queue,
    summaryNotes: () => state.summaryNotes,
    enhanceProgress: (id) => state.progress.get(id) ?? null,
    summaryState: (id) => state.summary.get(id) ?? IDLE,
    note: async (id) => state.notes.get(id) ?? null,
    appActive: () => state.active,
    t,
    askPermission,
  });
  /** Note 1 is being transcribed, this far along. */
  const transcribing = (fraction: number) => {
    state.queue = { current: { noteId: '1', kind: 'enhance' }, noteIds: ['1'] };
    state.progress.set('1', { phase: 'transcribing', fraction });
  };
  /** Everything queued has finished. */
  const drained = () => {
    state.queue = { current: null, noteIds: [] };
    state.progress.clear();
  };
  return { state, native, askPermission, keeper, transcribing, drained };
}

test('with nothing to do the phone is left alone', async () => {
  const { keeper, native } = setup();
  await keeper.refresh();
  expect(native.startWork).not.toHaveBeenCalled();
  expect(native.stopWork).not.toHaveBeenCalled();
});

test('work starting brings up the service with the note, what is happening and a link to it', async () => {
  const { keeper, native, askPermission, transcribing } = setup();
  transcribing(0.1);
  await keeper.refresh();
  expect(native.startWork).toHaveBeenCalledTimes(1);
  expect(native.startWork).toHaveBeenCalledWith({
    title: 'Standup',
    text: 'Transcribing 10%',
    progress: 0.1,
    url: 'whisprnotes://note/1',
    channelName: PROCESSING_CHANNEL,
  });
  expect(askPermission).toHaveBeenCalledTimes(1);
});

test('the notification is refreshed only when what it shows changes', async () => {
  const { keeper, native, transcribing } = setup();
  transcribing(0.1);
  await keeper.refresh();
  transcribing(0.104);
  await keeper.refresh();
  expect(native.updateWork).not.toHaveBeenCalled();
  transcribing(0.11);
  await keeper.refresh();
  expect(native.updateWork).toHaveBeenCalledTimes(1);
  expect(native.updateWork).toHaveBeenCalledWith(expect.objectContaining({ text: 'Transcribing 11%', progress: 0.11 }));
  expect(native.startWork).toHaveBeenCalledTimes(1);
});

test('tokens streaming into a summary do not touch the notification', async () => {
  const { keeper, native, state } = setup();
  state.summaryNotes = ['1'];
  state.summary.set('1', { ...IDLE, phase: 'summarizing', partial: 'The' });
  await keeper.refresh();
  state.summary.set('1', { ...IDLE, phase: 'summarizing', partial: 'The meeting covered' });
  await keeper.refresh();
  expect(native.startWork).toHaveBeenCalledTimes(1);
  expect(native.updateWork).not.toHaveBeenCalled();
});

test('the service stops when the last note is done', async () => {
  const { keeper, native, transcribing, drained } = setup();
  transcribing(0.5);
  await keeper.refresh();
  drained();
  await keeper.refresh();
  expect(native.stopWork).toHaveBeenCalledTimes(1);
  await keeper.refresh();
  expect(native.stopWork).toHaveBeenCalledTimes(1);
});

describe('a note that finishes', () => {
  test('off screen: the user is told it is ready, with a link to it', async () => {
    const { keeper, native, state, transcribing, drained } = setup();
    transcribing(0.5);
    await keeper.refresh();
    state.active = false;
    state.notes.set('1', { title: 'Weekly standup', enhancement: 'done' });
    drained();
    await keeper.refresh();
    expect(native.notify).toHaveBeenCalledTimes(1);
    expect(native.notify).toHaveBeenCalledWith({
      id: '1',
      title: 'Your note is ready',
      body: 'Weekly standup',
      url: 'whisprnotes://note/1',
      channelName: 'Finished notes',
    });
  });

  test('on screen: nothing is announced, the user can see it', async () => {
    const { keeper, native, transcribing, drained } = setup();
    transcribing(0.5);
    await keeper.refresh();
    drained();
    await keeper.refresh();
    expect(native.notify).not.toHaveBeenCalled();
  });

  test('with a failed transcript: the notification says so instead of "ready"', async () => {
    const { keeper, native, state, transcribing, drained } = setup();
    transcribing(0.5);
    await keeper.refresh();
    state.active = false;
    state.notes.set('1', { title: 'Standup', enhancement: 'failed' });
    drained();
    await keeper.refresh();
    expect(native.notify).toHaveBeenCalledWith(
      expect.objectContaining({ id: '1', title: 'Standup', body: "The transcript couldn't be finished." })
    );
  });

  test('after being deleted: nothing is announced and nothing breaks', async () => {
    const { keeper, native, state, transcribing, drained } = setup();
    transcribing(0.5);
    await keeper.refresh();
    state.active = false;
    state.notes.delete('1');
    drained();
    await expect(keeper.refresh()).resolves.toBeUndefined();
    expect(native.notify).not.toHaveBeenCalled();
  });

  test('while another is still queued: it is announced and the service stays', async () => {
    const { keeper, native, state } = setup();
    state.queue = { current: { noteId: '1', kind: 'enhance' }, noteIds: ['1', '2'] };
    await keeper.refresh();
    state.active = false;
    state.queue = { current: { noteId: '2', kind: 'enhance' }, noteIds: ['2'] };
    await keeper.refresh();
    expect(native.notify).toHaveBeenCalledTimes(1);
    expect(native.notify).toHaveBeenCalledWith(expect.objectContaining({ id: '1' }));
    expect(native.stopWork).not.toHaveBeenCalled();
    expect(native.updateWork).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Lecture', url: 'whisprnotes://note/2' }));
  });
});

test('an answer finishing off screen is not announced as a finished note', async () => {
  const { keeper, native, state } = setup();
  state.summaryNotes = ['1'];
  state.summary.set('1', { ...IDLE, phase: 'answering' });
  await keeper.refresh();
  expect(native.startWork).toHaveBeenCalledTimes(1);
  state.active = false;
  state.summaryNotes = [];
  state.summary.clear();
  await keeper.refresh();
  expect(native.notify).not.toHaveBeenCalled();
  expect(native.stopWork).toHaveBeenCalledTimes(1);
});

test('a summary started by hand keeps the service up and is announced when it lands off screen', async () => {
  const { keeper, native, state } = setup();
  state.summaryNotes = ['1'];
  state.summary.set('1', { ...IDLE, phase: 'summarizing' });
  await keeper.refresh();
  expect(native.startWork).toHaveBeenCalledWith(expect.objectContaining({ text: 'Reading your transcript…', progress: null }));
  state.active = false;
  state.notes.set('1', { title: 'Standup', enhancement: 'done' });
  state.summaryNotes = [];
  state.summary.clear();
  await keeper.refresh();
  expect(native.notify).toHaveBeenCalledWith(expect.objectContaining({ id: '1', title: 'Your note is ready' }));
});

describe('when the service cannot run', () => {
  test('a refused start is not retried on every tick, but is when the app is next on screen', async () => {
    const { keeper, native, transcribing } = setup();
    native.startWork.mockResolvedValueOnce(false);
    transcribing(0.1);
    await keeper.refresh();
    transcribing(0.2);
    await keeper.refresh();
    expect(native.startWork).toHaveBeenCalledTimes(1);
    expect(native.updateWork).not.toHaveBeenCalled();
    await keeper.appBecameActive();
    expect(native.startWork).toHaveBeenCalledTimes(2);
    expect(native.startWork).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'Transcribing 20%' }));
  });

  test('a refused start is tried again when more work arrives', async () => {
    const { keeper, native, state, transcribing } = setup();
    native.startWork.mockResolvedValueOnce(false);
    transcribing(0.1);
    await keeper.refresh();
    state.queue = { current: { noteId: '1', kind: 'enhance' }, noteIds: ['1', '2'] };
    await keeper.refresh();
    expect(native.startWork).toHaveBeenCalledTimes(2);
  });

  test('after Android ends it for the day, it is left alone until the app is back on screen', async () => {
    const { keeper, native, state, transcribing } = setup();
    transcribing(0.1);
    await keeper.refresh();
    keeper.workStopped();
    transcribing(0.2);
    await keeper.refresh();
    state.queue = { current: { noteId: '1', kind: 'enhance' }, noteIds: ['1', '2'] };
    await keeper.refresh();
    expect(native.startWork).toHaveBeenCalledTimes(1);
    expect(native.updateWork).not.toHaveBeenCalled();
    await keeper.appBecameActive();
    expect(native.startWork).toHaveBeenCalledTimes(2);
  });

  test('without notification permission being asked off screen', async () => {
    const { keeper, askPermission, state, transcribing } = setup();
    state.active = false;
    transcribing(0.1);
    await keeper.refresh();
    expect(askPermission).not.toHaveBeenCalled();
  });

  test('a native call that throws does not break the keeper', async () => {
    const { keeper, native, transcribing } = setup();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    native.startWork.mockRejectedValueOnce(new Error('boom'));
    transcribing(0.1);
    await expect(keeper.refresh()).resolves.toBeUndefined();
    jest.restoreAllMocks();
  });
});

test('coming back on screen re-asserts the service: it may have been taken down while the app was away', async () => {
  const { keeper, native, transcribing } = setup();
  transcribing(0.1);
  await keeper.refresh();
  expect(native.startWork).toHaveBeenCalledTimes(1);
  // e.g. the app was swiped away (the service stops with the task) and reopened, or iOS ran out its grace.
  await keeper.appBecameActive();
  expect(native.startWork).toHaveBeenCalledTimes(2);
  transcribing(0.2);
  await keeper.refresh();
  expect(native.startWork).toHaveBeenCalledTimes(2);
  expect(native.updateWork).toHaveBeenCalledTimes(1);
});

test('coming back on screen with nothing to do starts nothing', async () => {
  const { keeper, native } = setup();
  await keeper.appBecameActive();
  expect(native.startWork).not.toHaveBeenCalled();
  expect(native.stopWork).not.toHaveBeenCalled();
});

test('refreshes arriving together start the service once', async () => {
  const { keeper, native, transcribing } = setup();
  transcribing(0.1);
  await Promise.all([keeper.refresh(), keeper.refresh(), keeper.refresh()]);
  expect(native.startWork).toHaveBeenCalledTimes(1);
});

test('a change that arrives while a refresh is running is not lost', async () => {
  const { keeper, native, transcribing, drained } = setup();
  transcribing(0.1);
  const first = keeper.refresh();
  drained();
  await Promise.all([first, keeper.refresh()]);
  expect(native.startWork).toHaveBeenCalledTimes(1);
  expect(native.stopWork).toHaveBeenCalledTimes(1);
});
