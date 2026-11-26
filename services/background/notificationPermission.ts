/**
 * Asks for permission to show notifications (Android 13+), once.
 *
 * The recording notice, the progress of a transcription and "your note is
 * ready" are only visible with it. Nothing depends on the answer: the work
 * itself runs either way. Android cannot tell "never asked" from "don't ask
 * again", so the app remembers that it asked and leaves it at that.
 */
import { Platform } from 'react-native';
import { AudioManager } from 'react-native-audio-api';

import { isAvailable as hasNativeModule } from '../../modules/whispr-background';
import { getSettings, updateSettings } from '../settings';

export function shouldAskForNotifications(a: { platform: string; status: string; asked: boolean }): boolean {
  return a.platform === 'android' && a.status !== 'Granted' && !a.asked;
}

let asking: Promise<void> | null = null;

/**
 * Call while the app is on screen. Never rejects.
 *
 * The permission is declared by the native module (modules/whispr-background).
 * A build made before the module existed doesn't declare it, so Android would
 * refuse without showing anything and the one question would be spent.
 */
export function ensureNotificationPermission(): Promise<void> {
  if (Platform.OS !== 'android' || !hasNativeModule) return Promise.resolve();
  // Two callers at the same moment share one question.
  asking ??= ask().finally(() => {
    asking = null;
  });
  return asking;
}

async function ask(): Promise<void> {
  try {
    const { notificationsAsked } = await getSettings();
    if (notificationsAsked) return;
    const status = await AudioManager.checkNotificationPermissions();
    if (!shouldAskForNotifications({ platform: Platform.OS, status, asked: notificationsAsked })) return;
    // Recorded before the dialog: an app closed while it is up has still asked.
    await updateSettings({ notificationsAsked: true });
    await AudioManager.requestNotificationPermissions();
  } catch (error) {
    console.warn('Could not ask for the notification permission:', error);
  }
}
