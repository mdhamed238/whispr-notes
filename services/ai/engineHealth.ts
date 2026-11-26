/**
 * How failed model loads are remembered. Pure.
 *
 * A speech model can fail to load because the phone can't run it, or just
 * because memory was short at that moment. One failure can't tell the two
 * apart, so a model is only given up on after it has failed twice; until
 * then it is skipped for the rest of the session (see enhanceQueue) and
 * tried again in the next. A load that works wipes its slate.
 */

/** Failed loads after which a model is skipped from then on. */
export const STRIKES_TO_SKIP = 2;

export interface EngineHealth {
  /** Failed loads per model since its last successful one. */
  strikes: Record<string, number>;
  /** Models given up on (`Settings.failedEngines`). */
  failed: string[];
}

export const HEALTHY: EngineHealth = Object.freeze({ strikes: Object.freeze({}), failed: Object.freeze([]) as unknown as string[] });

export function afterLoadFailure(health: EngineHealth, engine: string): EngineHealth {
  const count = (health.strikes[engine] ?? 0) + 1;
  return {
    strikes: { ...health.strikes, [engine]: count },
    failed: count >= STRIKES_TO_SKIP && !health.failed.includes(engine) ? [...health.failed, engine] : [...health.failed],
  };
}

export function afterLoadSuccess(health: EngineHealth, engine: string): EngineHealth {
  if (!(engine in health.strikes) && !health.failed.includes(engine)) return health;
  const { [engine]: _cleared, ...strikes } = health.strikes;
  return { strikes, failed: health.failed.filter((id) => id !== engine) };
}
