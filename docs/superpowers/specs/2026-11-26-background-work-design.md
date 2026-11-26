# Background work — Design

Date: 2026-11-26 · Branch: `feat/background-work` (cut from `main` at `d03e9b8`)

## Intent

A recording, and the work that follows it (the final transcript, the AI title, the summary),
must keep going after the user leaves the app or locks the phone, and the user must be told
when the note is ready. The same holds for an imported audio file and for a summary started by
hand.

**Why now.** Reading the code against the platform rules showed that leaving the app breaks
this work today:

- **Android, recording.** No foreground service is ever started
  (`RecordingNotificationManager.show` is never called), so Android silences the microphone or
  freezes the app once it is off screen. `docs/store/listing.md` already declares the
  microphone foreground service as if it were in use.
- **Android, after Save.** The queue (`services/ai/enhanceQueue.ts`) only runs while the
  process is alive. Without a foreground service the process is frozen or killed in the
  background.
- **Both platforms, after a kill.** A job the OS killed is treated as a job that crashed the
  app (`services/ai/jobState.ts`): the second run uses `safeMode` and loses word timings, and
  the third kill marks the transcript failed.
- **iOS, after Save.** The app is suspended within seconds.

## Goals

1. **Android, recording** continues with the app in the background or the screen locked, under
   a `microphone` foreground service with an ongoing notification that can pause and resume.
2. **Android, processing** (queue jobs and hand-started summaries) continues in the background
   under its own foreground service, with an ongoing notification showing what is happening and
   how far along it is.
3. **"Note ready"**: a local notification when a note's work ends while the app is not on
   screen. Tapping it opens the note. A failed transcript says so instead.
4. **A background kill is not a crash**: a job the OS stopped while the app was in the
   background is retried with no penalty.
5. **iOS**: about 30 seconds of grace after leaving the app, and a job that fails while the app
   is in the background is retried when the user comes back instead of being marked failed.
6. **Honest paperwork**: README, Privacy Policy, "What's stored" and the store listing describe
   the new notifications, permissions and service types.

## Non-goals

- Long background processing on iOS (`BGContinuedProcessingTask`, CPU fallback for Whisper).
  A later round, once it can be tested on an iPhone.
- Notifications on iOS.
- Recovering a recording that was never saved, loading one model at a time, and the
  cancel-then-retranscribe race. Known defects, separate work.
- Work continuing after the user swipes the app away. The service stops with the task; the
  queue resumes at the next launch with no penalty.
- The live preview updating while the app is in the background. It may stall and catch up.
- In-app notification settings. Android's per-channel settings already give that control.

## Anti-goals (failure even if it "works")

- Any SDK that can phone home. `expo-notifications` depends on Firebase Messaging on Android,
  so it is not used.
- A misdeclared service type, such as keeping the audio library's `microphone` /
  `mediaPlayback` service alive to cover transcription.
- A service or notification that outlives the work (battery drain, a stuck notification).
- A crash or a broken screen when the native module is missing: a development build made
  before this change, Jest, the web. Everything degrades to "no background help".
- A transcript marked failed because the OS suspended or killed the app.
- Any network use. Notifications are local only.

## Constraints

- Expo SDK 57, React Native 0.86, new architecture. `ios/` and `android/` are generated, so
  native code lives in a local Expo module under `modules/` (autolinked from `./modules` by
  default) and in config, never in the generated folders.
- This machine has no Android SDK and no Xcode. Native code cannot be built here. The Kotlin
  that does not touch the Expo module API is type-checked against the real Android, AndroidX
  and React Native jars; the rest is modelled on the official module template. The real proof
  is an EAS build on a phone.
- Android rules that shape the design:
  - A foreground service can only be started while the app is visible (Android 12+).
  - `dataSync` and `mediaProcessing` services are limited to 6 hours in 24, and the system
    calls `onTimeout` when the limit is reached (Android 15+).
  - Posting notifications needs a runtime permission (Android 13+). A foreground service runs
    without it; its notification is just not shown.
  - React Native stops JavaScript timers when the activity is paused unless a headless task is
    active (`JavaTimerManager.onHostPause`).
  - A foreground service does not keep the CPU awake with the screen off; a wake lock does.
- Every interface string exists in all 20 locales (`yarn typecheck` and the locale tests
  enforce it).
- Commits stay local on the feature branch. Nothing is pushed.

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| A | **JavaScript only**: show the audio library's recording notification, which starts its `microphone` service. | Fixes Android recording and nothing else. Stretching that service over transcription would misdeclare its type. |
| B | **Third-party packages**: `react-native-background-actions` for the service, `expo-notifications` for "note ready". | No native code to write. But the first is a generic service with no progress or completion notification, and the second brings Firebase Messaging into the Android build, against the app's no-SDK promise. |
| C | **A small local Expo module** (`modules/whispr-background`) plus approach A for recording. **Chosen.** | About 300 lines of Kotlin and 50 of Swift to own, unverifiable here beyond a type-check. In return: the exact service type, a wake lock, live timers, both notifications, and no dependency at all. |

The user approved C with "Android in full, iOS grace only" on 2026-11-26.

## Design

### 1. Native module `modules/whispr-background` (name `WhisprBackground`)

JavaScript surface (`modules/whispr-background/index.ts`), every call a no-op returning a safe
value when the native module is absent:

```ts
interface WorkContent {
  title: string;            // the note's title
  text: string;             // "Transcribing 42%", "Reading your transcript…"
  progress: number | null;  // 0..1, null for an indeterminate bar
  url: string | null;       // opened when the notification is tapped
  channelName: string;      // localized, shown in Android's settings
}
startWork(content): Promise<boolean>   // false when refused or unavailable
updateWork(content): Promise<void>
stopWork(): Promise<void>
notify({ id, title, body, url, channelName }): Promise<void>
addWorkStoppedListener(listener): { remove(): void }   // Android: time limit reached
```

