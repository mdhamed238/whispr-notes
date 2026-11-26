/**
 * What app.json asks Android for. The audio library starts its recording
 * service with every type its manifest entry lists, so the list must be
 * exactly what the app does: record. Each type also needs its own
 * declaration (and demo video) in Play Console.
 */
const app = require('../../app.json');

const audioPlugin = (app.expo.plugins as unknown[]).find(
  (plugin): plugin is [string, Record<string, string[]>] => Array.isArray(plugin) && plugin[0] === 'react-native-audio-api'
)![1];

test('the recording service is declared as a microphone service and nothing else', () => {
  expect(audioPlugin.androidFSTypes).toEqual(['microphone']);
});

test('no media-playback service permission is requested: the app has no such service', () => {
  const playback = 'android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK';
  expect(audioPlugin.androidPermissions).not.toContain(playback);
  expect(app.expo.android.permissions).not.toContain(playback);
});

test('the permissions the microphone service needs are still requested', () => {
  for (const permission of ['android.permission.FOREGROUND_SERVICE', 'android.permission.FOREGROUND_SERVICE_MICROPHONE']) {
    expect(audioPlugin.androidPermissions).toContain(permission);
    expect(app.expo.android.permissions).toContain(permission);
  }
  expect(app.expo.android.permissions).toContain('android.permission.RECORD_AUDIO');
});
