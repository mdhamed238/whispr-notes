# Pipeline Reliability Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A recording, and the work queued for it, is never lost or silently dropped: unsaved takes come back, a re-requested transcription is not deleted by the run it replaces, one failed model load does not disable a model for good, and only one heavy model is in memory at a time.

**Architecture:** All changes are in the JavaScript pipeline (`services/ai/enhanceQueue.ts`, `services/ai/summarizer.ts`, `services/db/`), behind a new test harness that drives the real queue over an in-memory job table. Policy lives in pure functions (`services/ai/engineHealth.ts`, `services/db/orphans.ts`) so each rule is unit-tested.

**Tech Stack:** TypeScript, Jest (`jest-expo`), `expo-sqlite`, `expo-file-system`.

**Spec:** There is no separate spec. This plan implements defects A2, A4, A5 and A7 from the audit of 2026-11-26, the "edit while transcribing gets no summary" half of A6, and the two minors deferred from `docs/superpowers/plans/2026-11-26-background-work.md`. The defects, as found in the code:

- **A2** `services/db/notesRepo.ts` `sweepOrphanFiles` deletes every recording no note references. A take the app died on (mid-recording, or after Stop and before Save) is such a file, so it is deleted at the next launch.
- **A4** `services/ai/enhanceQueue.ts`: one non-transient `EngineLoadError` adds the engine to `settings.failedEngines` for good. It is only cleared by picking an explicit model size. When every candidate is listed, `pickEngine` returns null and the note is set to `enhancement: 'none'`: no transcript and no message.
- **A5** The whisper engine is released only when the queue drains, so the summary job that follows every transcription loads the LLM beside it; the LLM lingers a minute into the next transcription.
- **A7** The pump removes "the job for this note and kind" when a run ends. If the user cancelled and asked again meanwhile, that row is the new request, and it is deleted.
- **A6 (part)** When the user edited the transcript while it was being transcribed, the result is rightly dropped, but the summary and title job is never queued.
- **Minor** On iOS the `deferred` flag is set after three awaits; coming back on screen in between leaves the queue parked.
- **Minor** `WorkNotifications.kt` truncates the progress bar while the text rounds.

## Global Constraints

- No new dependency. No native change except the one-line rounding fix in `WorkNotifications.kt`.
- No schema migration: the `jobs` and `meta` tables are used as they are.
- "The user's edit wins" (compare-and-swap on the transcript) stays exactly as it is.
- A note must never claim work that no job stands behind, and a job must never be removed by a run that does not own it.
- A recording the user deleted must never come back.
- Every new interface string is added to all 20 locales.
- Transcription imports stay on `react-native-executorch/legacy`; `whisper.rn` is imported as `whisper.rn/index`.
- Verify with `yarn typecheck` and `yarn test` after every task. Baseline: typecheck clean, 46 suites, 541 tests.
- Commit after each task, locally, on `fix/pipeline-reliability`. Do not push.

## Review Focus

1. **A recording the user deleted, with the app killed during the undo window**: it must be removed at the next launch, not recovered as a new note. Pinned in Task 4.
2. **A recording still being made when the sweep runs** (the sweep runs at launch, a take can start right after): it must be left alone. Pinned in Task 4.
3. **A manual "Transcribe again" tapped twice, or during a run**: exactly one more run follows, and the note never ends up "pending" with no job. Pinned in Task 1.
4. **A model that fails to load once under memory pressure**: the next app session tries it again; the note still gets a transcript now from the next model down. Pinned in Task 3.
5. **Every model for a language failing**: the note shows a failure the user can retry, not an empty transcript with no explanation. Pinned in Task 3.

---

### Task 1: A run only touches its own job

**Files:**
- Modify: `services/ai/enhanceQueue.ts`
- Test: `__tests__/ai/enhanceQueue.test.ts` (new)

