package com.werajeale.capture;

import android.Manifest;
import android.animation.ObjectAnimator;
import android.animation.PropertyValuesHolder;
import android.animation.ValueAnimator;
import android.app.Activity;
import android.content.ContentUris;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
import android.database.Cursor;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.ClipDrawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.LayerDrawable;
import android.media.MediaPlayer;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.MediaStore;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.ArrayAdapter;
import android.widget.CheckBox;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.Spinner;
import android.widget.TextView;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

public final class MainActivity extends Activity implements CaptureService.Listener {
    private static final int REQUEST_CAPTURE = 501;
    private static final int REQUEST_PERMS = 502;

    // colours (same family as the computer recorder)
    private static final int BG = Color.rgb(246, 244, 239);
    private static final int CARD = Color.WHITE;
    private static final int INK = Color.rgb(28, 28, 26);
    private static final int MUTED = Color.rgb(110, 108, 100);
    private static final int LINE = Color.rgb(228, 224, 214);
    private static final int GREEN = Color.rgb(11, 110, 79);
    private static final int GREEN_SOFT = Color.rgb(222, 240, 232);
    private static final int RED = Color.rgb(205, 52, 52);
    private static final int RED_SOFT = Color.rgb(252, 228, 228);
    private static final int AMBER_SOFT = Color.rgb(253, 243, 218);

