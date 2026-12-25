package com.werajeale.capture;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.drawable.Icon;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioPlaybackCaptureConfiguration;
import android.media.AudioPlaybackConfiguration;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.Process;
import android.provider.MediaStore;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.TreeSet;

/**
 * Records another app's sound (Android playback capture) or the microphone.
 * Android 14+ only allows MediaProjection inside a foreground service of type mediaProjection,
 * started BEFORE getMediaProjection() is called - that is why this is a service and not the activity.
 */
public final class CaptureService extends Service {
    public static final String ACTION_START = "com.werajeale.capture.START";
    public static final String ACTION_STOP = "com.werajeale.capture.STOP";
    public static final String EXTRA_RESULT_CODE = "resultCode";
    public static final String EXTRA_DATA = "data";
    public static final String EXTRA_MODE = "mode";
    public static final String EXTRA_UID = "uid";
    public static final String EXTRA_LABEL = "label";
    public static final String EXTRA_AUTOSTOP = "autoStopSec";
    public static final String EXTRA_BACKUP = "micBackup";

    public static final int MODE_APP = 0;
    public static final int MODE_ALL = 1;
    public static final int MODE_MIC = 2;

    static final int RATE = 48000;
    static final int HEARD_PEAK = 700;      // about -33 dBFS: real speech
    static final int QUIET_PEAK = 250;      // below this counts as quiet
    static final int SILENT_FILE_PEAK = 60; // whole file below this = nothing came through
    static final int MAX_SECONDS = 15 * 60;

    private static final String CHANNEL = "capture";
    private static final int NOTE_ID = 7;

    public interface Listener {
        void onLevel(double seconds, int peakNow, boolean heard);
        void onUsages(String playingNow);
        void onSources(boolean internalOk, boolean micOk, boolean micOn);
        void onDone(Result result);
    }

    public static final class Result {
        public final boolean ok;
        public final String message;
        public final Uri uri;
        Result(boolean ok, String message, Uri uri) { this.ok = ok; this.message = message; this.uri = uri; }
    }

    static volatile Listener listener;
    static volatile boolean running;
    static volatile Result lastResult;
    static volatile String lastPlaying = "";

