import { recoverablePcmBytes } from '../services/wavRecovery';

test('everything after the 44-byte header is audio, once there is a second of it', () => {
  expect(recoverablePcmBytes(44 + 32_000)).toBe(32_000);
  expect(recoverablePcmBytes(44 + 3_200_000)).toBe(3_200_000);
});

test('half a sample torn off by a dying app is dropped', () => {
  expect(recoverablePcmBytes(44 + 32_001)).toBe(32_000);
});

test('less than a second is not worth recovering', () => {
  expect(recoverablePcmBytes(44 + 31_999)).toBe(0);
  expect(recoverablePcmBytes(44)).toBe(0);
  expect(recoverablePcmBytes(10)).toBe(0);
  expect(recoverablePcmBytes(0)).toBe(0);
});
