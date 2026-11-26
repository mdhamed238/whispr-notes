import { HEALTHY, STRIKES_TO_SKIP, afterLoadFailure, afterLoadSuccess } from '../../services/ai/engineHealth';

test('a model is given up on at the second failed load, not the first', () => {
  expect(STRIKES_TO_SKIP).toBe(2);
  const once = afterLoadFailure(HEALTHY, 'whisper-small');
  expect(once).toEqual({ strikes: { 'whisper-small': 1 }, failed: [] });
  const twice = afterLoadFailure(once, 'whisper-small');
  expect(twice).toEqual({ strikes: { 'whisper-small': 2 }, failed: ['whisper-small'] });
});

test('a model already given up on is not listed twice', () => {
  const state = { strikes: { 'whisper-small': 2 }, failed: ['whisper-small'] };
  expect(afterLoadFailure(state, 'whisper-small').failed).toEqual(['whisper-small']);
});

test('a load that works wipes the slate for that model only', () => {
  const state = { strikes: { 'whisper-small': 2, 'whisper-base': 1 }, failed: ['whisper-small'] };
  expect(afterLoadSuccess(state, 'whisper-small')).toEqual({ strikes: { 'whisper-base': 1 }, failed: [] });
  expect(afterLoadSuccess(state, 'whisper-base-en')).toEqual(state);
});

test('failures of one model say nothing about another', () => {
  const state = afterLoadFailure(afterLoadFailure(HEALTHY, 'whisper-small'), 'whisper-base');
  expect(state).toEqual({ strikes: { 'whisper-small': 1, 'whisper-base': 1 }, failed: [] });
});

test('the state passed in is never changed', () => {
  const state = { strikes: { 'whisper-small': 1 }, failed: [] as string[] };
  afterLoadFailure(state, 'whisper-small');
  afterLoadSuccess(state, 'whisper-small');
  expect(state).toEqual({ strikes: { 'whisper-small': 1 }, failed: [] });
  expect(HEALTHY).toEqual({ strikes: {}, failed: [] });
});
