# Background Work Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Recording, transcription, titles and summaries keep going after the user leaves the app or locks the phone, and a notification says when the note is ready.

**Architecture:** A local Expo module (`modules/whispr-background`) owns an Android foreground service, a wake lock, a headless task and two notifications; on iOS it only holds a background task. A JavaScript "keeper" turns the queue's and the summarizer's activity into start/update/stop calls on that module. The queue learns to tell a background kill from a crash. Recording on Android uses the audio library's own microphone service.

**Tech Stack:** Expo SDK 57, React Native 0.86 (new architecture), TypeScript, Jest (`jest-expo`), Kotlin (Expo Modules API), Swift, `react-native-audio-api` 0.13.3, `expo-sqlite`.

**Spec:** `docs/superpowers/specs/2026-11-26-background-work-design.md`

## Global Constraints

- No new npm dependency. In particular no `expo-notifications` (Firebase Messaging) and no analytics of any kind.
- No network use. Notifications are local.
- Native code lives in `modules/whispr-background/` only. Never edit `ios/` or `android/` (generated, git-ignored).
- The native module may be absent (older development build, Jest, web): every call must degrade to a no-op with a safe return value. Nothing may throw at import.
- The processing service is declared `foregroundServiceType="dataSync|mediaProcessing"` and `stopWithTask="true"`. It runs as `mediaProcessing` on Android 15+ (API 35) and `dataSync` on API 29–34.
- Every new interface string is added to `i18n/locales/en.ts` and the other 19 locales, with identical placeholders.
- A failure in any background helper (notification, service, permission) is logged with `console.warn` and never blocks recording, saving or the queue.
- Transcription imports stay on `react-native-executorch/legacy`; `whisper.rn` is imported as `whisper.rn/index`.
- Verify with `yarn typecheck` and `yarn test` after every task. Baseline before this plan: typecheck clean, 38 suites, 462 tests.
- Commit after each task, locally, on `feat/background-work`. Do not push.

## Review Focus

1. **Native module missing** (a development build made before this change, Jest): the app works as before; `startWork` resolves `false`. Pinned in Task 3 (wrapper test) and Task 4 (keeper test "a refused start").
2. **Service start refused because the app is not visible** (Android 12+): no crash, and the start is retried when the app is next active. Pinned in Task 4.
3. **A note deleted while its work is running**: no notification and no exception when it settles. Pinned in Task 4.
4. **Per-token summary updates and sub-percent progress ticks**: the notification is refreshed only when its visible content changes. Pinned in Task 4.
5. **Notification permission refused**: recording and processing still start, and the question is never put twice. Pinned in Task 2 and Task 5.

---

### Task 1: The queue survives the background

**Files:**
- Modify: `services/ai/jobState.ts`
- Modify: `services/ai/enhanceQueue.ts`
- Create: `services/background/lifecycle.ts`
- Test: `__tests__/ai/jobState.test.ts`, `__tests__/background/lifecycle.test.ts` (new)

**Interfaces:**
- Produces (`jobState.ts`):
  - `recoverJobs(jobs: Job[], o?: { diedInBackground?: boolean }): Job[]`
  - `defersFailure(a: { platform: string; appActive: boolean }): boolean`
  - `interface QueueSnapshot { current: { noteId: string; kind: JobKind } | null; noteIds: string[] }`
  - `queueSnapshot(jobs: Job[], current: Job | null): QueueSnapshot`
- Produces (`enhanceQueue.ts`): `start(o?: { diedInBackground?: boolean }): Promise<void>`, `getQueueSnapshot(): QueueSnapshot`, `subscribeQueue(listener: () => void): () => void`, `setAppActive(active: boolean): void`
- Produces (`lifecycle.ts`): `markerFor(state: string): 'active' | 'background' | null`, `readLastAppState(): Promise<'active' | 'background' | null>`, `startLifecycle(onChange: (active: boolean) => void): void`, `isAppActive(): boolean`

