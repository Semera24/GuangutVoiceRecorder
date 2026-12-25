# Android Claude Capture Prototype Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans or superpowers:subagent-driven-development to implement this plan task-by-task.

**Goal:** Build a minimal Android APK that selects an installed audio app, captures its playback with user permission, and saves a test WAV on the A36.

**Architecture:** A single native Activity owns the app picker, MediaProjection consent, AudioRecord playback capture, and WAV writer. The prototype has no server dependency and stores files in the app's external files directory so the result can be retrieved from the phone.

**Tech Stack:** Android SDK platform APIs, Java, Gradle Android plugin, MediaProjection, AudioPlaybackCaptureConfiguration, AudioRecord, PCM WAV.

**Spec:** `docs/superpowers/specs/android-capture-prototype.md`

## Global Constraints

- Keep the Mac recorder unchanged.
- Request explicit MediaProjection consent for every recording session.
- Capture only the selected app UID where Android permits it.
- Never claim success when the saved recording is silent.

## Review Focus

- Permission denied must return to an idle state with an actionable message.
- Claude not installed must be visible as a clear state, not an empty picker.
- Source apps that disallow playback capture must produce a clear silence/failure message.
- Stop must close AudioRecord and produce a valid RIFF/WAVE file.
- The app must not crash when the selected app disappears during capture.

### Task 1: Android project and UI

**Files:**
- Create: `android/settings.gradle`
- Create: `android/build.gradle`
- Create: `android/gradle.properties`
- Create: `android/app/build.gradle`
- Create: `android/app/src/main/AndroidManifest.xml`
- Create: `android/app/src/main/res/values/strings.xml`
- Create: `android/app/src/main/res/values/styles.xml`
- Create: `android/app/src/main/java/com/werajeale/capture/MainActivity.java`

- [ ] Add the minimal Android project targeting the installed SDK.
- [ ] Add a picker showing installed Claude/audio apps and a Start/Stop interface.
- [ ] Build the empty app and verify an APK is produced.

### Task 2: Playback capture and WAV output

**Files:**
- Modify: `android/app/src/main/java/com/werajeale/capture/MainActivity.java`

- [ ] Request `MediaProjection` permission before capture.
- [ ] Build `AudioPlaybackCaptureConfiguration` for the selected app UID.
- [ ] Record PCM through `AudioRecord` on a background thread.
- [ ] Write a valid mono 48 kHz 16-bit WAV and update the UI with frames/peak status.
- [ ] Stop cleanly and reject silent recordings.

### Task 3: Build and handoff

- [ ] Build a debug APK with the available Android toolchain.
- [ ] If an ADB device is connected, install it; otherwise provide the exact APK and install command.
- [ ] Document A36 test steps and the Claude capture limitation.
