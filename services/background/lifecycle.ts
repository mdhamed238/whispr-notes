/**
 * Remembers whether the app was on screen or in the background, so that the
 * next launch can tell a process the system stopped in the background (which
 * is routine) from one that crashed in front of the user.
 *
 * The state is written to the `meta` table with a synchronous call: an
 * asynchronous one could still be waiting when the system freezes the app.
 */
import type { SQLiteDatabase } from 'expo-sqlite';
import { AppState } from 'react-native';

import { getDb } from '../db/database';

const KEY = 'app_state';

export type AppStateMarker = 'active' | 'background';

/** The state worth recording. `inactive` (app switcher, a system dialog) passes too quickly to mean anything. */
export function markerFor(state: string): AppStateMarker | null {
  return state === 'active' || state === 'background' ? state : null;
}

/** Where the app was when the previous process ended, or null when unknown. */
export async function readLastAppState(): Promise<AppStateMarker | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ value: string }>('SELECT value FROM meta WHERE key = ?', KEY);
  return row ? markerFor(row.value) : null;
}

export function isAppActive(): boolean {
  return AppState.currentState === 'active';
}

let started = false;

/**
 * Starts recording the app's state and reports it: once now, then on every
 * change. Call it after `readLastAppState`: it overwrites what the previous
 * process left.
 */
export function startLifecycle(onChange: (active: boolean) => void): void {
  if (started) return;
  started = true;
  let db: SQLiteDatabase | null = null;

  const record = (state: string) => {
    const marker = markerFor(state);
    if (!marker || !db) return;
    try {
      db.runSync('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', KEY, marker);
    } catch (error) {
      console.warn('Could not record the app state:', error);
    }
  };

  void getDb()
    .then((handle) => {
      db = handle;
      record(AppState.currentState);
    })
    .catch((error) => console.warn('Could not open the database to record the app state:', error));

  AppState.addEventListener('change', (state) => {
    record(state);
    onChange(state === 'active');
  });
  // Listeners start from the real state, not an assumed one.
  onChange(isAppActive());
}