    private final Handler main = new Handler(Looper.getMainLooper());
    private volatile boolean recording;
    private MediaProjection projection;
    private AudioRecord record;
    private AudioRecord backup; // microphone copy, kept only if the internal sound stays silent
    private AudioManager audioManager;
    private final Set<Integer> usagesSeen = new TreeSet<>();
    private AudioManager.AudioPlaybackCallback playbackCallback;

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) { stopSelf(); return START_NOT_STICKY; }
        if (ACTION_STOP.equals(intent.getAction())) { recording = false; return START_NOT_STICKY; }
        if (running) return START_NOT_STICKY;
        running = true;
        lastResult = null;
        lastPlaying = "";

        final int mode = intent.getIntExtra(EXTRA_MODE, MODE_APP);
        final String label = intent.getStringExtra(EXTRA_LABEL);
        final int autoStop = intent.getIntExtra(EXTRA_AUTOSTOP, 6);
        try {
            goForeground(mode, label);
            record = buildRecord(intent, mode);
            if (mode != MODE_MIC && intent.getBooleanExtra(EXTRA_BACKUP, true)) backup = buildMic();
        } catch (Exception e) {
            finish(new Result(false, "Could not start: " + e.getMessage(), null));
            return START_NOT_STICKY;
        }
        watchPlayback();
        recording = true;
        Thread t = new Thread(() -> loop(autoStop), "weraje-capture");
        t.start();
        return START_NOT_STICKY;
    }

    private void goForeground(int mode, String label) {
        NotificationManager nm = getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel(CHANNEL, "Recording", NotificationManager.IMPORTANCE_LOW));
        PendingIntent stop = PendingIntent.getService(this, 1, new Intent(this, CaptureService.class).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE);
        PendingIntent open = PendingIntent.getActivity(this, 2, new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE);
        String what = mode == MODE_MIC ? "the microphone" : mode == MODE_ALL ? "all app sound" : (label == null ? "the app" : label);
        Notification n = new Notification.Builder(this, CHANNEL)
                .setSmallIcon(android.R.drawable.ic_btn_speak_now)
                .setContentTitle("Weraje Ale is recording " + what)
                .setContentText("Let Claude read the list, then tap Stop.")
                .setOngoing(true)
                .setContentIntent(open)
                .addAction(new Notification.Action.Builder(Icon.createWithResource(this, android.R.drawable.ic_media_pause), "Stop", stop).build())
                .build();
        int type = ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
        if (mode != MODE_MIC) type |= ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION;
        startForeground(NOTE_ID, n, type);
    }

    private AudioRecord buildRecord(Intent intent, int mode) throws IOException {
        AudioFormat fmt = new AudioFormat.Builder()
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setSampleRate(RATE)
                .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                .build();
        int min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        AudioRecord.Builder b = new AudioRecord.Builder().setAudioFormat(fmt).setBufferSizeInBytes(Math.max(min * 4, RATE));
        if (mode == MODE_MIC) {
            AudioManager am = getSystemService(AudioManager.class);
            boolean unprocessed = "true".equals(am.getProperty(AudioManager.PROPERTY_SUPPORT_AUDIO_SOURCE_UNPROCESSED));
            b.setAudioSource(unprocessed ? MediaRecorder.AudioSource.UNPROCESSED : MediaRecorder.AudioSource.VOICE_RECOGNITION);
        } else {
            int resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, 0);
            Intent data = Build.VERSION.SDK_INT >= 33 ? intent.getParcelableExtra(EXTRA_DATA, Intent.class) : intent.getParcelableExtra(EXTRA_DATA);
            if (data == null) throw new IOException("no screen-capture permission");
            MediaProjectionManager mpm = getSystemService(MediaProjectionManager.class);
            projection = mpm.getMediaProjection(resultCode, data);
            if (projection == null) throw new IOException("Android refused the capture permission");
            projection.registerCallback(new MediaProjection.Callback() {
                @Override public void onStop() { recording = false; }
            }, main);
            // Android allows only these three kinds of sound to be captured.
            AudioPlaybackCaptureConfiguration.Builder cb = new AudioPlaybackCaptureConfiguration.Builder(projection)
                    .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                    .addMatchingUsage(AudioAttributes.USAGE_GAME)
                    .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN);
            if (mode == MODE_APP) cb.addMatchingUid(intent.getIntExtra(EXTRA_UID, -1));
            else cb.excludeUid(Process.myUid());
            b.setAudioPlaybackCaptureConfig(cb.build());
        }
        AudioRecord r = b.build();
        if (r.getState() != AudioRecord.STATE_INITIALIZED) {
            r.release();
            throw new IOException("the recorder could not start (is the microphone permission on?)");
        }
        return r;
    }

    /** Microphone recorder for the backup copy; null if the phone refuses a second recorder. */
    private AudioRecord buildMic() {
        try {
            AudioFormat fmt = new AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT).setSampleRate(RATE).setChannelMask(AudioFormat.CHANNEL_IN_MONO).build();
            int min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
            AudioManager am = getSystemService(AudioManager.class);
            boolean unprocessed = "true".equals(am.getProperty(AudioManager.PROPERTY_SUPPORT_AUDIO_SOURCE_UNPROCESSED));
            AudioRecord r = new AudioRecord.Builder().setAudioFormat(fmt).setBufferSizeInBytes(Math.max(min * 4, RATE))
                    .setAudioSource(unprocessed ? MediaRecorder.AudioSource.UNPROCESSED : MediaRecorder.AudioSource.VOICE_RECOGNITION).build();
            if (r.getState() != AudioRecord.STATE_INITIALIZED) { r.release(); return null; }
            return r;
        } catch (Exception e) {
            return null;
        }
    }

    /** Which kinds of sound are playing on the phone - tells us if Claude uses a kind Android won't let us record. */
    private void watchPlayback() {
        audioManager = getSystemService(AudioManager.class);
        playbackCallback = new AudioManager.AudioPlaybackCallback() {
            @Override public void onPlaybackConfigChanged(List<AudioPlaybackConfiguration> configs) { notePlaying(configs); }
        };
        audioManager.registerAudioPlaybackCallback(playbackCallback, main);
        notePlaying(audioManager.getActivePlaybackConfigurations());
    }

    private void notePlaying(List<AudioPlaybackConfiguration> configs) {
        StringBuilder now = new StringBuilder();
        for (AudioPlaybackConfiguration c : configs) {
            int u = c.getAudioAttributes().getUsage();
            synchronized (usagesSeen) { usagesSeen.add(u); }
            if (now.length() > 0) now.append(", ");
            now.append(usageName(u));
        }
        lastPlaying = now.length() == 0 ? "nothing" : now.toString();
        Listener l = listener;
        if (l != null) l.onUsages(lastPlaying);
    }

    static String usageName(int u) {
        switch (u) {
            case AudioAttributes.USAGE_MEDIA: return "media (recordable)";
            case AudioAttributes.USAGE_GAME: return "game (recordable)";
            case AudioAttributes.USAGE_UNKNOWN: return "unknown (recordable)";
            case AudioAttributes.USAGE_VOICE_COMMUNICATION: return "call audio (NOT recordable)";
            case AudioAttributes.USAGE_ASSISTANT: return "assistant (NOT recordable)";
            case AudioAttributes.USAGE_ASSISTANCE_ACCESSIBILITY: return "accessibility (NOT recordable)";
            case AudioAttributes.USAGE_NOTIFICATION: return "notification";
            case AudioAttributes.USAGE_ASSISTANCE_SONIFICATION: return "system sounds";
            case AudioAttributes.USAGE_ALARM: return "alarm";
            default: return "other (" + u + ")";
        }
    }

    private void loop(int autoStopSec) {
        File tmp = new File(getCacheDir(), "capture.wav");
        File tmpMic = new File(getCacheDir(), "capture-mic.wav");
        long frames = 0, micFrames = 0;
        int peakAll = 0, micPeakAll = 0;
        boolean heard = false;
        long quiet = 0;
        FileOutputStream micOut = null;
        try (FileOutputStream out = new FileOutputStream(tmp)) {
            out.write(wavHeader(0));
            short[] buf = new short[RATE / 10];
            short[] mbuf = new short[RATE / 10];
            byte[] bytes = new byte[buf.length * 2];
            record.startRecording();
            if (backup != null) {
                try {
                    backup.startRecording();
                    micOut = new FileOutputStream(tmpMic);
                    micOut.write(wavHeader(0));
                } catch (Exception e) {
                    backup.release();
                    backup = null;
                }
            }
            while (recording) {
                int n = record.read(buf, 0, buf.length, AudioRecord.READ_BLOCKING);
                if (n < 0) throw new IOException("read error " + n);
                int peak = writeBlock(out, buf, n, bytes);
                frames += n;
                int mpeak = 0;
                if (backup != null) {
                    int m = backup.read(mbuf, 0, mbuf.length, AudioRecord.READ_NON_BLOCKING);
                    if (m > 0) { mpeak = writeBlock(micOut, mbuf, m, bytes); micFrames += m; }
                }
                if (n == 0) continue;
                if (peak > peakAll) peakAll = peak;
                if (mpeak > micPeakAll) micPeakAll = mpeak;
                // Decide "heard" from the internal sound; if that stays silent, from the microphone.
                int best = peakAll >= SILENT_FILE_PEAK ? peak : Math.max(peak, mpeak);
                if (best >= HEARD_PEAK) heard = true;
                quiet = best < QUIET_PEAK ? quiet + n : 0;
                final double secs = frames / (double) RATE;
                final int p = best;
                final boolean h = heard;
                final boolean internalOk = peakAll >= SILENT_FILE_PEAK;
                final boolean micOk = micPeakAll >= HEARD_PEAK;
                if (listener != null) main.post(() -> { Listener l2 = listener; if (l2 != null) { l2.onLevel(secs, p, h); l2.onSources(internalOk, micOk, backup != null); } });
                if (autoStopSec > 0 && heard && quiet >= (long) autoStopSec * RATE) break;
                if (frames >= (long) MAX_SECONDS * RATE) break;
            }
        } catch (Exception e) {
            closeQuietly(micOut);
            cleanup();
            tmp.delete();
            tmpMic.delete();
            finish(new Result(false, "Recording failed: " + e.getMessage(), null));
            return;
        }
        closeQuietly(micOut);
        cleanup();
        try {
            patchWav(tmp, frames);
            if (peakAll >= SILENT_FILE_PEAK) {
                tmpMic.delete();
                Uri uri = publish(tmp, "");
                finish(new Result(true, "Saved " + secsText(frames) + " of Claude's sound, recorded directly (volume doesn't matter)." + (heard ? "" : " It was very quiet - check it."), uri));
                return;
            }
            tmp.delete();
            if (micFrames > 0 && micPeakAll >= SILENT_FILE_PEAK) {
                patchWav(tmpMic, micFrames);
                Uri uri = publish(tmpMic, "-mic");
                finish(new Result(true, "Claude's sound couldn't be recorded directly, so the MICROPHONE copy was saved (" + secsText(micFrames)
                        + "). For a cleaner copy: medium volume, quiet room, or use Claude's read aloud.", uri));
                return;
            }
            tmpMic.delete();
            finish(new Result(false, silentReason(), null));
        } catch (Exception e) {
            finish(new Result(false, "Could not save: " + e.getMessage(), null));
        }
    }

    private static int writeBlock(FileOutputStream out, short[] buf, int n, byte[] bytes) throws IOException {
        int peak = 0;
        for (int i = 0; i < n; i++) {
            int s = buf[i];
            int a = s < 0 ? -s : s;
            if (a > peak) peak = a;
            bytes[2 * i] = (byte) s;
            bytes[2 * i + 1] = (byte) (s >> 8);
        }
        if (n > 0) out.write(bytes, 0, n * 2);
        return peak;
    }

    private static void closeQuietly(FileOutputStream f) { if (f != null) try { f.close(); } catch (IOException ignored) { } }

    private static String secsText(long frames) { return String.format(Locale.US, "%.1f s", frames / (double) RATE); }

    private String silentReason() {
        boolean blockedKind;
        synchronized (usagesSeen) {
            blockedKind = usagesSeen.contains(AudioAttributes.USAGE_VOICE_COMMUNICATION) || usagesSeen.contains(AudioAttributes.USAGE_ASSISTANT)
                    || usagesSeen.contains(AudioAttributes.USAGE_ASSISTANCE_ACCESSIBILITY);
        }
        if (blockedKind) {
            return "Nothing was recorded. Claude played its voice as call/assistant sound, which Android never lets another app record. "
                    + "Use Claude's read-aloud (speaker button under a reply) instead of voice mode, or switch to Microphone.";
        }
        return "Nothing was recorded. Either nothing played, or Claude blocks other apps from recording its sound. "
                + "Try All sound, then Microphone (play Claude on the speaker, phone in a quiet room).";
    }

    private void cleanup() {
        recording = false;
        if (record != null) {
            try { record.stop(); } catch (Exception ignored) { }
            record.release();
            record = null;
        }
        if (backup != null) {
            try { backup.stop(); } catch (Exception ignored) { }
            backup.release();
            backup = null;
        }
        if (projection != null) { projection.stop(); projection = null; }
        if (audioManager != null && playbackCallback != null) {
            final AudioManager am = audioManager;
            final AudioManager.AudioPlaybackCallback cb = playbackCallback;
            main.post(() -> am.unregisterAudioPlaybackCallback(cb));
            playbackCallback = null;
        }
    }

    private void finish(Result r) {
        cleanup();
        lastResult = r;
        running = false;
        main.post(() -> {
            Listener l = listener;
            if (l != null) l.onDone(r);
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf();
        });
    }

    @Override public void onDestroy() {
        recording = false;
        super.onDestroy();
    }

    private Uri publish(File source, String suffix) throws IOException {
        String name = "weraje-" + new SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(new Date()) + suffix + ".wav";
        ContentResolver resolver = getContentResolver();
        ContentValues v = new ContentValues();
        v.put(MediaStore.Audio.Media.DISPLAY_NAME, name);
        v.put(MediaStore.Audio.Media.MIME_TYPE, "audio/wav");
        v.put(MediaStore.Audio.Media.RELATIVE_PATH, Environment.DIRECTORY_MUSIC + "/Weraje Ale");
        v.put(MediaStore.Audio.Media.IS_PENDING, 1);
        Uri uri = resolver.insert(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, v);
        if (uri == null) throw new IOException("could not create the file in Music");
        try {
            try (FileInputStream in = new FileInputStream(source); OutputStream out = resolver.openOutputStream(uri)) {
                if (out == null) throw new IOException("could not open the Music file");
                byte[] b = new byte[64 * 1024];
                int c;
                while ((c = in.read(b)) != -1) out.write(b, 0, c);
            }
            ContentValues done = new ContentValues();
            done.put(MediaStore.Audio.Media.IS_PENDING, 0);
            resolver.update(uri, done, null, null);
            source.delete();
            return uri;
        } catch (IOException e) {
            resolver.delete(uri, null, null);
            throw e;
        }
    }

    static byte[] wavHeader(long frames) {
        long data = frames * 2;
        byte[] h = new byte[44];
        putAscii(h, 0, "RIFF"); putInt(h, 4, (int) (36 + data)); putAscii(h, 8, "WAVE");
        putAscii(h, 12, "fmt "); putInt(h, 16, 16); putShort(h, 20, 1); putShort(h, 22, 1);
        putInt(h, 24, RATE); putInt(h, 28, RATE * 2); putShort(h, 32, 2); putShort(h, 34, 16);
        putAscii(h, 36, "data"); putInt(h, 40, (int) data);
        return h;
    }

    private static void patchWav(File f, long frames) throws IOException {
        try (RandomAccessFile raf = new RandomAccessFile(f, "rw")) {
            raf.seek(0);
            raf.write(wavHeader(frames));
        }
    }

    private static void putAscii(byte[] b, int o, String s) { for (int i = 0; i < 4; i++) b[o + i] = (byte) s.charAt(i); }
    private static void putInt(byte[] b, int o, int v) { b[o] = (byte) v; b[o + 1] = (byte) (v >> 8); b[o + 2] = (byte) (v >> 16); b[o + 3] = (byte) (v >> 24); }
    private static void putShort(byte[] b, int o, int v) { b[o] = (byte) v; b[o + 1] = (byte) (v >> 8); }
}