    private final List<AppChoice> choices = new ArrayList<>();
    private int mode = CaptureService.MODE_APP;
    private final TextView[] modeTabs = new TextView[3];
    private LinearLayout appRow;
    private Spinner appPicker;
    private CheckBox autoStop, openApp, micBackup;
    private boolean internalOk, micOk, micOn;
    private FrameLayout recButton;
    private View recDot;
    private TextView recLabel, timer, status, playing;
    private ProgressBar meter;
    private LinearLayout recentCard, recentList;
    private ObjectAnimator pulse;
    private MediaPlayer player;
    private SharedPreferences prefs;

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        getWindow().setStatusBarColor(BG);
        getWindow().setNavigationBarColor(BG);
        prefs = getSharedPreferences("ui", MODE_PRIVATE);
        mode = prefs.getInt("mode", CaptureService.MODE_APP);
        buildUi();
        loadApps();
        selectMode(mode);
    }

    @Override protected void onResume() {
        super.onResume();
        CaptureService.listener = this;
        refreshState();
        CaptureService.Result r = CaptureService.lastResult;
        if (!CaptureService.running && r != null) showResult(r);
        if (!CaptureService.lastPlaying.isEmpty()) playing.setText("Playing on the phone: " + CaptureService.lastPlaying);
        loadRecent();
    }

    @Override protected void onPause() {
        CaptureService.listener = null;
        super.onPause();
    }

    @Override protected void onDestroy() {
        if (player != null) player.release();
        super.onDestroy();
    }

    // ---------------- small view helpers ----------------

    private int dp(float v) { return Math.round(v * getResources().getDisplayMetrics().density); }

    private GradientDrawable round(int color, float radiusDp, int strokeColor) {
        GradientDrawable g = new GradientDrawable();
        g.setColor(color);
        g.setCornerRadius(dp(radiusDp));
        if (strokeColor != 0) g.setStroke(dp(1), strokeColor);
        return g;
    }

    private TextView text(String s, float sp, int color, boolean bold) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(sp);
        t.setTextColor(color);
        if (bold) t.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        t.setLineSpacing(0, 1.15f);
        return t;
    }

    private LinearLayout card(ViewGroup parent) {
        LinearLayout c = new LinearLayout(this);
        c.setOrientation(LinearLayout.VERTICAL);
        c.setBackground(round(CARD, 18, LINE));
        c.setPadding(dp(18), dp(16), dp(18), dp(16));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
        lp.topMargin = dp(14);
        parent.addView(c, lp);
        return c;
    }

    private TextView pillButton(String label, boolean primary) {
        TextView b = text(label, 14, primary ? Color.WHITE : GREEN, true);
        b.setGravity(Gravity.CENTER);
        b.setPadding(dp(14), dp(8), dp(14), dp(8));
        b.setBackground(round(primary ? GREEN : GREEN_SOFT, 20, 0));
        b.setClickable(true);
        b.setFocusable(true);
        return b;
    }

    // ---------------- layout ----------------

    private void buildUi() {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(18), dp(22), dp(18), dp(28));

        // header
        LinearLayout head = new LinearLayout(this);
        head.setOrientation(LinearLayout.HORIZONTAL);
        head.setGravity(Gravity.CENTER_VERTICAL);
        TextView brand = text("Weraje Ale", 24, INK, true);
        head.addView(brand);
        TextView sub = text("  Voice capture", 16, MUTED, false);
        head.addView(sub);
        root.addView(head);
        TextView am = text("የClaude ድምፅ መቅረጫ", 14, MUTED, false);
        am.setPadding(0, dp(2), 0, 0);
        root.addView(am);

        // source card
        LinearLayout src = card(root);
        src.addView(text("Record from", 13, MUTED, true));
        LinearLayout tabs = new LinearLayout(this);
        tabs.setOrientation(LinearLayout.HORIZONTAL);
        tabs.setBackground(round(BG, 14, 0));
        tabs.setPadding(dp(4), dp(4), dp(4), dp(4));
        String[] names = {"Claude app", "All sound", "Microphone"};
        for (int i = 0; i < 3; i++) {
            final int m = i;
            TextView t = text(names[i], 14, INK, true);
            t.setGravity(Gravity.CENTER);
            t.setPadding(0, dp(10), 0, dp(10));
            t.setOnClickListener(v -> { if (!CaptureService.running) selectMode(m); });
            modeTabs[i] = t;
            tabs.addView(t, new LinearLayout.LayoutParams(0, -2, 1));
        }
        LinearLayout.LayoutParams tlp = new LinearLayout.LayoutParams(-1, -2);
        tlp.topMargin = dp(8);
        src.addView(tabs, tlp);

        appRow = new LinearLayout(this);
        appRow.setOrientation(LinearLayout.HORIZONTAL);
        appRow.setGravity(Gravity.CENTER_VERTICAL);
        appRow.setPadding(0, dp(10), 0, 0);
        appRow.addView(text("App", 14, MUTED, false));
        appPicker = new Spinner(this);
        LinearLayout.LayoutParams sp = new LinearLayout.LayoutParams(0, -2, 1);
        sp.leftMargin = dp(10);
        appRow.addView(appPicker, sp);
        src.addView(appRow);

        autoStop = new CheckBox(this);
        autoStop.setText("Stop by itself 6 s after the last word");
        autoStop.setTextColor(INK);
        autoStop.setButtonTintList(ColorStateList.valueOf(GREEN));
        autoStop.setChecked(prefs.getBoolean("autoStop", true));
        autoStop.setOnCheckedChangeListener((b, on) -> prefs.edit().putBoolean("autoStop", on).apply());
        src.addView(autoStop);

        openApp = new CheckBox(this);
        openApp.setText("Open Claude right after recording starts");
        openApp.setTextColor(INK);
        openApp.setButtonTintList(ColorStateList.valueOf(GREEN));
        openApp.setChecked(prefs.getBoolean("openApp", true));
        openApp.setOnCheckedChangeListener((b, on) -> prefs.edit().putBoolean("openApp", on).apply());
        src.addView(openApp);
        micBackup = new CheckBox(this);
        micBackup.setText("Also record the microphone as a backup (kept only if the direct sound is blocked)");
        micBackup.setTextColor(INK);
        micBackup.setButtonTintList(ColorStateList.valueOf(GREEN));
        micBackup.setChecked(prefs.getBoolean("micBackup", true));
        micBackup.setOnCheckedChangeListener((b, on) -> prefs.edit().putBoolean("micBackup", on).apply());
        src.addView(micBackup);
        TextView why = text("Best: Claude's read aloud (speaker icon under a reply) - recorded directly, volume doesn't matter. Voice mode on this phone plays on a direct path, so the microphone backup catches it.", 12, MUTED, false);
        why.setPadding(dp(4), 0, 0, 0);
        src.addView(why);

        // record card
        LinearLayout rec = card(root);
        rec.setGravity(Gravity.CENTER_HORIZONTAL);
        rec.setPadding(dp(18), dp(24), dp(18), dp(20));

        recButton = new FrameLayout(this);
        GradientDrawable ring = new GradientDrawable();
        ring.setShape(GradientDrawable.OVAL);
        ring.setColor(RED_SOFT);
        recButton.setBackground(ring);
        recButton.setClickable(true);
        recButton.setFocusable(true);
        recButton.setContentDescription("Start or stop recording");
        recButton.setOnClickListener(v -> startOrStop());
        recDot = new View(this);
        recButton.addView(recDot, new FrameLayout.LayoutParams(dp(74), dp(74), Gravity.CENTER));
        rec.addView(recButton, new LinearLayout.LayoutParams(dp(128), dp(128)));

        recLabel = text("Start", 18, INK, true);
        recLabel.setGravity(Gravity.CENTER);
        recLabel.setPadding(0, dp(12), 0, 0);
        rec.addView(recLabel);

        timer = text("0:00", 34, INK, false);
        timer.setTypeface(Typeface.create("sans-serif-light", Typeface.NORMAL));
        timer.setGravity(Gravity.CENTER);
        rec.addView(timer);

        meter = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        meter.setMax(100);
        GradientDrawable track = round(BG, 6, 0);
        ClipDrawable fill = new ClipDrawable(round(GREEN, 6, 0), Gravity.START, ClipDrawable.HORIZONTAL);
        LayerDrawable ld = new LayerDrawable(new android.graphics.drawable.Drawable[]{track, fill});
        ld.setId(0, android.R.id.background);
        ld.setId(1, android.R.id.progress);
        meter.setProgressDrawable(ld);
        LinearLayout.LayoutParams mp = new LinearLayout.LayoutParams(-1, dp(10));
        mp.topMargin = dp(12);
        rec.addView(meter, mp);

        status = text("Ready.", 14, INK, false);
        status.setGravity(Gravity.CENTER);
        status.setPadding(dp(14), dp(10), dp(14), dp(10));
        LinearLayout.LayoutParams stp = new LinearLayout.LayoutParams(-1, -2);
        stp.topMargin = dp(14);
        rec.addView(status, stp);

        playing = text("", 12, MUTED, false);
        playing.setGravity(Gravity.CENTER);
        playing.setPadding(0, dp(8), 0, 0);
        rec.addView(playing);

        // steps card
        LinearLayout steps = card(root);
        steps.addView(text("How to use", 13, MUTED, true));
        String[] lines = {
                "In Claude, send the name list from the recorder's AI batch prompt. Don't let it read yet.",
                "Tap the red button here and choose Start in the Android box.",
                "Go to Claude and tap the speaker (read aloud) button under the reply.",
                "Stop from the notification, or it stops by itself after the last name.",
                "Share the file to the computer recorder: AI batch \u2192 open a file.",
        };
        for (int i = 0; i < lines.length; i++) {
            LinearLayout row = new LinearLayout(this);
            row.setOrientation(LinearLayout.HORIZONTAL);
            row.setPadding(0, dp(8), 0, 0);
            TextView n = text(String.valueOf(i + 1), 13, GREEN, true);
            n.setGravity(Gravity.CENTER);
            n.setBackground(round(GREEN_SOFT, 12, 0));
            row.addView(n, new LinearLayout.LayoutParams(dp(24), dp(24)));
            TextView t = text(lines[i], 14, INK, false);
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, -2, 1);
            lp.leftMargin = dp(10);
            row.addView(t, lp);
            steps.addView(row);
        }
        TextView tip = text("Claude's live voice mode plays as call sound, which Android never lets other apps record. Use read aloud.", 12, MUTED, false);
        tip.setPadding(0, dp(10), 0, 0);
        steps.addView(tip);

        // recent card
        recentCard = card(root);
        recentCard.addView(text("Recent recordings", 13, MUTED, true));
        recentList = new LinearLayout(this);
        recentList.setOrientation(LinearLayout.VERTICAL);
        recentCard.addView(recentList);

        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(BG);
        scroll.setClipToPadding(false);
        scroll.addView(root);
        // Android 15+ draws under the status and navigation bars: pad by their size.
        scroll.setOnApplyWindowInsetsListener((v, insets) -> {
            android.graphics.Insets bars = insets.getInsets(android.view.WindowInsets.Type.systemBars());
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            return insets;
        });
        setContentView(scroll);
    }

    private void selectMode(int m) {
        mode = m;
        prefs.edit().putInt("mode", m).apply();
        for (int i = 0; i < 3; i++) {
            boolean on = i == m;
            modeTabs[i].setBackground(on ? round(CARD, 11, LINE) : null);
            modeTabs[i].setTextColor(on ? GREEN : MUTED);
        }
        appRow.setVisibility(m == CaptureService.MODE_APP ? View.VISIBLE : View.GONE);
        openApp.setVisibility(m == CaptureService.MODE_MIC ? View.GONE : View.VISIBLE);
        micBackup.setVisibility(m == CaptureService.MODE_MIC ? View.GONE : View.VISIBLE);
        if (!CaptureService.running) {
            status.setBackground(round(BG, 12, 0));
            status.setTextColor(INK);
            status.setText(m == CaptureService.MODE_MIC ? "Microphone: play Claude on the speaker, phone in a quiet room."
                    : m == CaptureService.MODE_ALL ? "Records every app's sound. Turn off music and notifications first."
                    : (choices.isEmpty() || !choices.get(0).isClaude()) ? "Claude was not found on this phone. Install it, or use All sound." : "Ready. Tap the red button to start.");
        }
    }

    private void refreshState() {
        if (recButton == null) return;
        boolean on = CaptureService.running;
        GradientDrawable dot = new GradientDrawable();
        dot.setColor(RED);
        if (on) dot.setCornerRadius(dp(14)); else dot.setShape(GradientDrawable.OVAL);
        recDot.setBackground(dot);
        FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) recDot.getLayoutParams();
        lp.width = lp.height = dp(on ? 52 : 74);
        recDot.setLayoutParams(lp);
        recLabel.setText(on ? "Stop" : "Start");
        appPicker.setEnabled(!on);
        autoStop.setEnabled(!on);
        if (on && pulse == null) {
            pulse = ObjectAnimator.ofPropertyValuesHolder(recDot, PropertyValuesHolder.ofFloat("scaleX", 1f, 1.18f), PropertyValuesHolder.ofFloat("scaleY", 1f, 1.18f));
            pulse.setDuration(700);
            pulse.setRepeatCount(ValueAnimator.INFINITE);
            pulse.setRepeatMode(ValueAnimator.REVERSE);
            pulse.start();
        } else if (!on && pulse != null) {
            pulse.cancel();
            pulse = null;
            recDot.setScaleX(1f);
            recDot.setScaleY(1f);
            meter.setProgress(0);
        }
    }

    private void loadApps() {
        choices.clear();
        PackageManager pm = getPackageManager();
        for (ApplicationInfo info : pm.getInstalledApplications(0)) {
            if (info.packageName.equals(getPackageName()) || pm.getLaunchIntentForPackage(info.packageName) == null) continue;
            String label = String.valueOf(info.loadLabel(pm));
            String hay = (label + " " + info.packageName).toLowerCase(Locale.ROOT);
            if (hay.contains("claude") || hay.contains("chrome") || hay.contains("gemini") || hay.contains("chatgpt") || hay.contains("openai")
                    || hay.contains("browser") || hay.contains("youtube")) {
                choices.add(new AppChoice(label, info.packageName, info.uid));
            }
        }
        choices.sort((a, b) -> Integer.compare(a.rank(), b.rank()));
        List<String> labels = new ArrayList<>();
        for (AppChoice c : choices) labels.add(c.packageName.equals("com.anthropic.claude") ? "Claude (Anthropic)" : c.label);
        if (labels.isEmpty()) labels.add("Claude is not installed");
        appPicker.setAdapter(new ArrayAdapter<>(this, android.R.layout.simple_spinner_dropdown_item, labels));
    }

    // ---------------- start / stop ----------------

    private void startOrStop() {
        if (CaptureService.running) {
            startService(new Intent(this, CaptureService.class).setAction(CaptureService.ACTION_STOP));
            setStatus("Stopping...", BG, INK);
            return;
        }
        if (mode == CaptureService.MODE_APP && choices.isEmpty()) { setStatus("No app to record. Pick All sound, or install Claude.", RED_SOFT, RED); return; }
        List<String> need = new ArrayList<>();
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) need.add(Manifest.permission.RECORD_AUDIO);
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)
            need.add(Manifest.permission.POST_NOTIFICATIONS);
        if (!need.isEmpty()) { requestPermissions(need.toArray(new String[0]), REQUEST_PERMS); return; }
        if (mode == CaptureService.MODE_MIC) { launch(null, 0); return; }
        MediaProjectionManager mpm = getSystemService(MediaProjectionManager.class);
        startActivityForResult(mpm.createScreenCaptureIntent(), REQUEST_CAPTURE);
    }

    @Override public void onRequestPermissionsResult(int code, String[] perms, int[] results) {
        super.onRequestPermissionsResult(code, perms, results);
        if (code != REQUEST_PERMS) return;
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            setStatus("Recording needs the microphone permission (Android uses it for app sound too). Settings \u2192 Apps \u2192 Weraje Ale Capture \u2192 Permissions.", RED_SOFT, RED);
            return;
        }
        startOrStop();
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQUEST_CAPTURE) return;
        if (resultCode != RESULT_OK || data == null) { setStatus("Cancelled. Tap the red button and choose Start in the Android box.", AMBER_SOFT, INK); return; }
        launch(data, resultCode);
    }

    private void launch(Intent data, int resultCode) {
        Intent i = new Intent(this, CaptureService.class).setAction(CaptureService.ACTION_START)
                .putExtra(CaptureService.EXTRA_MODE, mode)
                .putExtra(CaptureService.EXTRA_AUTOSTOP, autoStop.isChecked() ? 6 : 0)
                .putExtra(CaptureService.EXTRA_BACKUP, micBackup.isChecked());
        internalOk = micOk = micOn = false;
        if (data != null) i.putExtra(CaptureService.EXTRA_DATA, data).putExtra(CaptureService.EXTRA_RESULT_CODE, resultCode);
        if (mode == CaptureService.MODE_APP) {
            AppChoice c = choices.get(Math.max(0, appPicker.getSelectedItemPosition()));
            i.putExtra(CaptureService.EXTRA_UID, c.uid).putExtra(CaptureService.EXTRA_LABEL, c.label);
        }
        startForegroundService(i);
        timer.setText("0:00");
        setStatus(mode == CaptureService.MODE_MIC ? "Recording the microphone - play Claude on the speaker now."
                : "Recording - go to Claude and tap read aloud now.", AMBER_SOFT, INK);
        playing.setText("");
        recButton.postDelayed(this::refreshState, 300);
        if (mode != CaptureService.MODE_MIC && openApp.isChecked()) {
            String pkg = "com.anthropic.claude";
            if (mode == CaptureService.MODE_APP && !choices.isEmpty()) pkg = choices.get(Math.max(0, appPicker.getSelectedItemPosition())).packageName;
            Intent open = getPackageManager().getLaunchIntentForPackage(pkg);
            if (open != null) recButton.postDelayed(() -> startActivity(open), 700);
        }
    }

    private void setStatus(String s, int bg, int fg) {
        status.setText(s);
        status.setBackground(round(bg, 12, 0));
        status.setTextColor(fg);
    }

    // ---------------- service callbacks ----------------

    @Override public void onLevel(double seconds, int peakNow, boolean heard) {
        double db = peakNow <= 0 ? -60 : 20 * Math.log10(peakNow / 32768.0);
        meter.setProgress((int) Math.max(0, Math.min(100, (db + 60) * 100 / 60)));
        int s = (int) seconds;
        timer.setText(String.format(Locale.US, "%d:%02d", s / 60, s % 60));
        boolean mediaPlaying = CaptureService.lastPlaying.contains("media");
        if (!internalOk && micOk) setStatus("Direct sound is blocked, but the microphone backup is catching Claude \u2713  Keep the volume at medium.", AMBER_SOFT, INK);
        else if (heard) setStatus("Sound is coming through \u2713  Let Claude finish.", GREEN_SOFT, GREEN);
        else if (seconds > 5 && mediaPlaying) setStatus("Claude is playing on a direct path this phone won't let apps record (voice mode does this)."
                + (micOn ? " The microphone backup is on: turn the volume up to medium." : " Use read aloud, or turn on the microphone backup."), RED_SOFT, RED);
        else if (seconds > 8) setStatus("No sound yet - start Claude's voice now.", AMBER_SOFT, INK);
        refreshState();
    }

    @Override public void onSources(boolean internalOk, boolean micOk, boolean micOn) {
        this.internalOk = internalOk;
        this.micOk = micOk;
        this.micOn = micOn;
    }

    @Override public void onUsages(String playingNow) {
        playing.setText("Playing on the phone: " + playingNow);
    }

    @Override public void onDone(CaptureService.Result r) {
        showResult(r);
        refreshState();
        loadRecent();
    }

    private void showResult(CaptureService.Result r) {
        setStatus((r.ok ? "\u2713 " : "\u2717 ") + r.message, r.ok ? GREEN_SOFT : RED_SOFT, r.ok ? GREEN : RED);
    }

    // ---------------- recent recordings ----------------

    private void loadRecent() {
        recentList.removeAllViews();
        String[] cols = {MediaStore.Audio.Media._ID, MediaStore.Audio.Media.DISPLAY_NAME, MediaStore.Audio.Media.DURATION};
        String sel = MediaStore.Audio.Media.RELATIVE_PATH + " LIKE ?";
        int shown = 0;
        try (Cursor c = getContentResolver().query(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, cols, sel, new String[]{"Music/Weraje Ale%"},
                MediaStore.Audio.Media.DATE_ADDED + " DESC")) {
            while (c != null && c.moveToNext() && shown < 8) {
                Uri uri = ContentUris.withAppendedId(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, c.getLong(0));
                addRecent(uri, c.getString(1), c.getLong(2), shown > 0);
                shown++;
            }
        } catch (Exception e) {
            recentList.addView(text("Could not list recordings: " + e.getMessage(), 13, RED, false));
            shown = 1;
        }
        recentCard.setVisibility(shown == 0 ? View.GONE : View.VISIBLE);
    }

    private void addRecent(Uri uri, String name, long ms, boolean divider) {
        if (divider) {
            View line = new View(this);
            line.setBackgroundColor(LINE);
            recentList.addView(line, new LinearLayout.LayoutParams(-1, dp(1)));
        }
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(0, dp(10), 0, dp(10));
        LinearLayout info = new LinearLayout(this);
        info.setOrientation(LinearLayout.VERTICAL);
        TextView t = text(name.replace(".wav", ""), 14, INK, true);
        t.setSingleLine(true);
        t.setEllipsize(TextUtils.TruncateAt.END);
        info.addView(t);
        if (ms > 0) {
            int s = (int) (ms / 1000);
            info.addView(text(String.format(Locale.US, "%d:%02d", s / 60, s % 60), 12, MUTED, false));
        }
        row.addView(info, new LinearLayout.LayoutParams(0, -2, 1));
        TextView play = pillButton("\u25B6 Play", false);
        play.setOnClickListener(v -> play(uri));
        row.addView(play);
        TextView share = pillButton("Share", true);
        share.setOnClickListener(v -> share(uri));
        LinearLayout.LayoutParams sl = new LinearLayout.LayoutParams(-2, -2);
        sl.leftMargin = dp(8);
        row.addView(share, sl);
        recentList.addView(row);
    }

    private void play(Uri uri) {
        try {
            if (player != null) { player.release(); player = null; }
            player = new MediaPlayer();
            player.setDataSource(this, uri);
            player.prepare();
            player.start();
        } catch (Exception e) {
            setStatus("Could not play: " + e.getMessage(), RED_SOFT, RED);
        }
    }

    private void share(Uri uri) {
        Intent send = new Intent(Intent.ACTION_SEND).setType("audio/wav").putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        startActivity(Intent.createChooser(send, "Send the recording to your computer"));
    }

    private static final class AppChoice {
        final String label, packageName;
        final int uid;
        AppChoice(String label, String packageName, int uid) { this.label = label; this.packageName = packageName; this.uid = uid; }
        boolean isClaude() { return (label + packageName).toLowerCase(Locale.ROOT).contains("claude"); }
        /** The real Claude app first, then other Claude-named apps, then browsers and the rest. */
        int rank() { return packageName.equals("com.anthropic.claude") ? 0 : isClaude() ? 1 : 2; }
    }
}
