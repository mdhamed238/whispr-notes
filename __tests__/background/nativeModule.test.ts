/**
 * Jest has no WhisprBackground native module, which is exactly the case of a
 * development build made before the module existed: nothing may break.
 */
import * as background from '../../modules/whispr-background';

const content = { title: 'Note', text: 'Transcribing 1%', progress: 0.01, url: null, channelName: 'Work' };

test('without the native module every call is a safe no-op', async () => {
  expect(background.isAvailable).toBe(false);
  await expect(background.startWork(content)).resolves.toBe(false);
  await expect(background.updateWork(content)).resolves.toBeUndefined();
  await expect(background.stopWork()).resolves.toBeUndefined();
  await expect(background.notify({ id: '1', title: 'a', body: 'b', url: null, channelName: 'c' })).resolves.toBeUndefined();
  expect(() => background.addWorkStoppedListener(() => {}).remove()).not.toThrow();
});