**Android**

- `ProcessingService`: a foreground service declared with
  `foregroundServiceType="dataSync|mediaProcessing"` and `stopWithTask="true"`. It starts in
  the foreground as `mediaProcessing` on Android 15+ and `dataSync` on Android 10–14, holds a
  partial wake lock while it runs, and stops itself in `onTimeout`.
- Starting is guarded: `startForegroundService` can be refused when the app is not visible;
  the module catches that and resolves `false`. A stop that arrives before the service has
  started is remembered and applied in `onStartCommand`, after the mandatory
  `startForeground` call.
- A headless task (`WhisprBackgroundWork`) is started with the service and finished with it,
  so JavaScript timers keep firing while the activity is paused.
- Notifications: an ongoing, silent, low-importance progress notification on the
  "processing" channel; an auto-cancelling default-importance notification on the "ready"
  channel. Both open a `whisprnotes://` link in the app.
- Manifest (merged from the module): `POST_NOTIFICATIONS`, `WAKE_LOCK`, `FOREGROUND_SERVICE`,
  `FOREGROUND_SERVICE_DATA_SYNC`, `FOREGROUND_SERVICE_MEDIA_PROCESSING`, and the service.
- A monochrome status-bar icon ships in the module's resources and is also used for the
  recording notification.

**iOS**

- `startWork` begins a `UIApplication` background task, `stopWork` ends it, and the expiration
  handler ends it. `updateWork` and `notify` do nothing.

### 2. Recording (Android): `services/background/recordingNotice.ts`

Wraps the audio library's `RecordingNotificationManager`. The record screen calls it:

- after `recorder.start()` succeeds: `show` (this starts the library's `microphone` service);
- on pause and resume: `show` again with `paused` flipped;
- on stop, and when the session unmounts: `hide`.

The notification's pause/resume button only emits an event, so the screen listens for it and
runs the same handlers as its own buttons. Failures are logged and never block recording.

### 3. Notification permission

Asked once, through the audio library's `requestNotificationPermissions`, the first time it is
needed while the app is on screen: when a recording starts, or when processing first begins.
A new setting, `notificationsAsked`, records that the question was put, because Android cannot
tell "never asked" from "don't ask again". The flag survives "Delete all data". Nothing else
depends on the answer.

### 4. The keeper: `services/background/keeper.ts`

One place decides whether the processing service should be running.

- **Busy notes** = notes with a pending or running queue job, plus notes whose summarizer
  state is not idle (this covers summaries, titles and answers started by hand).
- The service is **on while the busy set is not empty**, so it is already running when the
  user leaves. If starting is refused, the keeper tries again the next time the app becomes
  active or the busy set changes.
- **Notification content** comes from a pure function (`services/background/status.ts`): the
  note being worked on, then a line built from the transcription progress
  (`progressStore`) or the summary phase (`summarizer`), reusing the strings the note screen
  already shows. It is sent only when the title, the line or the whole percent changes.
- **Settled notes**: a note that leaves the busy set has finished. If the app is not active,
  the keeper posts "Your note is ready" with the note's title, or the existing "The transcript
  couldn't be finished." when the note's transcription failed. A note that no longer exists
  is skipped.
- When the service reports that it hit Android's time limit, the keeper marks it stopped and
  stops asking for it until the app is active again.

The queue gains a small observable for this: `getQueueSnapshot()` and
`subscribeQueue(listener)`, giving the running job and the ids of notes with pending or
running jobs. It is emitted whenever a job is queued, started, finished or cancelled.

### 5. A background kill is not a crash: `services/background/lifecycle.ts`

- On every change of `AppState` to `active` or `background`, the state is written to the
  `meta` table with a synchronous SQLite call, so it lands before the process can be frozen.
- At launch the last value is read before the queue recovers its jobs.
  `recoverJobs(jobs, { diedInBackground })` then returns a job that was `running` to `pending`
  with its attempt handed back, so neither `safeMode` nor the three-strikes limit applies.
  A death in the foreground is counted exactly as before.

### 6. iOS: fail later, not now

When a job throws while the app is not active on iOS (GPU work is refused in the
background), the queue puts it back to `pending` without counting the attempt, does not
blacklist the engine, and stops pumping until the app is active again. On Android the
existing failure handling is unchanged.

### 7. Strings

Four new keys in all 20 locales: the recording notification's line, the "note ready" title,
and the two channel names. Everything else reuses existing strings.

### 8. Paperwork

- `README.md`: features, architecture, key decisions.
- `content/legal/privacy.md`, `content/legal/data.md` (then `yarn legal`): local
  notifications, why the permission is asked, nothing leaves the phone.
- `docs/store/listing.md`: the `mediaProcessing` and `dataSync` foreground service
  declarations, the notification permission, and the Play Console declaration this needs.

## Testing

- **Unit (Jest), written first:** job recovery with and without a background death; the iOS
  deferral rule; notification content for every phase; settled-note detection; the settings
  flag; the queue snapshot. All twenty locales are covered by the existing locale tests.
- **Static:** `yarn typecheck`; the service and notification Kotlin type-checked against the
  real jars; the Swift file parsed.
- **Not possible here, left to a device:** that the services start, survive the screen being
  locked, and stop; that both notifications appear and open the note; the iOS grace period.
  The hand-over lists these as a checklist.

## Left to the builder

- Exact wording of the four strings in each language.
- How often the progress notification is refreshed, within "only when something visible
  changes".
- The shape of the status-bar icon.
