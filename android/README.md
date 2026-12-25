# Weraje Ale Capture (Android)

Records the Claude app's voice on the phone (Android 10+; tested on Android 14 emulator and a Samsung A36 on Android 17),
saves a WAV in **Music/Weraje Ale**, and shares it to the computer recorder (AI batch → open a file), which splits it into names.

## Build and install

```sh
cd android
./gradlew assembleDebug          # Gradle 9.5 + Android Gradle Plugin 9.3.1, JDK 17+
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

An APK built on another computer has a different debug key: uninstall the old app first (`adb uninstall com.werajeale.capture`).

## Use

1. In Claude, send the name list (the recorder's AI batch prompt). Don't let it read yet.
2. In Weraje Ale Capture pick **Claude app**, tap the red button, choose **Start now** in the Android box.
3. Go to Claude and tap the **read aloud** (speaker) button under the reply.
4. Stop from the notification, or it stops by itself 6 s after the last word.
5. **Share** the recording to the computer.

Modes: **Claude app** (only Claude's sound), **All sound** (every app except this one), **Microphone** (Claude plays on the speaker).

## How it works / limits

- Android playback capture (`MediaProjection` + `AudioPlaybackCaptureConfiguration`) in a foreground service of type
  `mediaProjection|microphone` - Android 14+ refuses MediaProjection outside such a service (that is why the first prototype failed).
- Android only lets apps capture sound of kind *media*, *game* or *unknown*. **Claude's live voice mode plays as call audio**
  (like a phone call), which no app can capture. Read aloud may use media. The screen shows "Playing on the phone: ..." so you can see the kind.
- If a recording is silent, the app says why and saves nothing.