**Interfaces:**
- Produces: no new export. Internal: `ownsRow(job: Job): Promise<boolean>` (the row for this note and kind still has this run's `createdAt`), used before every write or delete a run makes when it ends.
- Produces (test harness, in the test file): `loadQueue(o?: { platform?: 'ios' | 'android' })` returning the freshly required module plus `jobs` (the in-memory table), `notes` (a `Map`), `settings`, `engines` (created fakes), `flush()`; every native-backed import of `enhanceQueue.ts` is mocked. A `summarize` runner is registered through the real `registerJobRunner`.

- [ ] **Step 1: Write the harness and the failing tests** (one behaviour each):
  1. `a queued job runs once and leaves nothing behind` (harness sanity; passes before any change).
  2. `cancel, then transcribe again: the new request survives the old run's cleanup and runs` — start an enhance whose engine blocks; `cancel(id)`; `enqueue(id, 'enhance')`; let the first run unwind. Expect the engine to be asked to transcribe a second time and the note to end `enhancement: 'done'`.
  3. `transcribe again during a run: one more run follows it` — enqueue while the first run is in flight (no cancel); expect two transcriptions, no job left, note `done`.
  4. `a run that fails after it was replaced does not mark the newer request failed` — the first run rejects after a re-enqueue; expect the job row to stay `pending` and then run.
  5. `an edit made while transcribing keeps the edit and still gets its summary and title` — change the note's transcription while the engine is blocked; expect the stored text to be the edit and the `summarize` runner to be called for that note.
  6. `iOS: a job that fails off screen waits for the app, uncounted, with no engine blacklisted` — `setAppActive(false)`, engine rejects; expect the row `pending` with `attempts: 0`, `settings.failedEngines` empty; after `setAppActive(true)` it runs.
  7. `iOS: coming back on screen in the same instant still runs the job` — make `notesRepo.updateNote` (awaited inside the deferral) call `setAppActive(true)`; expect the job to run without any further event.
- [ ] **Step 2: Run** `yarn test __tests__/ai/enhanceQueue.test.ts`. Expected: 2, 3, 4, 5 and 7 FAIL; 1 and 6 pass.
- [ ] **Step 3: Implement.** In `pump()`, after the runner settles and before any cleanup: `if (!(await ownsRow(running)))` do nothing more for this run. Otherwise the existing branches apply. `ownsRow` reads the row's `created_at`. Set `deferred = true` before the first `await` of the deferral branch. In `runEnhance`, when the stored transcript differs from the one the run started with (both places), queue the `summarize` job before returning.
- [ ] **Step 4: Run** `yarn typecheck && yarn test`. Expected: PASS.
- [ ] **Step 5: Commit** `fix(queue): a run only removes or fails its own job; edits still get a summary`.

---

### Task 2: One heavy model at a time

**Files:**
- Modify: `services/ai/enhanceQueue.ts`, `services/ai/summarizer.ts`
- Test: `__tests__/ai/enhanceQueue.test.ts`, `__tests__/ai/summarizerMemory.test.ts` (new)

**Interfaces:**
- Produces (`enhanceQueue.ts`): `releaseEngineIfIdle(): Promise<void>` (releases the loaded speech engine unless an `enhance` job is running) and `onBeforeEngineLoad(release: () => Promise<void>): void` (called, and awaited, before a speech engine is created).
- Produces (`summarizer.ts`): nothing new exported; it registers its LLM unload with `onBeforeEngineLoad` and calls `releaseEngineIfIdle()` before loading an LLM.

- [ ] **Step 1: Failing tests.** Queue harness: `the speech model is released before the summary job starts` (order of `engine.release` and the `summarize` runner); `other models are asked to make room before a speech model loads` (the registered callback resolves before the engine factory is called); `releaseEngineIfIdle leaves a running transcription alone`. Summarizer (mock `react-native-executorch/legacy`, `enhanceQueue`, `notesRepo`, `settings`, `billing`, `i18n`, `device`): `the speech model is asked to leave before the summary model loads`; `the summary model is unloaded when a speech model is about to load`.
- [ ] **Step 2: Run** both files. Expected: the five new tests FAIL.
- [ ] **Step 3: Implement** as the Interfaces say. In `pump()`, release the engine before running a job whose kind is not `enhance`. The summarizer's release goes through its lock (`withLlm`), so it waits for a generation in flight instead of pulling the model from under it.
- [ ] **Step 4: Run** `yarn typecheck && yarn test`. Expected: PASS.
- [ ] **Step 5: Commit** `fix(ai): one heavy model in memory at a time`.

---

### Task 3: A failed model load is not for ever, and never silent

**Files:**
- Create: `services/ai/engineHealth.ts`
- Modify: `services/settingsModel.ts`, `services/ai/enhanceQueue.ts`, `app/models.tsx`, `app/note/[id].tsx`
- Test: `__tests__/ai/engineHealth.test.ts` (new), `__tests__/ai/enhanceQueue.test.ts`, `__tests__/settings.test.ts`

**Interfaces:**
- Produces (`engineHealth.ts`, pure):

```ts
export const STRIKES_TO_SKIP = 2;
export interface EngineHealth { strikes: Record<string, number>; failed: string[] }
export function afterLoadFailure(health: EngineHealth, engine: string): EngineHealth;   // one more strike; listed in `failed` at STRIKES_TO_SKIP
export function afterLoadSuccess(health: EngineHealth, engine: string): EngineHealth;   // strike and listing removed
export const HEALTHY: EngineHealth;                                                      // { strikes: {}, failed: [] }
```

- Produces (`settingsModel.ts`): `Settings.engineStrikes: Record<string, number>` (default `{}`; only finite positive integers survive `mergeSettings`).
- Produces (`enhanceQueue.ts`): `enqueue(noteId, kind, o?: { freshStart?: boolean })`. `freshStart` forgets every recorded and session failure first.

- [ ] **Step 1: Failing tests.**
  - `engineHealth.test.ts`: first failure gives one strike and is not listed; the second lists it; success clears both; other engines are untouched; inputs are not mutated.
  - `settings.test.ts`: `engineStrikes` defaults to `{}`, keeps `{ 'whisper-small': 1 }`, drops non-numbers and non-objects, and resets with a data reset.
  - Queue harness: `one failed load: the note is transcribed by the next model down, and the model is tried again next session` (strike 1, `failedEngines` empty; a fresh module instance creates the failed engine again); `a second failed load, in a later session, skips the model from then on`; `a model that loads clears its strike`; `when nothing can transcribe, the note says so and can be retried` (`enhancement: 'failed'`, never `'none'`); `Transcribe again gives every model another chance` (`freshStart` empties `failedEngines` and `engineStrikes` and the engine is created again).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** The queue keeps a session-only set of engines that failed to load; `pickEngine` skips those and `settings.failedEngines`. On a non-transient `EngineLoadError`: add to the session set, persist `afterLoadFailure`, retry on the next engine or fail the job when there is none. On a successful `getEngine`: persist `afterLoadSuccess` when the engine had a strike. `pickEngine` returning null marks the note `failed`. `app/models.tsx`: choosing "Automatic" also clears `failedEngines` and `engineStrikes`. `app/note/[id].tsx` `handleRetranscribe`: `enqueue(note.id, 'enhance', { freshStart: true })`.
- [ ] **Step 4: Run** `yarn typecheck && yarn test`. Expected: PASS.
- [ ] **Step 5: Commit** `fix(ai): a model that fails to load once is tried again; no silent empty transcript`.

---

### Task 4: Unsaved recordings come back

**Files:**
- Modify: `services/db/orphans.ts`, `services/db/notesRepo.ts`, `services/wavEncoder.ts`, `app/_layout.tsx`, `i18n/locales/*.ts` (20)
- Test: `__tests__/db/orphans.test.ts`, `__tests__/wavRecovery.test.ts` (new)

**Interfaces:**
- Produces (`orphans.ts`, pure): `orphanedFiles(files: { audio: { name: string; size: number }[]; timelines: string[] }, notes, o: { createdBefore: number; purging: string[] })` returning `{ recover: string[]; remove: string[]; timelines: string[] }`. An unreferenced recording older than `createdBefore` is removed when its name is in `purging` or it holds less than one second of audio, and recovered otherwise.
- Produces (`wavEncoder.ts`): `recoverablePcmBytes(fileSize: number): number` (pure: bytes of whole samples after the 44-byte header, 0 when under one second) and `repairWavHeader(uri: string, sampleRate: number): { durationSeconds: number } | null`.
- Produces (`notesRepo.ts`): `recoverUnsavedRecordings(launchedAt: number, titleFor: (recordedAt: Date) => string): Promise<string[]>` (ids of the notes created) replacing `sweepOrphanFiles`. `deleteNote` records the recording's file name under the `meta` key `purge:<name>`; `restoreNote` and `purgeNoteFiles` remove it.
- Produces: key `'note.recoveredDated'` ("Recovered recording — {{date}}").

- [ ] **Step 1: Failing tests.**
  - `orphans.test.ts` (update the existing cases to the new shape, then add): `an unsaved take is recovered, not deleted`; `a recording being purged after a delete is removed even though no note references it` (Review Focus 1); `a take that started after launch is left alone` (Review Focus 2); `a file with less than a second of audio is removed`; `a referenced recording is neither`; `files that are not ours are ignored`.
  - `wavRecovery.test.ts`: `recoverablePcmBytes(44 + 32000) === 32000`; `(44 + 32001) === 32000` (a torn last sample is dropped); `(44 + 31999) === 0`; `(10) === 0`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** `repairWavHeader` rewrites the 44-byte header for `recoverablePcmBytes(file.size)` and returns the duration. `recoverUnsavedRecordings` lists `audio/` with sizes, reads the `purge:` keys, applies `orphanedFiles`, removes what is to be removed (and its key), and for each file to recover repairs the header and creates a note (`source: 'recording'`, empty transcript, `titleIsAuto: true`, `createdAt` from the file name's timestamp, title from `titleFor`). A file that cannot be repaired is left on disk and logged. `app/_layout.tsx` calls it in place of the sweep and queues `enhance` for each recovered note.
- [ ] **Step 4: Add the string** to all 20 locales.
- [ ] **Step 5: Run** `yarn typecheck && yarn test`. Expected: PASS.
- [ ] **Step 6: Commit** `fix(recording): recover a take the app died on instead of deleting it`.

---

### Task 5: Progress bar agrees with its text

**Files:**
- Modify: `modules/whispr-background/android/src/main/java/expo/modules/whisprbackground/WorkNotifications.kt`

- [ ] **Step 1:** Replace `(progress.coerceIn(0.0, 1.0) * 100).toInt()` with `(progress.coerceIn(0.0, 1.0) * 100).roundToInt()` and import `kotlin.math.roundToInt`. No test can run Kotlin here; this is a standard-library call on a `Double`.
- [ ] **Step 2: Run** `yarn typecheck && yarn test`. Expected: PASS (unchanged).
- [ ] **Step 3: Commit** `fix(android): round the progress bar like its text`.
