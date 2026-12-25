# Android Claude Capture Prototype

## Goal

Create a sideloadable Android prototype for the Samsung A36 that lists installed audio apps, lets the user choose Claude, requests Android playback-capture permission, records Claude's internal audio, and saves a WAV file locally.

## Scope

- Native Android app under `android/`, separate from the Mac/browser recorder.
- Kotlin/Java-free minimal UI is acceptable; use Java and Android platform APIs to keep the prototype dependency-light.
- Target Android 10+ playback capture and compile against the installed Android SDK.
- Show detected apps with audio-capable package labels, prioritizing Claude.
- Use `MediaProjection` consent and `AudioPlaybackCaptureConfiguration.addMatchingUid` for the selected app.
- Record mono 48 kHz PCM WAV until the user presses Stop.
- Show clear errors for permission denial, unsupported capture, silence, and missing Claude.

## Known limitation

Android playback capture only receives audio when the source app's usage and capture policy permit it. Claude may return silence even after permission; the prototype must report that honestly and provide a WAV file only when audio is detected.

## Non-goals

- Porting the complete 2,798-item list, splitting, review, or MP3 export in this first prototype.
- Publishing to Google Play.
- Bypassing Android or Claude capture restrictions.
