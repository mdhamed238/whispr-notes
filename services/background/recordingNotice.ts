/**
 * The notification shown while recording on Android, and with it the
 * foreground service that keeps the microphone open when the app leaves the
 * screen. Showing the notification is what starts the audio library's
 * `microphone` service (see NotificationRegistry in react-native-audio-api);
 * hiding it stops the service. Without it Android silences the microphone
 * of an app that is no longer visible.
 *
 * iOS needs none of this: the `audio` background mode keeps a recording
 * running there.
 *
 * Nothing here may get in the way of the recording itself: every failure is
 * logged and swallowed.
 */
import { Platform } from 'react-native';
import { RecordingNotificationManager } from 'react-native-audio-api';

import { t } from '../../i18n';
import { isAvailable as hasNativeModule } from '../../modules/whispr-background';

/** Ships in modules/whispr-background (android/src/main/res/drawable). */
const ICON = 'ic_stat_whispr';

/**
 * The least time between showing the notice and hiding it. Showing starts
 * the library's service and hiding stops it; a service that is stopped
 * before it has entered the foreground makes Android kill the app. A take
 * that ends this soon (stopped at once, or interrupted as it starts) keeps
 * its notice for the rest of this time.
 */
const MIN_SHOWN_MS = 1000;

let visible = false;
let shownAt = 0;
let pendingHide: ReturnType<typeof setTimeout> | null = null;

const warn = (what: string) => (error: unknown) => console.warn(`Could not ${what} the recording notification:`, error);

/** Shows the notice, or updates it. Call once the recorder has started, and on every pause and resume. */
export function showRecordingNotice(paused: boolean): void {
  if (Platform.OS !== 'android') return;
  // A take that starts while the last one's notice is still coming down keeps it.
  if (pendingHide) clearTimeout(pendingHide);
  pendingHide = null;
  if (!visible) {
    visible = true;
    shownAt = Date.now();
  }
  try {
    void RecordingNotificationManager?.show({
      title: 'WhisprNotes',
      contentText: paused ? t('record.paused') : t('background.recording'),
      paused,
      // A build made before the module existed has no such drawable, and a
      // notification with an unknown icon is refused: the library's own is used.
      ...(hasNativeModule ? { smallIconResourceName: ICON } : {}),
    })?.catch(warn('show'));
  } catch (error) {
    warn('show')(error);
  }
}

export function hideRecordingNotice(): void {
  if (Platform.OS !== 'android') return;
  const wait = visible ? MIN_SHOWN_MS - (Date.now() - shownAt) : 0;
  if (wait > 0) {
    pendingHide ??= setTimeout(hideNow, wait);
    return;
  }
  hideNow();
}

function hideNow(): void {
  if (pendingHide) clearTimeout(pendingHide);
  pendingHide = null;
  visible = false;
  try {
    void RecordingNotificationManager?.hide()?.catch(warn('hide'));
  } catch (error) {
    warn('hide')(error);
  }
}

/**
 * The notification has one button, pause or resume. It only reports the
 * tap: the screen pauses and resumes the take as its own buttons do.
 */
export function onRecordingNoticeAction(handlers: { pause(): void; resume(): void }): () => void {
  if (Platform.OS !== 'android' || !RecordingNotificationManager) return () => {};
  try {
    const subscriptions = [
      RecordingNotificationManager.addEventListener('recordingNotificationPause', () => handlers.pause()),
      RecordingNotificationManager.addEventListener('recordingNotificationResume', () => handlers.resume()),
    ];
    return () => subscriptions.forEach((subscription) => subscription?.remove());
  } catch (error) {
    console.warn('Could not listen to the recording notification:', error);
    return () => {};
  }
}
