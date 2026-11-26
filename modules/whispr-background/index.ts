/**
 * Keeps the app alive while it transcribes and summarizes, and tells the
 * user when a note is ready. A local Expo module: the native side is in
 * ./android and ./ios, and reaches a build through autolinking.
 *
 * Android: a foreground service (with a wake lock and a headless task, so
 * JavaScript timers keep firing while the app is off screen) showing an
 * ongoing progress notification, plus a "ready" notification.
 * iOS: a background task, which buys about half a minute after the app
 * leaves the screen. Notifications are Android only for now.
 *
 * The native module is absent in a development build made before it
 * existed, in Jest and on the web. Every call here then does nothing and
 * returns a safe value: the app simply gets no help in the background.
 */
import { requireOptionalNativeModule } from 'expo';
import { AppRegistry, Platform } from 'react-native';

/** What the ongoing notification shows while work is running. */
export interface WorkContent {
  /** Usually the note's title. */
  title: string;
  /** What is happening, e.g. "Transcribing 42%". */
  text: string;
  /** 0..1, or null for a bar that only shows activity. */
  progress: number | null;
  /** Opened when the notification is tapped; null opens the app. */
  url: string | null;
  /** Localized name of the notification channel, shown in system settings. */
  channelName: string;
}

/** A one-off notification that a note's work has ended. */
export interface ReadyNotice {
  /** One notification per id: a later one for the same id replaces it. */
  id: string;
  title: string;
  body: string;
  url: string | null;
  channelName: string;
}

interface NativeWhisprBackground {
  startWork(title: string, text: string, progress: number | null, url: string | null, channelName: string): Promise<boolean>;
  updateWork(title: string, text: string, progress: number | null, url: string | null, channelName: string): Promise<void>;
  stopWork(): Promise<void>;
  notify(id: string, title: string, body: string, url: string | null, channelName: string): Promise<void>;
  addListener(eventName: 'onWorkStopped', listener: () => void): { remove(): void };
}

const native = requireOptionalNativeModule<NativeWhisprBackground>('WhisprBackground');

export const isAvailable = native != null;

/** Must match the task the Android service starts (ProcessingService.HEADLESS_TASK). */
const HEADLESS_TASK = 'WhisprBackgroundWork';

// React Native stops JavaScript timers when the activity is paused unless a
// headless task is running. This one does nothing but stay open while the
// service runs; stopWork lets it finish.
let finishHeadlessTask: (() => void) | null = null;
if (native && Platform.OS === 'android') {
  AppRegistry.registerHeadlessTask(HEADLESS_TASK, () => () => {
    finishHeadlessTask?.();
    return new Promise<void>((resolve) => {
      finishHeadlessTask = resolve;
    });
  });
}

const args = (c: WorkContent) => [c.title, c.text, c.progress, c.url, c.channelName] as const;

/**
 * Starts keeping the app alive, or refreshes what is shown if it already
 * is. Call it while the app is on screen: Android refuses to start a
 * foreground service from the background. Resolves false when refused or
 * unavailable.
 */
export async function startWork(content: WorkContent): Promise<boolean> {
  if (!native) return false;
  try {
    return await native.startWork(...args(content));
  } catch (error) {
    console.warn('Could not start background work:', error);
    return false;
  }
}

/** Refreshes the ongoing notification. Does nothing when no work is running. */
export async function updateWork(content: WorkContent): Promise<void> {
  if (!native) return;
  try {
    await native.updateWork(...args(content));
  } catch (error) {
    console.warn('Could not update the background notification:', error);
  }
}

export async function stopWork(): Promise<void> {
  finishHeadlessTask?.();
  finishHeadlessTask = null;
  if (!native) return;
  try {
    await native.stopWork();
  } catch (error) {
    console.warn('Could not stop background work:', error);
  }
}

/** Shows a notification on the phone. It is created locally; nothing is sent anywhere. */
export async function notify(notice: ReadyNotice): Promise<void> {
  if (!native) return;
  try {
    await native.notify(notice.id, notice.title, notice.body, notice.url, notice.channelName);
  } catch (error) {
    console.warn('Could not show the notification:', error);
  }
}

/** Android stopped the service by itself (its daily time limit was reached). */
export function addWorkStoppedListener(listener: () => void): { remove(): void } {
  if (!native) return { remove() {} };
  try {
    return native.addListener('onWorkStopped', listener);
  } catch (error) {
    console.warn('Could not listen for background work stopping:', error);
    return { remove() {} };
  }
}
