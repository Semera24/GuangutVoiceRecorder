# Weraje Ale Android capture prototype

This prototype tests the important part of the Android workflow: capturing Claude's app audio while Claude speaks.

## Install on the Galaxy A36

1. Enable **Developer options** and **USB debugging** on the A36.
2. Connect the phone to the Mac and accept the USB debugging prompt.
3. From the project folder, run:

```sh
/opt/homebrew/share/android-commandlinetools/platform-tools/adb install -r android/build/weraje-capture-debug.apk
```

4. Open **Weraje Ale Capture** on the phone.
5. Select **Claude**, tap **Start capture**, and approve the Android screen/audio capture prompt.
6. Switch to Claude, start its voice/read-aloud playback, then return to Weraje Ale Capture and tap **Stop capture**.

The prototype writes a WAV file in the app's private Music folder. To copy the latest test file back to the Mac:

```sh
/opt/homebrew/share/android-commandlinetools/platform-tools/adb shell ls -t /sdcard/Android/data/com.werajeale.capture/files/Music/
/opt/homebrew/share/android-commandlinetools/platform-tools/adb pull /sdcard/Android/data/com.werajeale.capture/files/Music/<filename>.wav .
```

If the status says Claude audio was silent or blocked, Android or Claude is not allowing playback capture. That result is useful: the next version will use the compatible capture path or fall back to microphone capture.

This is a capture proof-of-concept, not yet the complete 2,798-name batch/export UI. Once the A36 test produces a non-silent WAV, the next step is to bring the existing names, amounts, queue, 3-second gaps, and per-item export workflow into the Android app.
