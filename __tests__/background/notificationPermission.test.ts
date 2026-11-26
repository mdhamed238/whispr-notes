import { Platform } from 'react-native';

const mockCheck = jest.fn();
const mockRequest = jest.fn();
jest.mock('react-native-audio-api', () => ({
  AudioManager: {
    checkNotificationPermissions: () => mockCheck(),
    requestNotificationPermissions: () => mockRequest(),
  },
}));

let mockNativeAvailable = true;
jest.mock('../../modules/whispr-background', () => ({
  get isAvailable() {
    return mockNativeAvailable;
  },
}));

import { ensureNotificationPermission, shouldAskForNotifications } from '../../services/background/notificationPermission';
import { peekSettings, updateSettings } from '../../services/settings';

beforeEach(async () => {
  jest.replaceProperty(Platform, 'OS', 'android');
  mockCheck.mockReset().mockResolvedValue('Undetermined');
  mockRequest.mockReset().mockResolvedValue('Granted');
  mockNativeAvailable = true;
  await updateSettings({ notificationsAsked: false });
});
afterEach(() => jest.restoreAllMocks());

test('asks only on Android, only when not granted, and only once', () => {
  expect(shouldAskForNotifications({ platform: 'android', status: 'Undetermined', asked: false })).toBe(true);
  expect(shouldAskForNotifications({ platform: 'android', status: 'Denied', asked: false })).toBe(true);
  expect(shouldAskForNotifications({ platform: 'android', status: 'Granted', asked: false })).toBe(false);
  expect(shouldAskForNotifications({ platform: 'android', status: 'Undetermined', asked: true })).toBe(false);
  expect(shouldAskForNotifications({ platform: 'ios', status: 'Undetermined', asked: false })).toBe(false);
});

test('a refusal is remembered: the system dialog is requested once across calls', async () => {
  mockRequest.mockResolvedValue('Denied');
  await ensureNotificationPermission();
  await ensureNotificationPermission();
  expect(mockRequest).toHaveBeenCalledTimes(1);
  expect(peekSettings().notificationsAsked).toBe(true);
});

test('two callers at the same moment put the question once', async () => {
  await Promise.all([ensureNotificationPermission(), ensureNotificationPermission()]);
  expect(mockRequest).toHaveBeenCalledTimes(1);
});

test('permission already granted: nothing is asked and nothing is recorded', async () => {
  mockCheck.mockResolvedValue('Granted');
  await ensureNotificationPermission();
  expect(mockRequest).not.toHaveBeenCalled();
  expect(peekSettings().notificationsAsked).toBe(false);
});

test('a build without the native module does not ask: its manifest lacks the permission, and the one question would be wasted', async () => {
  mockNativeAvailable = false;
  await ensureNotificationPermission();
  expect(mockRequest).not.toHaveBeenCalled();
  expect(peekSettings().notificationsAsked).toBe(false);
  // The next build, with the module, still gets to ask.
  mockNativeAvailable = true;
  await ensureNotificationPermission();
  expect(mockRequest).toHaveBeenCalledTimes(1);
});

test('on iOS nothing is checked or asked', async () => {
  jest.replaceProperty(Platform, 'OS', 'ios');
  await ensureNotificationPermission();
  expect(mockCheck).not.toHaveBeenCalled();
  expect(mockRequest).not.toHaveBeenCalled();
});

test('a library that throws does not reject', async () => {
  mockCheck.mockRejectedValue(new Error('no activity'));
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  await expect(ensureNotificationPermission()).resolves.toBeUndefined();
});
