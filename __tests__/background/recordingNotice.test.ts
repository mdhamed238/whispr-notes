import { Platform } from 'react-native';

const mockShow = jest.fn(async (_info: object) => {});
const mockHide = jest.fn(async () => {});
const mockListeners = new Map<string, () => void>();
let mockManagerPresent = true;
let mockNativeAvailable = true;

jest.mock('react-native-audio-api', () => ({
  get RecordingNotificationManager() {
    if (!mockManagerPresent) return undefined;
    return {
      show: (info: object) => mockShow(info),
      hide: () => mockHide(),
      addEventListener: (name: string, callback: () => void) => {
        mockListeners.set(name, callback);
        return { remove: () => mockListeners.delete(name) };
      },
    };
  },
}));
jest.mock('../../modules/whispr-background', () => ({
  get isAvailable() {
    return mockNativeAvailable;
  },
}));

import { hideRecordingNotice, onRecordingNoticeAction, showRecordingNotice } from '../../services/background/recordingNotice';

const settle = () => new Promise<void>((resolve) => jest.requireActual('timers').setImmediate(resolve));

beforeEach(() => {
  jest.useFakeTimers();
  jest.replaceProperty(Platform, 'OS', 'android');
  mockShow.mockReset().mockResolvedValue(undefined);
  mockHide.mockReset().mockResolvedValue(undefined);
  mockListeners.clear();
  mockManagerPresent = true;
  mockNativeAvailable = true;
});
afterEach(() => {
  // Take down whatever the test left up, while its clock still exists.
  mockHide.mockReset().mockResolvedValue(undefined);
  hideRecordingNotice();
  jest.runOnlyPendingTimers();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

test('on Android the notice shows the app name, the state and the app icon', () => {
  showRecordingNotice(false);
  expect(mockShow).toHaveBeenCalledWith({
    title: 'WhisprNotes',
    contentText: 'Recording…',
    paused: false,
    smallIconResourceName: 'ic_stat_whispr',
  });
  showRecordingNotice(true);
  expect(mockShow).toHaveBeenLastCalledWith(expect.objectContaining({ contentText: 'Paused', paused: true }));
});

test('a build without the native module has no such icon: the library uses its own', () => {
  mockNativeAvailable = false;
  showRecordingNotice(false);
  expect(mockShow).toHaveBeenCalledWith({ title: 'WhisprNotes', contentText: 'Recording…', paused: false });
});

test('hiding the notice ends the recording service', () => {
  hideRecordingNotice();
  expect(mockHide).toHaveBeenCalledTimes(1);
});

test('on iOS nothing is called: recording already continues in the background there', () => {
  jest.replaceProperty(Platform, 'OS', 'ios');
  showRecordingNotice(false);
  hideRecordingNotice();
  const unsubscribe = onRecordingNoticeAction({ pause() {}, resume() {} });
  expect(mockShow).not.toHaveBeenCalled();
  expect(mockHide).not.toHaveBeenCalled();
  expect(mockListeners.size).toBe(0);
  expect(() => unsubscribe()).not.toThrow();
});

test('a notice that cannot be shown or hidden never throws or rejects', async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  mockShow.mockRejectedValue(new Error('denied'));
  mockHide.mockRejectedValue(new Error('gone'));
  expect(() => {
    showRecordingNotice(false);
    jest.advanceTimersByTime(5000);
    hideRecordingNotice();
  }).not.toThrow();
  await settle();
  expect(warn).toHaveBeenCalledTimes(2);
});

describe('a take stopped the moment it started', () => {
  // The library's service must have entered the foreground before it is
  // stopped, or Android kills the app; hiding too early would stop it first.
  test('keeps its notice for a moment, then takes it down', () => {
    showRecordingNotice(false);
    hideRecordingNotice();
    expect(mockHide).not.toHaveBeenCalled();
    jest.advanceTimersByTime(999);
    expect(mockHide).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(mockHide).toHaveBeenCalledTimes(1);
  });

  test('a take that ran for a while is taken down at once', () => {
    showRecordingNotice(false);
    jest.advanceTimersByTime(1500);
    showRecordingNotice(true);
    hideRecordingNotice();
    expect(mockHide).toHaveBeenCalledTimes(1);
  });

  test('a new take started meanwhile keeps the notice', () => {
    showRecordingNotice(false);
    hideRecordingNotice();
    showRecordingNotice(false);
    jest.advanceTimersByTime(5000);
    expect(mockHide).not.toHaveBeenCalled();
  });
});

test('a library without the manager (an older build) is tolerated', () => {
  mockManagerPresent = false;
  expect(() => {
    showRecordingNotice(false);
    hideRecordingNotice();
    onRecordingNoticeAction({ pause() {}, resume() {} })();
  }).not.toThrow();
});

test('the notification buttons reach the handlers, until unsubscribed', () => {
  const pause = jest.fn();
  const resume = jest.fn();
  const unsubscribe = onRecordingNoticeAction({ pause, resume });
  mockListeners.get('recordingNotificationPause')?.();
  mockListeners.get('recordingNotificationResume')?.();
  expect(pause).toHaveBeenCalledTimes(1);
  expect(resume).toHaveBeenCalledTimes(1);
  unsubscribe();
  expect(mockListeners.size).toBe(0);
});