- [ ] **Step 1: Write the failing tests** in `__tests__/ai/jobState.test.ts` (reuse the file's `job()` helper):

```ts
describe('a death in the background is not a crash', () => {
  test('the attempt is handed back, so the retry is not in safe mode', () => {
    const [recovered] = recoverJobs([job({ state: 'running', attempts: 1 })], { diedInBackground: true });
    expect(recovered).toMatchObject({ state: 'pending', attempts: 0 });
  });
  test('any number of background kills never fails the job', () => {
    const [recovered] = recoverJobs([job({ state: 'running', attempts: MAX_ATTEMPTS })], { diedInBackground: true });
    expect(recovered).toMatchObject({ state: 'pending', attempts: MAX_ATTEMPTS - 1 });
  });
  test('a death in the foreground still counts', () => {
    expect(recoverJobs([job({ state: 'running', attempts: MAX_ATTEMPTS })], { diedInBackground: false })[0].state).toBe('failed');
    expect(recoverJobs([job({ state: 'running', attempts: 1 })])[0]).toMatchObject({ state: 'pending', attempts: 1 });
  });
});

describe('defersFailure', () => {
  test('only iOS, and only while the app is not active', () => {
    expect(defersFailure({ platform: 'ios', appActive: false })).toBe(true);
    expect(defersFailure({ platform: 'ios', appActive: true })).toBe(false);
    expect(defersFailure({ platform: 'android', appActive: false })).toBe(false);
  });
});

describe('queueSnapshot', () => {
  test('lists each note with pending or running work once, oldest first, and names the running job', () => {
    const running = job({ noteId: 'b', state: 'running', createdAt: '2026-01-02T00:00:00.000Z' });
    const jobs = [
      job({ noteId: 'c', kind: 'summarize', createdAt: '2026-01-03T00:00:00.000Z' }),
      running,
      job({ noteId: 'b', kind: 'summarize', createdAt: '2026-01-02T00:00:01.000Z' }),
      job({ noteId: 'a', state: 'failed', createdAt: '2026-01-01T00:00:00.000Z' }),
    ];
    expect(queueSnapshot(jobs, running)).toEqual({ current: { noteId: 'b', kind: 'enhance' }, noteIds: ['b', 'c'] });
  });
  test('an empty queue has no notes and no running job', () => {
    expect(queueSnapshot([], null)).toEqual({ current: null, noteIds: [] });
  });
});
```

and `__tests__/background/lifecycle.test.ts` (mock `../../services/db/database` so no native module loads):

```ts
test('only active and background are recorded; passing states are not', () => {
  expect(markerFor('active')).toBe('active');
  expect(markerFor('background')).toBe('background');
  expect(markerFor('inactive')).toBeNull();
  expect(markerFor('unknown')).toBeNull();
});
```

- [ ] **Step 2: Run** `yarn test __tests__/ai/jobState.test.ts __tests__/background/lifecycle.test.ts`. Expected: FAIL (missing exports / module).

- [ ] **Step 3: Implement the pure functions in `services/ai/jobState.ts`.** `recoverJobs` with `diedInBackground` returns `{ ...job, state: 'pending', attempts: Math.max(0, job.attempts - 1) }` for a running job; otherwise unchanged behaviour.

- [ ] **Step 4: Implement `services/background/lifecycle.ts`.** Marker key `'app_state'` in the `meta` table. `startLifecycle` awaits `getDb()` once, keeps the handle, subscribes to `AppState`, and on each change writes `markerFor(state)` (when not null) with the synchronous `runSync('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', …)`, then calls `onChange(state === 'active')`. It writes the current state immediately on start. `isAppActive()` returns `AppState.currentState === 'active'`.

- [ ] **Step 5: Wire `services/ai/enhanceQueue.ts`.**
  - `start(o)` passes `o?.diedInBackground` to `recoverJobs`.
  - Keep a module-level snapshot; a private `publish()` reloads the jobs, stores `queueSnapshot(jobs, current?.job ?? null)` and calls the listeners. Call it after: recovery in `start`, `enqueue`, `cancel`, a job being marked running, a job ending (any branch), and the pump exiting.
  - `setAppActive(active)` stores the flag; when it becomes `true` and a failure was deferred, clear the deferral and `pump()`.
  - In the pump's `catch`, before the `EngineLoadError` branch and after the abort branch: `if (defersFailure({ platform: Platform.OS, appActive }))` save the job as `{ ...running, state: 'pending', attempts: running.attempts - 1 }`, set the note back to `enhancement: 'pending'` for an `enhance` job, mark the queue deferred, and leave the loop. A deferred queue does not pump.

- [ ] **Step 6: Run** `yarn typecheck && yarn test`. Expected: PASS, test count up by 7.

- [ ] **Step 7: Commit** `feat(queue): a background kill is not a crash; expose queue activity`.

---

### Task 2: Strings, the "asked" flag and the permission question

**Files:**
- Modify: `i18n/locales/en.ts` and the other 19 files in `i18n/locales/`
- Modify: `services/settingsModel.ts`
- Create: `services/background/notificationPermission.ts`
- Test: `__tests__/settings.test.ts`, `__tests__/background/notificationPermission.test.ts` (new)

**Interfaces:**
- Produces: keys `'background.recording'` ("Recording…"), `'background.noteReady'` ("Your note is ready"), `'background.channelProcessing'` ("Transcription and summaries"), `'background.channelReady'` ("Finished notes").
- Produces: `Settings.notificationsAsked: boolean` (default `false`, kept by `settingsAfterDataReset`).
- Produces: `shouldAskForNotifications(a: { platform: string; status: string; asked: boolean }): boolean` and `ensureNotificationPermission(): Promise<void>`.

- [ ] **Step 1: Write the failing tests.**

`__tests__/settings.test.ts`:

```ts
test('notificationsAsked defaults to false, accepts a boolean and survives a data reset', () => {
  expect(mergeSettings(undefined).notificationsAsked).toBe(false);
  expect(mergeSettings({ notificationsAsked: true }).notificationsAsked).toBe(true);
  expect(mergeSettings({ notificationsAsked: 'yes' }).notificationsAsked).toBe(false);
  expect(settingsAfterDataReset({ ...DEFAULT_SETTINGS, notificationsAsked: true }).notificationsAsked).toBe(true);
});
```

`__tests__/background/notificationPermission.test.ts` (mock `react-native-audio-api` with `AudioManager.checkNotificationPermissions` / `requestNotificationPermissions` as `jest.fn`, and set `Platform.OS` to `'android'`):

```ts
test('asks only on Android, only when not granted, and only once', () => {
  expect(shouldAskForNotifications({ platform: 'android', status: 'Undetermined', asked: false })).toBe(true);
  expect(shouldAskForNotifications({ platform: 'android', status: 'Denied', asked: false })).toBe(true);
  expect(shouldAskForNotifications({ platform: 'android', status: 'Granted', asked: false })).toBe(false);
  expect(shouldAskForNotifications({ platform: 'android', status: 'Undetermined', asked: true })).toBe(false);
  expect(shouldAskForNotifications({ platform: 'ios', status: 'Undetermined', asked: false })).toBe(false);
});
test('a refusal is remembered: the system dialog is requested once across calls', async () => {
  mockCheck.mockResolvedValue('Undetermined');
  mockRequest.mockResolvedValue('Denied');
  await ensureNotificationPermission();
  await ensureNotificationPermission();
  expect(mockRequest).toHaveBeenCalledTimes(1);
  expect(peekSettings().notificationsAsked).toBe(true);
});
test('a library that throws does not reject', async () => {
  mockCheck.mockRejectedValue(new Error('no activity'));
  await expect(ensureNotificationPermission()).resolves.toBeUndefined();
});
```

- [ ] **Step 2: Run** the two test files. Expected: FAIL.
- [ ] **Step 3: Add the four keys** to `en.ts` (a `// Background work` block after the Record block) and to each other locale, translated. The existing locale tests enforce presence and placeholders.
- [ ] **Step 4: Add `notificationsAsked`** to `Settings`, `DEFAULT_SETTINGS`, `mergeSettings` and `settingsAfterDataReset`.
- [ ] **Step 5: Implement `notificationPermission.ts`.** `ensureNotificationPermission` sets `notificationsAsked: true` *before* awaiting the request, so two concurrent callers cannot both ask; everything is inside `try/catch` with `console.warn`.
- [ ] **Step 6: Run** `yarn typecheck && yarn test`. Expected: PASS.
- [ ] **Step 7: Commit** `feat(background): strings, notification permission asked once`.

---

### Task 3: The native module

**Files:**
- Create: `modules/whispr-background/expo-module.config.json`
- Create: `modules/whispr-background/index.ts`
- Create: `modules/whispr-background/android/build.gradle`
- Create: `modules/whispr-background/android/src/main/AndroidManifest.xml`
- Create: `modules/whispr-background/android/src/main/java/expo/modules/whisprbackground/WhisprBackgroundModule.kt`
- Create: `modules/whispr-background/android/src/main/java/expo/modules/whisprbackground/ProcessingService.kt`
- Create: `modules/whispr-background/android/src/main/java/expo/modules/whisprbackground/WorkNotifications.kt`
- Create: `modules/whispr-background/android/src/main/res/drawable/ic_stat_whispr.xml`
- Create: `modules/whispr-background/ios/WhisprBackground.podspec`
- Create: `modules/whispr-background/ios/WhisprBackgroundModule.swift`
- Test: `__tests__/background/nativeModule.test.ts` (new)

**Interfaces:**
- Produces (`modules/whispr-background/index.ts`):

```ts
export interface WorkContent { title: string; text: string; progress: number | null; url: string | null; channelName: string }
export interface ReadyNotice { id: string; title: string; body: string; url: string | null; channelName: string }
export const isAvailable: boolean;
export function startWork(content: WorkContent): Promise<boolean>;
export function updateWork(content: WorkContent): Promise<void>;
export function stopWork(): Promise<void>;
export function notify(notice: ReadyNotice): Promise<void>;
export function addWorkStoppedListener(listener: () => void): { remove(): void };
```

- Native module name `WhisprBackground`; native functions take positional arguments: `startWork(title, text, progress, url, channelName): Boolean`, `updateWork(…same)`, `stopWork()`, `notify(id, title, body, url, channelName)`; event `onWorkStopped`.
- Headless task key `WhisprBackgroundWork`, registered in `index.ts` on Android; its promise resolves when `stopWork` is called.
- Drawable resource name `ic_stat_whispr` (used again in Task 5).

- [ ] **Step 1: Write the failing test** `__tests__/background/nativeModule.test.ts` (Jest has no such native module, which is exactly the "absent" case):

```ts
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
```

- [ ] **Step 2: Run it.** Expected: FAIL (module not found).
- [ ] **Step 3: Write `index.ts`** with `requireOptionalNativeModule('WhisprBackground')` from `expo`. A native call that rejects resolves to the safe value and warns.
- [ ] **Step 4: Run the test.** Expected: PASS.
- [ ] **Step 5: Write the Android side.**
  - `build.gradle`: the official local-module template (`com.android.library` + `expo-module-gradle-plugin`, namespace `expo.modules.whisprbackground`), plus `implementation 'com.facebook.react:react-android'` and `implementation 'androidx.core:core-ktx:1.15.0'`.
  - Manifest: permissions `POST_NOTIFICATIONS`, `WAKE_LOCK`, `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_DATA_SYNC`, `FOREGROUND_SERVICE_MEDIA_PROCESSING`; `<service android:name=".ProcessingService" android:exported="false" android:stopWithTask="true" android:foregroundServiceType="dataSync|mediaProcessing" />`.
  - `WorkNotifications.kt`: channels `whispr_processing` (importance low, silent) and `whispr_ready` (importance default); notification id `4201` for progress; the ready notification uses the note id's hash code with tag `"ready"`. Content intents are `ACTION_VIEW` on the given `whisprnotes://` URL restricted to the app's own package, falling back to the launch intent when the URL is null. `PendingIntent.FLAG_IMMUTABLE` always.
  - `ProcessingService.kt`: as the spec's Design §1. `companion` holds the latest content, the running instance and a pending-stop flag. `onStartCommand` always calls `startForeground` first, then honours a pending stop. Wake lock tag `WhisprNotes:processing`, acquired with a 6-hour timeout, released in `onDestroy`. `onTimeout(startId: Int, fgsType: Int)` notifies the module and stops. Returns `START_NOT_STICKY`.
  - `WhisprBackgroundModule.kt`: the four functions and the event. `startWork` catches every exception from `startForegroundService` and returns `false`. The headless task is started on the UI thread through `HeadlessJsTaskContext.getInstance(reactContext).startTask(HeadlessJsTaskConfig("WhisprBackgroundWork", Arguments.createMap(), 0, true))` and finished in `stopWork`/`OnDestroy`.
- [ ] **Step 6: Write the iOS side.** Podspec from the template (name `WhisprBackground`, iOS 17.0, `s.dependency 'ExpoModulesCore'`). Swift module: `startWork` begins a `UIApplication` background task on the main queue and returns `true`; `stopWork` and the expiration handler end it; `updateWork` and `notify` return immediately; `Events("onWorkStopped")`.
- [ ] **Step 7: Verify discovery.** Run `npx expo-modules-autolinking resolve --platform android --json` and `--platform apple`. Expected: an entry for `whispr-background` naming `expo.modules.whisprbackground.WhisprBackgroundModule` and `WhisprBackgroundModule`.
- [ ] **Step 8: Type-check the Kotlin** that does not use the Expo module API (`ProcessingService.kt`, `WorkNotifications.kt`) with the Kotlin compiler from the Gradle cache against the Robolectric `android-all` jar, the AndroidX core jar and the `react-android` jar (downloaded to the scratchpad, not the repo). Expected: no errors. Parse the Swift with `swiftc -frontend -parse`. Expected: no errors.
- [ ] **Step 9: Run** `yarn typecheck && yarn test`. Expected: PASS.
- [ ] **Step 10: Commit** `feat(background): local native module for the processing service and notifications`.

---

### Task 4: The keeper

**Files:**
- Create: `services/background/status.ts`
- Create: `services/background/keeper.ts`
- Modify: `services/ai/summarizer.ts` (add `activeSummaryNotes(): string[]`, the ids whose state is not idle)
- Modify: `app/_layout.tsx`
- Test: `__tests__/background/status.test.ts`, `__tests__/background/keeper.test.ts` (both new)

**Interfaces:**
- Consumes: Task 1 (`QueueSnapshot`, `getQueueSnapshot`, `subscribeQueue`, `setAppActive`, `readLastAppState`, `startLifecycle`, `isAppActive`), Task 2 (`ensureNotificationPermission`, the four keys), Task 3 (`WorkContent`, `ReadyNotice`, the module functions).
- Produces (`status.ts`):

```ts
export type Translate = (key: TKey, params?: TParams) => string;
export function workLine(a: { enhance: EnhanceProgress | null; summary: SummaryState | null }, t: Translate): { text: string; progress: number | null };
export function busyNotes(queueNoteIds: readonly string[], summaryNoteIds: readonly string[]): Set<string>;
export function settledNotes(before: ReadonlySet<string>, after: ReadonlySet<string>): string[];
export function shownNote(snapshot: QueueSnapshot, summaryNoteIds: readonly string[]): string | null;
export function sameContent(a: WorkContent | null, b: WorkContent): boolean;
export const noteUrl: (noteId: string) => string;   // `whisprnotes://note/${encodeURIComponent(noteId)}`
```

- Produces (`keeper.ts`):

```ts
export interface KeeperDeps {
  native: { startWork(c: WorkContent): Promise<boolean>; updateWork(c: WorkContent): Promise<void>; stopWork(): Promise<void>; notify(n: ReadyNotice): Promise<void> };
  queue(): QueueSnapshot;
  summaryNotes(): string[];
  enhanceProgress(noteId: string): EnhanceProgress | null;
  summaryState(noteId: string): SummaryState;
  note(noteId: string): Promise<{ title: string; enhancement: EnhancementState } | null>;
  appActive(): boolean;
  t: Translate;
  askPermission(): void;
}
export interface Keeper { refresh(): Promise<void>; appBecameActive(): Promise<void>; workStopped(): void }
export function createKeeper(deps: KeeperDeps): Keeper;
export function startKeeper(): Keeper;   // real dependencies, subscriptions; idempotent
```

- [ ] **Step 1: Write the failing tests.**

`status.test.ts` (with `t` = the real English `t` from `i18n`):

```ts
const idle = { phase: 'idle', downloadProgress: 0, partial: '', step: null } as const;

test('transcribing shows the whole percent and a determinate bar', () => {
  expect(workLine({ enhance: { phase: 'transcribing', fraction: 0.42 }, summary: null }, t)).toEqual({ text: 'Transcribing 42%', progress: 0.42 });
});
test('an engine that cannot report progress gets an indeterminate bar', () => {
  expect(workLine({ enhance: { phase: 'transcribing', fraction: -1 }, summary: null }, t)).toEqual({ text: 'Transcribing…', progress: null });
});
test('fetching the speech model says so', () => {
  expect(workLine({ enhance: { phase: 'model', fraction: 0.5 }, summary: null }, t)).toEqual({ text: 'Downloading the language model… 50%', progress: 0.5 });
});
test('waiting in the queue', () => {
  expect(workLine({ enhance: null, summary: idle }, t)).toEqual({ text: 'Waiting to transcribe…', progress: null });
});
test('the summary phases reuse the note screen wording, with parts', () => {
  expect(workLine({ enhance: null, summary: { ...idle, phase: 'summarizing', step: { index: 2, total: 4 } } }, t).text).toBe('Reading your transcript… (part 2 of 4)');
  expect(workLine({ enhance: null, summary: { ...idle, phase: 'titling' } }, t).text).toBe('Writing a title…');
  expect(workLine({ enhance: null, summary: { ...idle, phase: 'loading-model', downloadProgress: 0.3 } }, t)).toEqual({ text: 'Downloading the summary model… 30%', progress: 0.3 });
});
test('a streamed token does not change the line', () => {
  const a = workLine({ enhance: null, summary: { ...idle, phase: 'summarizing', partial: 'The' } }, t);
  const b = workLine({ enhance: null, summary: { ...idle, phase: 'summarizing', partial: 'The meeting' } }, t);
  expect(a).toEqual(b);
});
test('busy, settled and shown notes', () => {
  expect([...busyNotes(['a', 'b'], ['b', 'c'])]).toEqual(['a', 'b', 'c']);
  expect(settledNotes(new Set(['a', 'b']), new Set(['b']))).toEqual(['a']);
  expect(shownNote({ current: { noteId: 'b', kind: 'enhance' }, noteIds: ['a', 'b'] }, ['c'])).toBe('b');
  expect(shownNote({ current: null, noteIds: [] }, ['c'])).toBe('c');
  expect(shownNote({ current: null, noteIds: ['a'] }, [])).toBe('a');
  expect(shownNote({ current: null, noteIds: [] }, [])).toBeNull();
});
test('content is the same when only a fraction of a percent moved', () => {
  const base = { title: 'N', text: 'Transcribing 42%', progress: 0.42, url: null, channelName: 'W' };
  expect(sameContent(base, { ...base, progress: 0.424 })).toBe(true);
  expect(sameContent(base, { ...base, text: 'Transcribing 43%', progress: 0.43 })).toBe(false);
  expect(sameContent(null, base)).toBe(false);
});
```

`keeper.test.ts`: build a fake `KeeperDeps` whose state the test mutates (`queue`, `summaryNotes`, progress, `notes`, `active`), with `jest.fn` natives (`startWork` resolving `true` by default). One test per behaviour, each asserting the native calls:

  1. nothing busy → no native call.
  2. a running job → `startWork` once with `{ title: <note title>, text: 'Transcribing 10%', progress: 0.1, url: 'whisprnotes://note/1', channelName: 'Transcription and summaries' }`; `askPermission` called once.
  3. a second `refresh` at 10.4% → no `updateWork`; at 11% → one `updateWork` with `'Transcribing 11%'`.
  4. queue drains → `stopWork` once.
  5. a note settles while the app is not active → `notify({ id: '1', title: 'Your note is ready', body: <note title>, url: 'whisprnotes://note/1', channelName: 'Finished notes' })`.
  6. a note settles while the app is active → no `notify`.
  7. a settled note with `enhancement: 'failed'` → `notify` with `title: <note title>`, `body: "The transcript couldn't be finished."`.
  8. a settled note that no longer exists → no `notify`, `refresh` resolves.
  9. two busy notes, the first settles → `notify` for it, no `stopWork`.
  10. a refused start (`startWork` → `false`) → `appBecameActive()` calls `startWork` again.
  11. `workStopped()` → later `refresh` calls do not call `startWork`; after `appBecameActive()` they do.
  12. two `refresh()` calls made without awaiting → `startWork` called once.
  13. `native.startWork` rejecting → `refresh` resolves.

- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement `status.ts`** (mirror the label logic of `EnhanceBanner` and `SummaryProgress` in `app/note/[id].tsx`; summary state wins over transcription progress when it is not idle).
- [ ] **Step 4: Implement `keeper.ts`.** `refresh` is serialized: a call made while one is running sets a "again" flag and returns the running promise's continuation, so state is never evaluated concurrently. Titles are cached per note id for the progress notification and read fresh for the ready notification. `startKeeper` subscribes to `subscribeQueue`, `subscribeEnhanceProgress`, `subscribeSummaryState` and `addWorkStoppedListener`, and returns the keeper so the lifecycle can call `appBecameActive`.
- [ ] **Step 5: Add `activeSummaryNotes()`** to `summarizer.ts`.
- [ ] **Step 6: Wire `app/_layout.tsx`.** In `runAfterLaunch`, replace `void enhanceQueue.start()` with an async block: read `readLastAppState()` (null on error), `startKeeper()`, `startLifecycle((active) => { enhanceQueue.setAppActive(active); if (active) void keeper.appBecameActive(); else void keeper.refresh(); })`, then `await enhanceQueue.start({ diedInBackground: last === 'background' })`.
- [ ] **Step 7: Run** `yarn typecheck && yarn test`. Expected: PASS.
- [ ] **Step 8: Commit** `feat(background): keep transcription and summaries alive, notify when a note is ready`.

---

### Task 5: Recording keeps going on Android

**Files:**
- Create: `services/background/recordingNotice.ts`
- Modify: `app/(tabs)/index.tsx`
- Test: `__tests__/background/recordingNotice.test.ts` (new), `__tests__/recordingScreen.test.ts`

**Interfaces:**
- Consumes: Task 2 (`ensureNotificationPermission`, `'background.recording'`), Task 3 (`ic_stat_whispr`).
- Produces: `showRecordingNotice(paused: boolean): void`, `hideRecordingNotice(): void`, `onRecordingNoticeAction(handlers: { pause(): void; resume(): void }): () => void`.

- [ ] **Step 1: Write the failing tests.**

`recordingNotice.test.ts` (mock `react-native-audio-api` with a `RecordingNotificationManager` of `jest.fn`s; switch `Platform.OS` per test):

```ts
test('on Android the notice shows the app name, the state and the app icon', () => {
  showRecordingNotice(false);
  expect(mockShow).toHaveBeenCalledWith({ title: 'WhisprNotes', contentText: 'Recording…', paused: false, smallIconResourceName: 'ic_stat_whispr' });
  showRecordingNotice(true);
  expect(mockShow).toHaveBeenLastCalledWith(expect.objectContaining({ contentText: 'Paused', paused: true }));
});
test('on iOS nothing is called', () => { /* Platform.OS = 'ios' */ showRecordingNotice(false); hideRecordingNotice(); expect(mockShow).not.toHaveBeenCalled(); expect(mockHide).not.toHaveBeenCalled(); });
test('a notice that cannot be shown or hidden never throws', async () => {
  mockShow.mockRejectedValue(new Error('denied')); mockHide.mockRejectedValue(new Error('gone'));
  expect(() => { showRecordingNotice(false); hideRecordingNotice(); }).not.toThrow();
});
test('a library without the manager (older build) is tolerated', () => { /* mock exports no RecordingNotificationManager */ expect(() => showRecordingNotice(false)).not.toThrow(); });
test('the notification buttons reach the handlers, until unsubscribed', () => { /* capture addEventListener callbacks */ });
```

`recordingScreen.test.ts`: mock `../services/background/recordingNotice` and `../services/background/notificationPermission` with `jest.fn`s, then add:

```ts
describe('recording in the background', () => {
  test('starting shows the notice, pausing and resuming update it, stopping hides it', async () => { /* start → show(false); Pause → show(true); Resume → show(false); Stop → hide() */ });
  test('the notification pause button pauses the take like the Pause button', async () => { /* call captured handlers.pause() → button('Resume') is shown */ });
  test('a take that fails to start shows no notice', async () => { /* mockStart resolves { status: 'error' } → show not called */ });
});
```

- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement `recordingNotice.ts`** (Android only; optional chaining on the manager; every promise `.catch`ed with `console.warn`).
- [ ] **Step 4: Wire the record screen.** After `recorder.start()` succeeds inside `handleStartStreaming`: `void ensureNotificationPermission()` then `showRecordingNotice(false)`. In `handlePause` after the recorder paused: `showRecordingNotice(true)`. In `handleResume` after it resumed: `showRecordingNotice(false)`. In `handleStopStreaming` once the recorder has stopped, and in the unmount cleanup: `hideRecordingNotice()`. One effect registers `onRecordingNoticeAction` with handlers read through refs (`handlePause`, `handleResume`), like `interruptionHandlerRef`.
- [ ] **Step 5: Run** `yarn typecheck && yarn test`. Expected: PASS.
- [ ] **Step 6: Commit** `fix(android): keep recording when the app leaves the screen`.

---

### Task 6: Paperwork

**Files:**
- Modify: `README.md`, `content/legal/privacy.md`, `content/legal/data.md`, `content/legal/index.ts` (generated by `yarn legal`), `docs/store/listing.md`

- [ ] **Step 1: README.** Features: a "Keeps working in the background" bullet (Android in full; iOS: recording continues, the rest resumes when the app is reopened). Architecture: `modules/whispr-background/` and `services/background/`. Key decisions: why a local module and not `expo-notifications`; a background kill is not a crash; native changes need a new development build.
- [ ] **Step 2: Legal.** Privacy Policy and "What's stored": notifications are created on the phone, carry the note's title, and are never sent anywhere; the permission is optional. Run `yarn legal`.
- [ ] **Step 3: Store listing.** Android permissions and foreground service declarations: `microphone` (recording), `mediaProcessing` / `dataSync` (on-device transcription and summaries of the user's own recording, started by the user, shown with progress, stoppable), `POST_NOTIFICATIONS`, `WAKE_LOCK`; note that Play Console asks for a declaration and a short video for each foreground service type.
- [ ] **Step 4: Run** `yarn legal && git diff --stat content/legal/index.ts && yarn typecheck && yarn test`. Expected: `index.ts` regenerated, everything passes.
- [ ] **Step 5: Commit** `docs: background work, notifications and service declarations`.
