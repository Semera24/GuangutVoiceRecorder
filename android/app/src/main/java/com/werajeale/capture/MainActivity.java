package com.werajeale.capture;

import android.Manifest;
import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioPlaybackCaptureConfiguration;
import android.media.AudioRecord;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.view.Gravity;
import android.view.View;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.Spinner;
import android.widget.TextView;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;

public final class MainActivity extends Activity {
    private static final int REQUEST_CAPTURE = 501;
    private static final int REQUEST_MIC = 502;
    private static final int SAMPLE_RATE = 48000;
    private static final int CHANNEL_MASK = AudioFormat.CHANNEL_IN_MONO;
    private static final int ENCODING = AudioFormat.ENCODING_PCM_16BIT;

    private final List<AppChoice> choices = new ArrayList<>();
    private Spinner appPicker;
    private Button startButton;
    private TextView status;
    private volatile boolean recording;
    private Thread worker;
    private MediaProjection projection;
    private AudioRecord audioRecord;
    private File outputFile;

    @Override public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        buildUi();
        loadApps();
    }

    private void buildUi() {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(32, 28, 32, 28);

        TextView title = new TextView(this);
        title.setText("Weraje Ale\nAndroid capture test");
        title.setTextSize(25);
        title.setGravity(Gravity.CENTER_HORIZONTAL);
        root.addView(title, new LinearLayout.LayoutParams(-1, -2));

        TextView help = new TextView(this);
        help.setText("1. Choose Claude\n2. Tap Start capture and allow permission\n3. Switch to Claude and make it speak\n4. Return here and tap Stop capture\n\nSaved recordings appear in My Files → Internal storage → Music → Weraje Ale.");
        help.setTextSize(16);
        help.setPadding(0, 28, 0, 20);
        root.addView(help, new LinearLayout.LayoutParams(-1, -2));

        appPicker = new Spinner(this);
        root.addView(appPicker, new LinearLayout.LayoutParams(-1, -2));

        startButton = new Button(this);
        startButton.setText("Start capture");
        startButton.setOnClickListener(v -> startOrStop());
        root.addView(startButton, new LinearLayout.LayoutParams(-1, -2));

        status = new TextView(this);
        status.setTextSize(15);
        status.setPadding(0, 24, 0, 0);
        root.addView(status, new LinearLayout.LayoutParams(-1, -2));
        setContentView(root);
    }

    private void loadApps() {
        choices.clear();
        PackageManager pm = getPackageManager();
        List<ApplicationInfo> apps = pm.getInstalledApplications(PackageManager.GET_META_DATA);
        for (ApplicationInfo info : apps) {
            if (info.packageName.equals(getPackageName()) || pm.getLaunchIntentForPackage(info.packageName) == null) continue;
            String label = String.valueOf(info.loadLabel(pm));
            String hay = (label + " " + info.packageName).toLowerCase();
            if (hay.contains("claude") || hay.contains("chrome") || hay.contains("browser") || hay.contains("gemini")) {
                choices.add(new AppChoice(label + "\n" + info.packageName, info.packageName, info.uid));
            }
        }
        Collections.sort(choices, Comparator.comparing(a -> !a.label.toLowerCase().contains("claude")));
        if (choices.isEmpty()) statusText("No Claude/browser app was found. Install Claude, then reopen this screen.");
        List<String> labels = new ArrayList<>();
        for (AppChoice c : choices) labels.add(c.label);
        if (labels.isEmpty()) labels.add("No compatible app found");
        appPicker.setAdapter(new ArrayAdapter<>(this, android.R.layout.simple_spinner_dropdown_item, labels));
    }

    private void startOrStop() {
        if (recording) { stopCapture("Stopped by user."); return; }
        if (choices.isEmpty()) { statusText("No selectable app found."); return; }
        if (android.os.Build.VERSION.SDK_INT >= 23 && checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQUEST_MIC);
            return;
        }
        MediaProjectionManager manager = (MediaProjectionManager) getSystemService(MEDIA_PROJECTION_SERVICE);
        startActivityForResult(manager.createScreenCaptureIntent(), REQUEST_CAPTURE);
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQUEST_CAPTURE) return;
        if (resultCode != RESULT_OK || data == null) { statusText("Audio capture permission was cancelled."); return; }
        MediaProjectionManager manager = (MediaProjectionManager) getSystemService(MEDIA_PROJECTION_SERVICE);
        projection = manager.getMediaProjection(resultCode, data);
        beginCapture();
    }

    private void beginCapture() {
        AppChoice selected = choices.get(appPicker.getSelectedItemPosition());
        try {
            AudioPlaybackCaptureConfiguration config = new AudioPlaybackCaptureConfiguration.Builder(projection)
                    .addMatchingUid(selected.uid)
                    .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                    .build();
            AudioFormat format = new AudioFormat.Builder().setEncoding(ENCODING).setSampleRate(SAMPLE_RATE).setChannelMask(CHANNEL_MASK).build();
            int min = AudioRecord.getMinBufferSize(SAMPLE_RATE, CHANNEL_MASK, ENCODING);
            audioRecord = new AudioRecord.Builder().setAudioFormat(format).setBufferSizeInBytes(Math.max(min * 2, SAMPLE_RATE / 2))
                    .setAudioPlaybackCaptureConfig(config).build();
            if (audioRecord.getState() != AudioRecord.STATE_INITIALIZED) throw new IOException("AudioRecord could not initialize");
            outputFile = new File(getExternalFilesDir(Environment.DIRECTORY_MUSIC), "claude-capture-" + System.currentTimeMillis() + ".wav");
            recording = true;
            startButton.setText("Stop capture");
            statusText("Recording " + selected.label + ". Switch to Claude and make it speak.");
            worker = new Thread(() -> recordLoop(outputFile), "weraje-audio-capture");
            worker.start();
        } catch (Exception e) {
            stopProjection();
            statusText("Could not start capture: " + e.getMessage());
        }
    }

    private void recordLoop(File file) {
        long frames = 0;
        int peak = 0;
        try (FileOutputStream out = new FileOutputStream(file)) {
            writeWavHeader(out, 0);
            short[] buffer = new short[Math.max(1024, SAMPLE_RATE / 10)];
            audioRecord.startRecording();
            while (recording) {
                int count = audioRecord.read(buffer, 0, buffer.length, AudioRecord.READ_BLOCKING);
                if (count <= 0) continue;
                ByteBuffer bytes = ByteBuffer.allocate(count * 2).order(ByteOrder.LITTLE_ENDIAN);
                for (int i = 0; i < count; i++) { peak = Math.max(peak, Math.abs((int) buffer[i])); bytes.putShort(buffer[i]); }
                out.write(bytes.array());
                frames += count;
                final long shown = frames;
                final int shownPeak = peak;
                runOnUiThread(() -> statusText("Recording... " + (shown / SAMPLE_RATE) + " seconds; peak " + shownPeak));
            }
            audioRecord.stop();
            patchWav(file, frames);
            if (peak == 0) {
                file.delete();
                runOnUiThread(() -> statusText("Claude audio was silent or blocked. No WAV was saved."));
            } else {
                String savedLocation = publishToMusic(file);
                runOnUiThread(() -> statusText("✓ RECORDING SAVED\n\nOpen My Files → Internal storage → Music → Weraje Ale\n\n" + savedLocation));
            }
        } catch (Exception e) {
            runOnUiThread(() -> statusText("Capture failed: " + e.getMessage()));
        } finally {
            recording = false;
            runOnUiThread(() -> startButton.setText("Start capture"));
            stopProjection();
        }
    }

    private String publishToMusic(File source) throws IOException {
        ContentResolver resolver = getContentResolver();
        ContentValues values = new ContentValues();
        values.put(MediaStore.Audio.Media.DISPLAY_NAME, source.getName());
        values.put(MediaStore.Audio.Media.MIME_TYPE, "audio/wav");
        values.put(MediaStore.Audio.Media.RELATIVE_PATH, Environment.DIRECTORY_MUSIC + "/Weraje Ale");
        values.put(MediaStore.Audio.Media.IS_PENDING, 1);
        Uri uri = resolver.insert(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, values);
        if (uri == null) throw new IOException("Could not create Music folder file");
        try {
            try (FileInputStream in = new FileInputStream(source); OutputStream out = resolver.openOutputStream(uri)) {
                if (out == null) throw new IOException("Could not open Music file");
                byte[] buffer = new byte[8192];
                int count;
                while ((count = in.read(buffer)) != -1) out.write(buffer, 0, count);
            }
            ContentValues ready = new ContentValues();
            ready.put(MediaStore.Audio.Media.IS_PENDING, 0);
            resolver.update(uri, ready, null, null);
            source.delete();
            return "Music/Weraje Ale/" + source.getName();
        } catch (Exception e) {
            resolver.delete(uri, null, null);
            throw e;
        }
    }

    private void stopCapture(String message) {
        recording = false;
        statusText(message);
        if (audioRecord != null) audioRecord.stop();
    }

    private void stopProjection() {
        if (audioRecord != null) { audioRecord.release(); audioRecord = null; }
        if (projection != null) { projection.stop(); projection = null; }
    }

    private void statusText(String message) { if (status != null) status.setText(message); }

    private static void writeWavHeader(FileOutputStream out, long frames) throws IOException {
        byte[] h = new byte[44];
        ByteBuffer b = ByteBuffer.wrap(h).order(ByteOrder.LITTLE_ENDIAN);
        b.put(new byte[]{'R','I','F','F'}).putInt((int) (36 + frames * 2)).put(new byte[]{'W','A','V','E'});
        b.put(new byte[]{'f','m','t',' '}).putInt(16).putShort((short) 1).putShort((short) 1).putInt(SAMPLE_RATE).putInt(SAMPLE_RATE * 2).putShort((short) 2).putShort((short) 16);
        b.put(new byte[]{'d','a','t','a'}).putInt((int) (frames * 2));
        out.write(h);
    }

    private static void patchWav(File file, long frames) throws IOException {
        try (RandomAccessFile raf = new RandomAccessFile(file, "rw")) {
            raf.seek(4); writeIntLE(raf, (int) (36 + frames * 2));
            raf.seek(40); writeIntLE(raf, (int) (frames * 2));
        }
    }

    private static void writeIntLE(RandomAccessFile raf, int value) throws IOException {
        raf.write(value & 255); raf.write((value >>> 8) & 255); raf.write((value >>> 16) & 255); raf.write((value >>> 24) & 255);
    }

    @Override protected void onDestroy() { if (recording) stopCapture("Screen closed."); super.onDestroy(); }

    private static final class AppChoice {
        final String label, packageName; final int uid;
        AppChoice(String label, String packageName, int uid) { this.label = label; this.packageName = packageName; this.uid = uid; }
    }
}
