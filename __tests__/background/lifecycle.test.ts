// The database is native; only the pure part of the lifecycle is under test here.
jest.mock('../../services/db/database', () => ({ getDb: async () => ({ runSync() {}, getFirstAsync: async () => null }) }));

import { markerFor } from '../../services/background/lifecycle';

test('only active and background are recorded; passing states are not', () => {
  expect(markerFor('active')).toBe('active');
  expect(markerFor('background')).toBe('background');
  expect(markerFor('inactive')).toBeNull();
  expect(markerFor('unknown')).toBeNull();
});
