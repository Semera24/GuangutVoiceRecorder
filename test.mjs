// Run: node --test test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { parseCsv, buildItems, codeFromFile, isSafeCode, isSafeSpeaker, safeJoin, atomicWrite, Store, exportSpeaker } from "./lib.mjs";
import { encodeWav, decodeWav, trimSilence, processTake, pitchSpeed, timeStretch, peakOf, gainToDb } from "./public/dsp.mjs";
import { createServer } from "./server.mjs";

const SR = 48000;
function tone(sec, freq = 220, amp = 0.3, sr = SR) {
  const n = Math.round(sec * sr);
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = amp * Math.sin((2 * Math.PI * freq * i) / sr);
  return a;
}
function concat(...arrs) {
  const out = new Float32Array(arrs.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of arrs) out.set(a, o), (o += a.length);
  return out;
}
// Seeded noise (deterministic)
function noise(sec, amp, sr = SR, seed = 1) {
  const n = Math.round(sec * sr);
  const a = new Float32Array(n);
  let s = seed;
  for (let i = 0; i < n; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    a[i] = amp * ((s / 4294967296) * 2 - 1);
  }
  return a;
}
/** Dominant frequency by zero crossings. */
function zcFreq(samples, sr) {
  let z = 0;
  for (let i = 1; i < samples.length; i++) if ((samples[i - 1] < 0) !== (samples[i] < 0)) z++;
  return z / 2 / (samples.length / sr);
}

const NAMES_CSV = "\ufefffile,geez,latin_spellings\r\nclips/n10.mp3,ሃፍቶም,haftumu\r\nclips/n16.mp3,ዳኛቸው,dagnachaw dagnachew\r\nclips/n20.mp3,\"ብሩክ, ታዊት\",\"say \"\"hi\"\"\"\r\n";
const AMOUNTS_CSV = "\ufefffile,text\r\nclips/a10.mp3,10 ብር፣\r\nclips/c2.mp3,2 ሳንቲም\r\nclips/a2.mp3,2 ብር፣\r\nclips/a1.mp3,1 ብር፣\r\n";

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "namerec-"));
}

test("CSV import: BOM, quotes, codes from file stems, amount ordering", () => {
  const rows = parseCsv(NAMES_CSV);
  assert.deepEqual(rows[0], ["file", "geez", "latin_spellings"], "BOM stripped from first header");
  assert.equal(rows[3][1], "ብሩክ, ታዊት");
  assert.equal(rows[3][2], 'say "hi"');
  assert.equal(codeFromFile("clips/n10.mp3"), "n10");
  assert.equal(codeFromFile("clips\\a5.mp3"), "a5");
  const items = buildItems(NAMES_CSV, AMOUNTS_CSV);
  assert.deepEqual(items.names.map((i) => i.code), ["n10", "n16", "n20"], "names keep CSV order");
  assert.equal(items.names[0].geez, "ሃፍቶም");
  assert.equal(items.names[1].latin, "dagnachaw dagnachew");
  assert.deepEqual(items.amounts.map((i) => i.code), ["a1", "a2", "a10", "c2"], "amounts numeric within prefix");
  const pr = buildItems(NAMES_CSV, AMOUNTS_CSV, ["n20"]);
  assert.equal(pr.names[0].code, "n20", "priority list moves codes first");
  assert.throws(() => buildItems(NAMES_CSV + "clips/n10.mp3,x,y\r\n", AMOUNTS_CSV), /duplicate/);
});

test("real data file imports (if present)", { skip: !fs.existsSync(new URL("./data/items.json", import.meta.url)) }, () => {
  const items = JSON.parse(fs.readFileSync(new URL("./data/items.json", import.meta.url), "utf8"));
  assert.equal(items.names.length, 2379);
  assert.equal(items.amounts.length, 419);
  assert.equal(items.names[0].code, "n10");
  assert.ok(!items.names[0].code.includes("\ufeff"));
});

test("path safety: speakers and codes", () => {
  const known = new Set(["n10", "a1"]);
  for (const bad of ["..", "../x", "a/b", "a\\b", "x..y", "", " lead", "con", "a:b", "x".repeat(41)]) assert.equal(isSafeSpeaker(bad), false, `speaker ${JSON.stringify(bad)}`);
  for (const good of ["Yonas", "Wife", "Friend Abel", "ዮናስ", "s_1-2"]) assert.equal(isSafeSpeaker(good), true, good);
  for (const bad of ["../n10", "n10/..", "n1\\0", "N10", "n", "10", "n10.wav", "n99"]) assert.equal(isSafeCode(bad, known), false, `code ${bad}`);
  assert.equal(isSafeCode("n10", known), true);
  assert.equal(isSafeCode("n99"), true, "structurally fine without a list");
  assert.throws(() => safeJoin("/base", "../etc"), /escapes/);
});

test("WAV encode/decode round trip", () => {
  const t = tone(0.1, 440, 0.5, 24000);
  const bytes = encodeWav(t, 24000);
  assert.equal(String.fromCharCode(...bytes.slice(0, 4)), "RIFF");
  assert.equal(bytes.length, 44 + t.length * 2);
  const d = decodeWav(bytes);
  assert.equal(d.sampleRate, 24000);
  assert.equal(d.samples.length, t.length);
  assert.ok(Math.abs(d.samples[100] - t[100]) < 1e-4);
  assert.throws(() => decodeWav(new Uint8Array(20)), /not a WAV/);
});

test("trim + normalise on silence + tone + silence", () => {
  const sig = concat(noise(0.5, 0.0005), tone(0.6, 220, 0.1), noise(0.7, 0.0005, SR, 7));
  const tr = trimSilence(sig, SR);
  assert.ok(tr.found);
  const startSec = tr.start / SR;
  const endSec = tr.end / SR;
  assert.ok(Math.abs(startSec - (0.5 - 0.08)) < 0.02, `start ${startSec}`);
  assert.ok(Math.abs(endSec - (1.1 + 0.08)) < 0.02, `end ${endSec}`);
  const res = processTake(sig, SR, "name");
  assert.equal(res.sampleRate, 24000);
  assert.ok(Math.abs(res.durationMs - 760) < 30, `duration ${res.durationMs}`);
  assert.ok(Math.abs(gainToDb(peakOf(res.samples)) - -3) < 0.3, "peak normalised to -3 dBFS");
  assert.deepEqual(res.warnings, []);
});

test("quality warnings: quiet, clipped, long, short, noisy, no speech", () => {
  const quiet = processTake(concat(noise(0.3, 0.00005), tone(0.5, 220, 0.01), noise(0.3, 0.00005, SR, 3)), SR, "name");
  assert.ok(quiet.warnings.includes("too_quiet"), quiet.warnings.join());
  const clip = tone(0.5, 220, 1.4).map((x) => Math.max(-1, Math.min(1, x)));
  assert.ok(processTake(concat(noise(0.3, 0.0005), clip, noise(0.3, 0.0005, SR, 5)), SR, "name").warnings.includes("clipped"));
  const long = processTake(concat(noise(0.2, 0.0005), tone(3, 220, 0.3), noise(0.2, 0.0005, SR, 9)), SR, "name");
  assert.ok(long.warnings.includes("too_long"));
  const longAmount = processTake(concat(noise(0.2, 0.0005), tone(3, 220, 0.3), noise(0.2, 0.0005, SR, 9)), SR, "amount");
  assert.ok(!longAmount.warnings.includes("too_long"), "3 s is fine for amounts");
  const short = processTake(concat(noise(0.4, 0.0002), tone(0.02, 220, 0.3), noise(0.4, 0.0002, SR, 2)), SR, "name");
  assert.ok(short.warnings.includes("too_short"), short.warnings.join());
  const noisy = processTake(concat(noise(0.5, 0.03), tone(0.5, 220, 0.5), noise(0.5, 0.03, SR, 4)), SR, "name");
  assert.ok(noisy.warnings.includes("noisy"), noisy.warnings.join());
  assert.deepEqual(processTake(new Float32Array(SR), SR).warnings, ["no_speech"]);
});

test("pitch/speed: durations and pitch on a synthetic tone", () => {
  const sr = 24000;
  const t = tone(1, 200, 0.5, sr);
  const up = pitchSpeed(t, sr, { semitones: 12, speed: 1, keepDuration: true });
  assert.ok(Math.abs(up.length / sr - 1) < 0.03, `keep duration: ${up.length / sr}`);
  const f = zcFreq(up.slice(2000, up.length - 2000), sr);
  assert.ok(Math.abs(f - 400) < 20, `+12 st doubles pitch: ${f}`);
  const down2 = pitchSpeed(t, sr, { semitones: -2 });
  assert.ok(Math.abs(zcFreq(down2.slice(2000, -2000), sr) - 200 * Math.pow(2, -2 / 12)) < 8);
  const fast = pitchSpeed(t, sr, { semitones: 0, speed: 1.25 });
  assert.ok(Math.abs(fast.length / sr - 0.8) < 0.03, `speed 1.25 → 0.8 s: ${fast.length / sr}`);
  assert.ok(Math.abs(zcFreq(fast.slice(2000, -2000), sr) - 200) < 8, "speed alone keeps pitch");
  const chip = pitchSpeed(t, sr, { semitones: 12, keepDuration: false });
  assert.ok(Math.abs(chip.length / sr - 0.5) < 0.01, "no keep-duration: plain resample halves length");
  const ts = timeStretch(t, sr, 1.5);
  assert.equal(ts.length, Math.round(t.length * 1.5));
  const wav = decodeWav(encodeWav(up, sr));
  assert.equal(wav.samples.length, up.length);
});

test("atomic save + status.json update + overwrite only that code", async () => {
  const root = tmpRoot();
  const items = buildItems(NAMES_CSV, AMOUNTS_CSV);
  const store = new Store(root, items);
  await store.createSpeaker("Yonas");
  const wav = encodeWav(tone(0.5, 220, 0.3, 24000), 24000);
  await assert.rejects(store.saveRecording("Yonas", "n10", wav), /consent/);
  await store.setConsent("Yonas", { agree: true, signedName: "Yonas S", text: "I agree" });
  const consent = JSON.parse(fs.readFileSync(path.join(root, "recordings", "Yonas", "consent.json"), "utf8"));
  assert.equal(consent.signedName, "Yonas S");
  assert.ok(consent.date);
  await store.saveRecording("Yonas", "n10", wav, { warnings: ["noisy"], workMs: 5000 });
  const wav2 = encodeWav(tone(1, 220, 0.3, 24000), 24000);
  await Promise.all([store.saveRecording("Yonas", "n16", wav2), store.saveRecording("Yonas", "a1", wav)]);
  const dir = path.join(root, "recordings", "Yonas");
  const status = JSON.parse(fs.readFileSync(path.join(dir, "status.json"), "utf8"));
  assert.deepEqual(Object.keys(status).sort(), ["a1", "n10", "n16"], "concurrent saves keep all entries");
  assert.equal(status.n10.status, "approved");
  assert.equal(status.n10.durationMs, 500);
  assert.deepEqual(status.n10.warnings, ["noisy"]);
  assert.equal(status.n16.durationMs, 1000);
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")).length, 0, "no temp files left");
  // re-record n10: only n10 changes
  const n16Before = fs.readFileSync(path.join(dir, "n16.wav"));
  await store.saveRecording("Yonas", "n10", wav2);
  const s2 = JSON.parse(fs.readFileSync(path.join(dir, "status.json"), "utf8"));
  assert.equal(s2.n10.durationMs, 1000);
  assert.equal(s2.n10.takes, 2);
  assert.deepEqual(fs.readFileSync(path.join(dir, "n16.wav")), n16Before);
  await store.setItemStatus("Yonas", "n16", { status: "retake", reviewed: true });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "status.json"), "utf8")).n16.status, "retake");
  await assert.rejects(store.saveRecording("Yonas", "../evil", wav), /invalid/);
  await assert.rejects(store.saveRecording("Yonas", "n99", wav), /invalid or unknown/);
  await assert.rejects(store.saveRecording("..", "n10", wav), /invalid speaker/);
  await assert.rejects(store.saveRecording("Yonas", "n20", new Uint8Array([1, 2, 3])), /WAV/);
  await atomicWrite(path.join(root, "x", "y.txt"), "hello");
  assert.equal(fs.readFileSync(path.join(root, "x", "y.txt"), "utf8"), "hello");
  fs.rmSync(root, { recursive: true, force: true });
});

test("export: pitch preset writes valid WAVs and manifest", async () => {
  const root = tmpRoot();
  const items = buildItems(NAMES_CSV, AMOUNTS_CSV);
  const store = new Store(root, items);
  await store.createSpeaker("Wife");
  await store.setConsent("Wife", { agree: true, signedName: "W" });
  await store.saveRecording("Wife", "n10", encodeWav(tone(0.8, 200, 0.4, 24000), 24000));
  await store.saveRecording("Wife", "n20", encodeWav(tone(0.4, 200, 0.4, 24000), 24000));
  await store.saveRecording("Wife", "a1", encodeWav(tone(0.6, 200, 0.4, 24000), 24000));
  await store.setItemStatus("Wife", "a1", { status: "retake" });
  const r = await exportSpeaker({ root, items, speaker: "Wife", preset: "brighter", mp3: false });
  assert.equal(r.count, 2);
  assert.equal(r.skipped, 1, "needs-retake item skipped");
  const out = path.join(root, "export", "Wife");
  const w = decodeWav(fs.readFileSync(path.join(out, "n10.wav")));
  assert.equal(w.sampleRate, 24000);
  assert.ok(Math.abs(w.samples.length / 24000 - 0.8) < 0.03, "duration kept");
  assert.ok(Math.abs(zcFreq(w.samples.slice(1500, -1500), 24000) - 200 * Math.pow(2, 2 / 12)) < 10, "pitch raised 2 st");
  const manifest = fs.readFileSync(path.join(out, "manifest.csv"), "utf8").replace(/^\ufeff/, "").trim().split(/\r\n/);
  assert.equal(manifest[0], "code,geez,latin_spellings,file,duration");
  assert.match(manifest[1], /^n10,ሃፍቶም,haftumu,n10\.wav,0\.8/);
  assert.match(manifest[2], /^n20,"ብሩክ, ታዊት","say ""hi""",n20\.wav,/);
  assert.ok(fs.existsSync(path.join(root, "recordings", "Wife", "n10.wav")), "original untouched");
  await assert.rejects(exportSpeaker({ root, items, speaker: "Wife", preset: "nope", mp3: false }), /unknown preset/);
  fs.rmSync(root, { recursive: true, force: true });
});

test("HTTP server: save via PUT, reject traversal, serve page", async () => {
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.cpSync(new URL("./public", import.meta.url), path.join(root, "public"), { recursive: true });
  const items = buildItems(NAMES_CSV, AMOUNTS_CSV);
  fs.writeFileSync(path.join(root, "data", "items.json"), JSON.stringify(items));
  const server = await createServer({ root });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const page = await fetch(base + "/");
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Name Recorder/);
    const mk = await fetch(base + "/api/speakers", { method: "POST", body: JSON.stringify({ name: "Yonas" }) });
    assert.equal(mk.status, 200);
    assert.equal((await fetch(base + "/api/speakers", { method: "POST", body: JSON.stringify({ name: "../x" }) })).status, 400);
    await fetch(base + "/api/speakers/Yonas/consent", { method: "POST", body: JSON.stringify({ agree: true, signedName: "Y" }) });
    const wav = encodeWav(tone(0.5, 220, 0.3, 24000), 24000);
    const put = await fetch(base + "/api/speakers/Yonas/recordings/n16", { method: "PUT", body: wav, headers: { "X-Take-Meta": JSON.stringify({ warnings: [], workMs: 4000 }) } });
    assert.equal(put.status, 200);
    assert.equal((await put.json()).code, "n16");
    assert.ok(fs.existsSync(path.join(root, "recordings", "Yonas", "n16.wav")));
    assert.equal((await fetch(base + "/api/speakers/Yonas/recordings/..%2Fn16", { method: "PUT", body: wav })).status, 400);
    assert.equal((await fetch(base + "/api/speakers/Yonas/recordings/n999", { method: "PUT", body: wav })).status, 400);
    const st = await (await fetch(base + "/api/speakers/Yonas/status")).json();
    assert.equal(st.n16.workMs, 4000);
    const badStatus = await new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: server.address().port, path: "/", headers: { Host: "evil.example" } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(badStatus, 403, "foreign Host header rejected");
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------- timed mode ----------------
import { analyzeWindow, splitOnSilence, voicedRegions } from "./public/dsp.mjs";
import { buildTimedQueue, adaptPace, newPaceState, alignPieces, suspiciousLengths, isGood, clampSec, TIMED } from "./public/timed.mjs";

test("timed window analysis: missed, ok, cut off, previous-word tail, clipped", () => {
  const floor = gainToDb(0.0005 / Math.sqrt(3)); // RMS of the uniform test noise
  const silent = analyzeWindow(noise(2.5, 0.0005), SR, { noiseFloorDb: floor });
  assert.equal(silent.verdict, "missed");
  const click = concat(noise(1, 0.0005), tone(0.03, 1000, 0.3), noise(1.4, 0.0005, SR, 3));
  assert.equal(analyzeWindow(click, SR, { noiseFloorDb: floor }).verdict, "missed", "a click is not a word");

  const good = analyzeWindow(concat(noise(0.5, 0.0005), tone(0.7, 220, 0.2), noise(1.3, 0.0005, SR, 5)), SR, { noiseFloorDb: floor, skipStartMs: 160 });
  assert.equal(good.verdict, "ok", good.reasons.join());
  assert.ok(Math.abs(good.speechStartMs - 500) < 25, `start ${good.speechStartMs}`);
  assert.ok(Math.abs(good.speechEndMs - 1200) < 25, `end ${good.speechEndMs}`);
  assert.equal(good.sampleRate, 24000);
  assert.ok(good.samples.length > 0);

  const cutEnd = analyzeWindow(concat(noise(1.5, 0.0005), tone(1.0, 220, 0.2)), SR, { noiseFloorDb: floor });
  assert.equal(cutEnd.verdict, "check");
  assert.ok(cutEnd.reasons.includes("cut_end"));

  const cutStart = analyzeWindow(concat(tone(0.8, 220, 0.2), noise(1.7, 0.0005, SR, 8)), SR, { noiseFloorDb: floor });
  assert.ok(cutStart.reasons.includes("cut_start"), cutStart.reasons.join());

  // tail of the previous word in the first 100 ms, a pause, then the real word
  const tail = analyzeWindow(concat(tone(0.08, 300, 0.2), noise(0.4, 0.0005, SR, 4), tone(0.6, 220, 0.2), noise(1.0, 0.0005, SR, 6)), SR, { noiseFloorDb: floor });
  assert.equal(tail.verdict, "ok", tail.reasons.join());
  assert.ok(tail.warnings.includes("lead_removed"));
  assert.ok(tail.speechStartMs > 400, `real word start ${tail.speechStartMs}`);

  const clip = tone(0.6, 220, 1.5).map((x) => Math.max(-1, Math.min(1, x)));
  const clipped = analyzeWindow(concat(noise(0.6, 0.0005), clip, noise(1.0, 0.0005, SR, 2)), SR, { noiseFloorDb: floor });
  assert.equal(clipped.verdict, "check");
  assert.ok(clipped.reasons.includes("clipped"));
});

test("split long recording on silence", () => {
  const sr = 24000;
  const parts = [noise(0.6, 0.0005, sr, 1)];
  const lens = [0.5, 0.8, 0.4, 0.9, 0.6];
  lens.forEach((l, i) => parts.push(tone(l, 200 + i * 30, 0.3, sr), noise(0.7, 0.0005, sr, i + 2)));
  parts.push(tone(0.03, 1000, 0.3, sr), noise(0.7, 0.0005, sr, 40)); // click: dropped
  // a word with a short internal pause (0.15 s) stays one piece
  parts.push(tone(0.3, 250, 0.3, sr), noise(0.15, 0.0005, sr, 41), tone(0.3, 250, 0.3, sr), noise(0.6, 0.0005, sr, 42));
  const sig = concat(...parts);
  const pieces = splitOnSilence(sig, sr, { minSilenceMs: 400 });
  assert.equal(pieces.length, 6, pieces.map((p) => p.voicedMs).join());
  lens.forEach((l, i) => assert.ok(Math.abs(pieces[i].voicedMs - l * 1000) < 25, `piece ${i}: ${pieces[i].voicedMs}`));
  assert.ok(Math.abs(pieces[5].voicedMs - 750) < 30, "internal pause kept in one piece");
  assert.ok(pieces[0].start < pieces[0].voicedStart && pieces[0].end > pieces[0].voicedEnd, "padded");
  for (let i = 1; i < pieces.length; i++) assert.ok(pieces[i].start >= pieces[i - 1].end, "no overlap");
  assert.equal(voicedRegions(noise(2, 0.0005, sr), sr).regions.length, 0);
});

test("import alignment: shift from a row, duplicates, past the end; suspicious lengths", () => {
  const codes = ["n1", "n2", "n3", "n4", "n5"];
  assert.deepEqual(alignPieces(3, codes, 1).map((r) => r.code), ["n2", "n3", "n4"]);
  const skipped = alignPieces(4, codes, 0, { 2: 1 });
  assert.deepEqual(skipped.map((r) => r.code), ["n1", "n2", "n4", "n5"], "+1 moves that row and all below");
  const extra = alignPieces(4, codes, 0, { 2: -1 });
  assert.deepEqual(extra.map((r) => r.code), ["n1", "n2", "n2", "n3"]);
  assert.deepEqual(extra.map((r) => r.dup), [false, true, true, false]);
  const over = alignPieces(3, codes, 4);
  assert.deepEqual(over.map((r) => r.code), ["n5", null, null]);
  const sus = suspiciousLengths([600, 650, 700, 120, 3000, 2100, 620, 580], "name");
  assert.equal(sus[0], null);
  assert.equal(sus[3], "very short");
  assert.equal(sus[4], "too long for one word");
  assert.equal(sus[5], "much longer than the others");
});

test("adaptive pace: longer after two cut-offs, shorter when consistently early, within limits", () => {
  let st = newPaceState();
  let r = adaptPace(2.5, st, { verdict: "check", touchedEnd: true, speechEndMs: 2490, windowMs: 2500 });
  assert.equal(r.winSec, 2.5);
  r = adaptPace(r.winSec, r.state, { verdict: "check", touchedEnd: true, speechEndMs: 2490, windowMs: 2500 });
  assert.equal(r.winSec, 3);
  assert.equal(r.changed, "longer");
  // one touch, then a normal take: the run resets
  r = adaptPace(3, r.state, { verdict: "check", touchedEnd: true, speechEndMs: 2990, windowMs: 3000 });
  r = adaptPace(3, r.state, { verdict: "ok", touchedEnd: false, speechEndMs: 2500, windowMs: 3000 });
  r = adaptPace(3, r.state, { verdict: "check", touchedEnd: true, speechEndMs: 2990, windowMs: 3000 });
  assert.equal(r.winSec, 3, "touches must be in a row");
  assert.equal(adaptPace(6, { earlyRun: 0, touchRun: 1, recentEnds: [] }, { touchedEnd: true, windowMs: 6000 }).winSec, 6, "max 6 s");

  st = newPaceState();
  let sec = 2.5;
  for (let i = 0; i < TIMED.earlyRun; i++) {
    r = adaptPace(sec, st, { verdict: "ok", touchedEnd: false, speechEndMs: 1000, windowMs: 2500 });
    (sec = r.winSec), (st = r.state);
  }
  assert.equal(sec, 2.25, "shortened a little after 5 early takes");
  // many early takes never go below the 1.5 s minimum or below the speaker's own speech end + margin
  for (let i = 0; i < 100; i++) {
    r = adaptPace(sec, st, { verdict: "ok", touchedEnd: false, speechEndMs: 400, windowMs: sec * 1000 });
    (sec = r.winSec), (st = r.state);
  }
  assert.equal(sec, 1.5);
  st = newPaceState();
  sec = 3;
  for (let i = 0; i < 50; i++) {
    r = adaptPace(sec, st, { verdict: "ok", touchedEnd: false, speechEndMs: Math.min(1400, sec * 1000 - 1000), windowMs: sec * 1000 });
    (sec = r.winSec), (st = r.state);
  }
  assert.ok(sec >= 2.25, `keeps room after a 1.4 s word: ${sec}`);
  assert.equal(clampSec(9), 6);
  assert.equal(clampSec(1), 1.5);
  assert.equal(clampSec("x"), 2.5);
});

test("resume queue: first word without a good take, retake queue separate", () => {
  const codes = ["n1", "n2", "n3", "n4", "n5", "n6"];
  const status = {
    n1: { status: "approved" },
    n2: { status: "approved", flag: "check" },
    n3: { status: "retake" },
    n5: { status: "approved" },
  };
  const pending = { n2: { reason: "check" }, n6: { reason: "missed" } };
  const q = buildTimedQueue(codes, status, pending);
  assert.deepEqual(q.main, ["n3", "n4"]);
  assert.deepEqual(q.retake, ["n2", "n6"]);
  assert.equal(isGood("n1", status, pending), true);
  assert.equal(isGood("n2", status, pending), false);
});

test("store: timed takes, check flag, retake queue and clearing", async () => {
  const root = tmpRoot();
  const items = buildItems(NAMES_CSV, AMOUNTS_CSV);
  const store = new Store(root, items);
  await store.createSpeaker("Yonas");
  await store.setConsent("Yonas", { agree: true, signedName: "Y" });
  const wav = encodeWav(tone(0.5, 220, 0.3, 24000), 24000);
  const dir = path.join(root, "recordings", "Yonas");
  const e1 = await store.saveRecording("Yonas", "n10", wav, { mode: "timed", flag: "check", warnings: ["cut_end"], workMs: 2500 });
  assert.equal(e1.flag, "check");
  assert.equal(e1.mode, "timed");
  assert.deepEqual(Object.keys((await store.getTimed("Yonas")).pending), ["n10"]);
  await store.updateTimed("Yonas", { set: { n16: "missed", a1: "bad" } });
  let t = JSON.parse(fs.readFileSync(path.join(dir, "timed.json"), "utf8"));
  assert.equal(t.pending.n16.reason, "missed");
  assert.equal(t.pending.a1.reason, "bad");
  // good retake clears the check and the queue entry
  const e2 = await store.saveRecording("Yonas", "n10", wav, { mode: "timed" });
  assert.equal(e2.flag, undefined);
  assert.equal(e2.takes, 2);
  // a manual good take also resolves a queued word
  await store.saveRecording("Yonas", "n16", wav, {});
  // listener OK clears a check flag
  await store.saveRecording("Yonas", "n20", wav, { mode: "import", flag: "check" });
  await store.setItemStatus("Yonas", "n20", { status: "approved", reviewed: true });
  const status = await store.getStatus("Yonas");
  assert.equal(status.n20.flag, undefined);
  assert.deepEqual((await store.getTimed("Yonas")).pending, { a1: (await store.getTimed("Yonas")).pending.a1 });
  await store.updateTimed("Yonas", { clear: ["a1"] });
  assert.deepEqual((await store.getTimed("Yonas")).pending, {});
  await assert.rejects(store.updateTimed("Yonas", { set: { n10: "nope" } }), /bad reason/);
  await assert.rejects(store.updateTimed("Yonas", { set: { "../x": "bad" } }), /invalid/);
  await assert.rejects(store.updateTimed("Yonas", { set: { n99: "bad" } }), /unknown/);
  await assert.rejects(store.updateTimed("Nobody", { set: { n10: "bad" } }), /no such speaker/);
  t = JSON.parse(fs.readFileSync(path.join(dir, "timed.json"), "utf8"));
  assert.deepEqual(t.pending, {});
  fs.rmSync(root, { recursive: true, force: true });
});

test("HTTP: timed save endpoint, retake queue routes, resume after reopening", async () => {
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.cpSync(new URL("./public", import.meta.url), path.join(root, "public"), { recursive: true });
  const items = buildItems(NAMES_CSV, AMOUNTS_CSV);
  fs.writeFileSync(path.join(root, "data", "items.json"), JSON.stringify(items));
  let server = await createServer({ root });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  let base = `http://127.0.0.1:${server.address().port}`;
  const wav = encodeWav(tone(0.5, 220, 0.3, 24000), 24000);
  try {
    await fetch(base + "/api/speakers", { method: "POST", body: JSON.stringify({ name: "Yonas" }) });
    await fetch(base + "/api/speakers/Yonas/consent", { method: "POST", body: JSON.stringify({ agree: true, signedName: "Y" }) });
    assert.deepEqual(await (await fetch(base + "/api/speakers/Yonas/timed")).json(), { pending: {} });
    const ok = await fetch(base + "/api/speakers/Yonas/recordings/n10", { method: "PUT", body: wav, headers: { "X-Take-Meta": JSON.stringify({ mode: "timed", warnings: [], workMs: 2500 }) } });
    assert.equal(ok.status, 200);
    const ck = await fetch(base + "/api/speakers/Yonas/recordings/n16", { method: "PUT", body: wav, headers: { "X-Take-Meta": JSON.stringify({ mode: "timed", flag: "check", warnings: ["cut_end"] }) } });
    assert.equal((await ck.json()).flag, "check");
    const ms = await fetch(base + "/api/speakers/Yonas/timed", { method: "POST", body: JSON.stringify({ set: { a1: "missed" } }) });
    assert.equal(ms.status, 200);
    assert.equal((await fetch(base + "/api/speakers/Yonas/timed", { method: "POST", body: JSON.stringify({ set: { a1: "huh" } }) })).status, 400);
    assert.equal((await fetch(base + "/api/speakers/Yonas/timed", { method: "POST", body: JSON.stringify({ set: { n10: "bad" } }), headers: { Origin: "http://evil.example" } })).status, 403);
    assert.ok(fs.existsSync(path.join(root, "recordings", "Yonas", "n16.wav")), "check take is still saved");
    server.close();
    // reopen: progress comes back from disk
    server = await createServer({ root });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
    const status = await (await fetch(base + "/api/speakers/Yonas/status")).json();
    const { pending } = await (await fetch(base + "/api/speakers/Yonas/timed")).json();
    const names = buildTimedQueue(items.names.map((i) => i.code), status, pending);
    assert.deepEqual(names.main, ["n20"], "continues at the first name without a good take");
    assert.deepEqual(names.retake, ["n16"]);
    const amounts = buildTimedQueue(items.amounts.map((i) => i.code), status, pending);
    assert.deepEqual(amounts.retake, ["a1"]);
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------- AI batch mode ----------------
import { splitExactN, EXACT_N_DOUBT } from "./public/dsp.mjs";
import { pickBatch, buildPrompt, promptLine, latinHint, clampBatchSize, codesInOpenBatches, batchProgress, initialMap, slidePieces, defaultTicks, planBatchSave, poolFromSplit } from "./public/batch.mjs";

/** A speech-like burst: tone with a slow syllable envelope. */
function word(sec, freq = 200, amp = 0.3, sr = 24000) {
  const t = tone(sec, freq, amp, sr);
  for (let i = 0; i < t.length; i++) t[i] *= 0.65 + 0.35 * Math.sin((2 * Math.PI * 4 * i) / sr);
  return t;
}
/** Builds a recording; returns { sig, spans: [[startSec, endSec], ...] } of the parts marked as names. */
function aiReading(parts, sr = 24000) {
  const arrs = [];
  const spans = [];
  let t = 0;
  let seed = 100;
  for (const p of parts) {
    const a = p.gap !== undefined ? noise(p.gap, 0.0005, sr, seed++) : p.word;
    if (p.name) spans.push([t, t + a.length / sr]);
    arrs.push(a);
    t += a.length / sr;
  }
  return { sig: concat(...arrs), spans };
}
const NAME_LENS = [0.55, 0.7, 0.62, 0.8, 0.5, 0.66, 0.74, 0.58, 0.9, 0.6, 0.68, 0.52];
function names(lens = NAME_LENS, gap = 1.0, sr = 24000) {
  const parts = [];
  lens.forEach((l, i) => {
    parts.push({ word: word(l, 180 + i * 7, 0.3, sr), name: true });
    parts.push({ gap: gap + ((i * 37) % 5) * 0.04 });
  });
  return parts;
}
function assertMatches(res, spans, sr, tol = 0.04) {
  assert.equal(res.pieces.length, spans.length);
  res.pieces.forEach((p, i) => {
    assert.ok(Math.abs(p.voicedStart / sr - spans[i][0]) < tol, `piece ${i} start ${p.voicedStart / sr} vs ${spans[i][0]}`);
    assert.ok(Math.abs(p.voicedEnd / sr - spans[i][1]) < tol, `piece ${i} end ${p.voicedEnd / sr} vs ${spans[i][1]}`);
  });
}

test("exact-N split: clean AI reading, all confident", () => {
  const sr = 24000;
  const { sig, spans } = aiReading([{ gap: 0.8 }, ...names()], sr);
  const res = splitExactN(sig, sr, 12);
  assertMatches(res, spans, sr);
  assert.equal(res.dropped.length, 0);
  for (const p of res.pieces) assert.ok(p.confidence >= EXACT_N_DOUBT, `${p.confidence} ${p.reasons}`);
  assert.ok(res.pieces[0].start < res.pieces[0].voicedStart, "padded");
});

test("exact-N split: AI preamble and outro sentences are dropped", () => {
  const sr = 24000;
  // "Sure, here are the names:" = two phrases with a short pause, then the list, then a long outro
  const pre = [{ word: word(0.5, 300, 0.3, sr) }, { gap: 0.25 }, { word: word(1.3, 320, 0.3, sr) }, { gap: 1.0 }];
  const post = [{ word: word(2.4, 310, 0.3, sr) }, { gap: 0.6 }];
  const { sig, spans } = aiReading([{ gap: 0.5 }, ...pre, ...names(), ...post], sr);
  const res = splitExactN(sig, sr, 12);
  assertMatches(res, spans, sr);
  assert.deepEqual(res.dropped.map((d) => d.why), ["before", "after"]);
  assert.ok(res.notes.includes("chatter"));
  for (const p of res.pieces) assert.ok(p.confidence >= EXACT_N_DOUBT, `${p.confidence} ${p.reasons}`);
  // without chatter dropping the count is still forced, but pieces are doubtful
  const raw = splitExactN(sig, sr, 12, { dropChatter: false });
  assert.equal(raw.pieces.length, 12);
  assert.ok(raw.pieces.some((p) => p.confidence < EXACT_N_DOUBT));
});

test("exact-N split: too many pieces -> noise dropped, then shortest gap merged and flagged", () => {
  const sr = 24000;
  const parts = names();
  parts.splice(6, 0, { word: tone(0.06, 900, 0.2, sr) }, { gap: 0.9 }); // a click/cough between names
  const { sig, spans } = aiReading([{ gap: 0.6 }, ...parts], sr);
  const res = splitExactN(sig, sr, 12);
  assertMatches(res, spans, sr);
  assert.ok(res.dropped.some((d) => d.why === "noise"));

  // a name said with a long internal pause becomes two natural pieces -> joined back
  const p2 = names();
  p2.splice(8, 1, { word: word(0.35, 200, 0.3, sr) }, { gap: 0.6 }, { word: word(0.35, 200, 0.3, sr) });
  const r2 = aiReading([{ gap: 0.6 }, ...p2], sr);
  const res2 = splitExactN(r2.sig, sr, 12);
  assert.equal(res2.pieces.length, 12);
  assert.equal(res2.natural, 13);
  const joined = res2.pieces[4];
  assert.equal(joined.forced, "merged");
  assert.ok(joined.confidence < EXACT_N_DOUBT, "forced merge is doubtful");
  assert.ok(res2.pieces.filter((p) => p.forced).length === 1);
});

test("exact-N split: too few pieces -> longest piece split at its dip and flagged", () => {
  const sr = 24000;
  const parts = names();
  parts[5] = { gap: 0.08 }; // the AI rushed: names 3 and 4 run together
  const { sig, spans } = aiReading([{ gap: 0.6 }, ...parts], sr);
  const res = splitExactN(sig, sr, 12);
  assert.equal(res.natural, 11);
  assertMatches(res, spans, sr, 0.06);
  assert.equal(res.pieces[2].forced, "split");
  assert.equal(res.pieces[3].forced, "split");
  assert.ok(res.pieces[2].confidence < EXACT_N_DOUBT && res.pieces[3].confidence < EXACT_N_DOUBT);
  assert.ok(res.notes.includes("split"));
  // nothing at all
  const none = splitExactN(noise(3, 0.0005, sr), sr, 12);
  assert.equal(none.pieces.length, 0);
});

test("exact-N split: confidence flags for odd lengths and very short pieces", () => {
  const sr = 24000;
  const lens = NAME_LENS.slice();
  lens[3] = 2.0; // much longer than the rest
  lens[9] = 0.16; // very short
  const { sig } = aiReading([{ gap: 0.6 }, ...names(lens)], sr);
  const res = splitExactN(sig, sr, 12);
  assert.equal(res.pieces.length, 12);
  assert.ok(res.pieces[3].confidence < EXACT_N_DOUBT, res.pieces[3].reasons.join());
  assert.ok(res.pieces[3].reasons.some((r) => /longer/.test(r)));
  assert.ok(res.pieces[9].reasons.includes("very short"));
  assert.ok(res.pieces[9].confidence < EXACT_N_DOUBT);
  assert.ok(res.pieces[0].confidence >= EXACT_N_DOUBT);
});

test("AI batch: picking the next batch, prompt text, progress", () => {
  const codes = Array.from({ length: 40 }, (_, i) => `n${i + 1}`);
  const status = { n1: { status: "approved" }, n2: { status: "approved", flag: "check" }, n4: { status: "retake" } };
  const pending = { n2: { reason: "check" }, n5: { reason: "missed" } };
  const b1 = pickBatch(codes, status, pending, 15);
  assert.equal(b1.from, "new");
  assert.equal(b1.codes.length, 15);
  assert.deepEqual(b1.codes.slice(0, 3), ["n3", "n4", "n6"], "skips good and queued words like Timed mode");
  const b2 = pickBatch(codes, status, pending, 15, { exclude: codesInOpenBatches([{ id: "b1", state: "open", codes: b1.codes }]) });
  assert.ok(b2.codes.every((c) => !b1.codes.includes(c)), "next batch does not repeat an open batch");
  assert.equal(codesInOpenBatches([{ id: "b1", state: "saved", codes: b1.codes }]).size, 0);
  assert.equal(pickBatch(codes, status, pending, 99).codes.length, 21, "max 21");
  assert.equal(pickBatch(codes, status, pending, 3).codes.length, 10, "min 10");
  assert.equal(clampBatchSize("x"), 15);
  const allGood = Object.fromEntries(codes.map((c) => [c, { status: "approved" }]));
  const rq = pickBatch(codes, allGood, { n7: { reason: "bad" }, n9: { reason: "missed" } }, 15);
  assert.deepEqual(rq, { codes: ["n7", "n9"], from: "retake" }, "retake queue when nothing new is left");
  assert.deepEqual(pickBatch(codes, allGood, {}, 15), { codes: [], from: null });

  const items = [
    { code: "n10", geez: "ሃፍቶም", latin: "haftumu" },
    { code: "n16", geez: "ዳኛቸው", latin: "dagnachaw dagnachew" },
    { code: "n20", geez: "ብሩክ", latin: "" },
  ];
  assert.equal(latinHint("dagnachaw dagnachew"), "Dagnachaw");
  assert.equal(promptLine(items[1], "both"), "ዳኛቸው (Dagnachaw)");
  assert.equal(promptLine(items[2], "latin"), "ብሩክ", "falls back to Ge'ez without a Latin spelling");
  const p = buildPrompt(items, { script: "geez", pauseSec: 1 });
  const lines = p.split("\n");
  assert.deepEqual(lines.slice(-3), ["ሃፍቶም", "ዳኛቸው", "ብሩክ"]);
  assert.match(p, /exactly once/);
  assert.match(p, /about 1 second/);
  assert.match(p, /no numbers/);
  assert.doesNotMatch(p, /brackets/);
  assert.match(buildPrompt(items, { script: "both", pauseSec: 2 }), /Do not read the brackets[\s\S]*about 2 seconds|about 2 seconds[\s\S]*Do not read the brackets/);
  assert.match(buildPrompt(items, { script: "latin" }), /Haftumu\nDagnachaw\nብሩክ$/);

  const batch = { id: "b1", state: "open", codes: ["n1", "n2", "n3"] };
  assert.equal(batchProgress(batch, {}, {}).state, "open");
  assert.equal(batchProgress(batch, { n1: { status: "approved" } }, {}).state, "partly");
  assert.equal(batchProgress(batch, allGood, {}).state, "done");
  assert.equal(batchProgress({ ...batch, state: "discarded" }, {}, {}).state, "discarded");
});

test("AI batch: review grid mapping, default ticks and save plan", () => {
  assert.deepEqual(initialMap(4, 3), [0, 1, 2, null]);
  const m = initialMap(5, 5);
  const down = slidePieces(m, 2, "down", 5);
  assert.deepEqual(down, [0, 1, null, 2, 3], "AI skipped word 3: pieces slide down");
  assert.deepEqual(slidePieces(down, 2, "up", 5), m, "up undoes down");
  assert.deepEqual(slidePieces(m, 1, "up", 6), [0, 2, 3, 4, 5], "junk piece dropped, next unused piece fills the end");
  assert.deepEqual(slidePieces(m, 1, "up", 5), [0, 2, 3, 4, null]);

  assert.deepEqual(slidePieces([1, 2, 3], 0, "down", 5), [0, 1, 2], "a free earlier piece (dropped as AI talk) is pulled back in");
  const fake = {
    pieces: [
      { start: 900, end: 1600, voicedStart: 1000, voicedEnd: 1500, voicedMs: 500, confidence: 0.9, reasons: [] },
      { start: 2400, end: 3200, voicedStart: 2500, voicedEnd: 3000, voicedMs: 500, confidence: 0.9, reasons: [] },
    ],
    dropped: [{ voicedStart: 100, voicedEnd: 600, voicedMs: 500, why: "before" }, { voicedStart: 3500, voicedEnd: 3900, voicedMs: 400, why: "after" }],
  };
  const { pool, map: pm } = poolFromSplit(fake, 2, 1000, 4000);
  assert.deepEqual(pool.map((p) => p.extra), ["before", null, null, "after"]);
  assert.deepEqual(pm, [1, 2]);
  assert.deepEqual([pool[0].start, pool[0].end], [0, 750], "padding stops at the middle of the gap");
  assert.deepEqual([pool[3].start, pool[3].end], [3350, 4000]);
  assert.deepEqual(slidePieces(pm, 0, "down", pool.length), [0, 1]);
  assert.deepEqual(slidePieces(pm, 0, "up", pool.length), [2, 3]);
  const withMk = poolFromSplit({ ...fake, dropped: [...fake.dropped, { voicedStart: 1800, voicedEnd: 2100, voicedMs: 300, why: "marker" }] }, 2, 1000, 4000);
  assert.equal(withMk.markers.length, 1);
  assert.equal(withMk.pool.length, 4, "markers are not in the slide pool");
  assert.equal(withMk.markers[0].start, 1650, "marker padding still respects its neighbours");

  const pieces = [{ confidence: 0.95 }, { confidence: 0.5 }, { confidence: 0.8 }];
  assert.deepEqual(defaultTicks([0, 1, 2, null], pieces), [true, false, true, false]);
  assert.deepEqual(defaultTicks([0, 1, 2], pieces, { goodAlready: [true, false, false] }), [false, false, true]);

  const plan = planBatchSave([
    { code: "n1", piece: 0, ticked: true },
    { code: "n2", piece: 1, ticked: false },
    { code: "n3", piece: 2, ticked: true, bad: true },
    { code: "n4", piece: null, ticked: false },
    { code: "n5", piece: 3, ticked: true, empty: true },
    { code: "n6", piece: 4, ticked: false, good: true },
  ]);
  assert.deepEqual(plan.save, [{ code: "n1", piece: 0 }]);
  assert.deepEqual(plan.queue, { n2: "missed", n3: "bad", n4: "missed", n5: "missed" });
});

test("AI batch: batch storage, ai-batch takes marked with voice and batch id, HTTP routes", async () => {
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.cpSync(new URL("./public", import.meta.url), path.join(root, "public"), { recursive: true });
  const items = buildItems(NAMES_CSV, AMOUNTS_CSV);
  fs.writeFileSync(path.join(root, "data", "items.json"), JSON.stringify(items));
  const store = new Store(root, items);
  await store.createSpeaker("AI Voice");
  const b1 = await store.createBatch("AI Voice", { kind: "name", codes: ["n10", "n16"], script: "both", pauseSec: 1.5, voice: " ChatGPT\u0007 voice " });
  assert.equal(b1.id, "b1");
  assert.equal(b1.state, "open");
  assert.equal(b1.voice, "ChatGPT voice");
  assert.equal(b1.script, "both");
  assert.equal(b1.pauseSec, 1.5);
  const b2 = await store.createBatch("AI Voice", { kind: "name", codes: ["n20"], script: "weird" });
  assert.equal(b2.id, "b2");
  assert.equal(b2.script, "geez");
  await assert.rejects(store.createBatch("AI Voice", { kind: "name", codes: ["n10", "n10"] }), /twice/);
  await assert.rejects(store.createBatch("AI Voice", { kind: "name", codes: ["n99"] }), /unknown/);
  await assert.rejects(store.createBatch("AI Voice", { kind: "name", codes: [] }), /needs/);
  await assert.rejects(store.createBatch("AI Voice", { kind: "x", codes: ["n10"] }), /kind/);
  const upd = await store.updateBatch("AI Voice", "b1", { state: "saved", result: { saved: 1, check: 0, retake: 1 } });
  assert.equal(upd.state, "saved");
  assert.ok(upd.savedAt);
  assert.deepEqual(upd.result, { saved: 1, check: 0, retake: 1 });
  await assert.rejects(store.updateBatch("AI Voice", "b9", { state: "saved" }), /no such batch/);
  await assert.rejects(store.updateBatch("AI Voice", "../x", {}), /bad batch id/);
  await assert.rejects(store.updateBatch("AI Voice", "b1", { state: "weird" }), /bad batch state/);
  const listed = (await store.listBatches("AI Voice")).batches;
  assert.deepEqual(listed.map((b) => [b.id, b.state]), [["b1", "saved"], ["b2", "open"]]);

  // consent is still required for saving
  const wav = encodeWav(tone(0.5, 220, 0.3, 24000), 24000);
  await assert.rejects(store.saveRecording("AI Voice", "n10", wav, { mode: "ai-batch" }), /consent/);
  await store.setConsent("AI Voice", { agree: true, signedName: "Owner" });
  const e = await store.saveRecording("AI Voice", "n10", wav, { mode: "ai-batch", voice: "ChatGPT voice", batch: "b1" });
  assert.equal(e.mode, "ai-batch");
  assert.equal(e.voice, "ChatGPT voice");
  assert.equal(e.batch, "b1");
  const e2 = await store.saveRecording("AI Voice", "n16", wav, { mode: "timed", voice: "x", batch: "b1" });
  assert.equal(e2.voice, undefined, "voice label only on ai-batch takes");
  const e3 = await store.saveRecording("AI Voice", "n20", wav, { mode: "ai-batch", batch: "../evil" });
  assert.equal(e3.batch, undefined);

  const server = await createServer({ root });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const sp = encodeURIComponent("AI Voice");
    const got = await (await fetch(`${base}/api/speakers/${sp}/batches`)).json();
    assert.equal(got.batches.length, 2);
    const made = await fetch(`${base}/api/speakers/${sp}/batches`, { method: "POST", body: JSON.stringify({ kind: "amount", codes: ["a1", "a2"], voice: "Gemini" }) });
    assert.equal(made.status, 200);
    assert.equal((await made.json()).id, "b3");
    assert.equal((await fetch(`${base}/api/speakers/${sp}/batches`, { method: "POST", body: JSON.stringify({ kind: "name", codes: ["../n1"] }) })).status, 400);
    const disc = await fetch(`${base}/api/speakers/${sp}/batches/b3`, { method: "POST", body: JSON.stringify({ state: "discarded" }) });
    assert.equal((await disc.json()).state, "discarded");
    assert.equal((await fetch(`${base}/api/speakers/${sp}/batches/b3`, { method: "POST", body: JSON.stringify({ state: "open" }), headers: { Origin: "http://evil.example" } })).status, 403);
    // non-ASCII voice label travels as \u escapes inside the X-Take-Meta header
    const meta = JSON.stringify({ mode: "ai-batch", voice: "የChatGPT ድምፅ", batch: "b2" }).replace(/[\u007f-\uffff]/g, (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
    const put = await fetch(`${base}/api/speakers/${sp}/recordings/n20`, { method: "PUT", body: wav, headers: { "X-Take-Meta": meta } });
    assert.equal((await put.json()).voice, "የChatGPT ድምፅ");
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------- AI batch: spoken markers ----------------
import { splitWithMarkers, dtwDistance, makeFeaturizer } from "./public/dsp.mjs";

/** The marker word: the same waveform every time (like a TTS voice saying "Next"). */
function markerWord(sr = 24000, amp = 0.25) {
  const n = Math.round(0.34 * sr);
  const a = new Float32Array(n);
  let s = 77;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const env = Math.min(1, t / 0.02, (0.34 - t) / 0.02);
    let x = t < 0.24 ? Math.sin(2 * Math.PI * 1100 * t) * 0.6 + Math.sin(2 * Math.PI * 2300 * t) * 0.4 : 0;
    s = (s * 1664525 + 1013904223) >>> 0;
    if (t >= 0.22) x += ((s / 4294967296) * 2 - 1) * 0.8; // "st" hiss
    a[i] = amp * env * x;
  }
  return a;
}
/** A name: varied low voiced sound with harmonics. */
function nameWord(sec, i, sr = 24000) {
  const n = Math.round(sec * sr);
  const a = new Float32Array(n);
  const f = 140 + ((i * 37) % 120);
  for (let k = 0; k < n; k++) {
    const t = k / sr;
    const env = Math.min(1, t / 0.03, (sec - t) / 0.03) * (0.6 + 0.4 * Math.sin(2 * Math.PI * (3 + (i % 3)) * t));
    a[k] = 0.3 * env * (Math.sin(2 * Math.PI * f * t) + 0.5 * Math.sin(2 * Math.PI * 2 * f * t) + 0.25 * Math.sin(2 * Math.PI * (3 + (i % 2)) * f * t));
  }
  return a;
}
/** Builds "marker name marker name ..." with options. Returns { sig, spans } (spans = the names). */
function markerReading(N, { sr = 24000, skipMarker = -1, glued = -1, lead = null, numbers = false, doubleMarkers = false, gap = 0.7 } = {}) {
  const parts = [];
  const spans = [];
  let t = 0;
  let seed = 500;
  const push = (a, isName) => {
    if (isName) spans.push([t, t + a.length / sr]);
    parts.push(a);
    t += a.length / sr;
  };
  const pause = (s) => push(noise(s, 0.0005, sr, seed++), false);
  pause(0.6);
  if (lead) push(lead, false), pause(gap);
  for (let i = 0; i < N; i++) {
    const nm = nameWord(0.5 + ((i * 53) % 40) / 100, i, sr);
    const mk = numbers ? tone(0.22 + ((i * 29) % 20) / 100, 600 + ((i * 131) % 700), 0.25, sr) : markerWord(sr);
    if (doubleMarkers) {
      push(nm, true);
      pause(gap);
      push(mk, false);
      pause(0.12);
      push(mk, false);
      pause(gap);
      continue;
    }
    if (i !== skipMarker) {
      push(mk, false);
      if (i === glued) pause(0.03);
      else pause(gap * 0.7);
    }
    push(nm, true);
    pause(gap);
  }
  return { sig: concat(...parts), spans };
}

test("markers: DTW tells the repeated marker from names", () => {
  const sr = 24000;
  const sig = concat(markerWord(sr), noise(0.3, 0.0005, sr), markerWord(sr), noise(0.3, 0.0005, sr), nameWord(0.6, 1, sr), noise(0.3, 0.0005, sr), nameWord(0.6, 4, sr));
  const feat = makeFeaturizer(sig, sr);
  const m = Math.round(0.34 * sr);
  const g = Math.round(0.3 * sr);
  const f1 = feat(0, m);
  const f2 = feat(m + g, 2 * m + g);
  const n1 = feat(2 * m + 2 * g, 2 * m + 2 * g + 0.6 * sr);
  const n2 = feat(2 * m + 3 * g + 0.6 * sr, sig.length);
  assert.ok(dtwDistance(f1, f2) < 0.5 * dtwDistance(f1, n1), `${dtwDistance(f1, f2)} vs ${dtwDistance(f1, n1)}`);
  assert.ok(dtwDistance(f1, f2) < 0.5 * dtwDistance(n1, n2));
});

test("markers: clean 'Next' alternation -> n names, markers removed", () => {
  const sr = 24000;
  const { sig, spans } = markerReading(12, { sr });
  const res = splitWithMarkers(sig, sr, 12, { mode: "next" });
  assert.equal(res.method, "marker");
  assert.equal(res.markers, 12);
  assertMatches(res, spans, sr);
  assert.equal(res.dropped.filter((d) => d.why === "marker").length, 12);
  for (const p of res.pieces) assert.ok(p.confidence >= EXACT_N_DOUBT, `${p.confidence} ${p.reasons}`);
});

test("markers: repeated Next runs split into n names", () => {
  const sr = 24000;
  const { sig, spans } = markerReading(6, { sr, doubleMarkers: true });
  const res = splitWithMarkers(sig, sr, 6, { mode: "next2" });
  assert.equal(res.method, "marker");
  assert.equal(res.pieces.length, 6);
  assert.ok(res.markers > 0, "repeated markers are removed as marker runs");
  assertMatches(res, spans, sr);
});

test("markers: marker glued to the name is cut off", () => {
  const sr = 24000;
  const { sig, spans } = markerReading(12, { sr, glued: 4 });
  const res = splitWithMarkers(sig, sr, 12, { mode: "next" });
  assert.equal(res.method, "marker");
  assertMatches(res, spans, sr, 0.06);
  assert.ok(res.pieces[4].reasons.some((r) => /marker cut off/.test(r)));
  assert.ok(res.pieces[4].start >= spans[4][0] * sr - 0.06 * sr, "no marker left in the clip");
});

test("markers: one marker missing, extra 'okay' at the start", () => {
  const sr = 24000;
  const miss = markerReading(12, { sr, skipMarker: 6 });
  const r1 = splitWithMarkers(miss.sig, sr, 12, { mode: "next" });
  assert.equal(r1.method, "marker");
  assertMatches(r1, miss.spans, sr);
  assert.ok(r1.pieces[6].confidence < EXACT_N_DOUBT, "name without its marker is doubtful");
  assert.ok(r1.notes.includes("missing_marker"));

  const okay = concat(tone(0.3, 500, 0.25, sr), tone(0.15, 700, 0.25, sr)); // "okay"
  const lead = markerReading(12, { sr, lead: okay });
  const r2 = splitWithMarkers(lead.sig, sr, 12, { mode: "next" });
  assertMatches(r2, lead.spans, sr);
  assert.ok(r2.dropped.some((d) => d.why === "before"));

  // first marker not said at all: the name before the first marker is used
  const first = markerReading(12, { sr, skipMarker: 0 });
  const r3 = splitWithMarkers(first.sig, sr, 12, { mode: "next" });
  assertMatches(r3, first.spans, sr);
});

test("markers: numbers mode and fallback when no marker is found", () => {
  const sr = 24000;
  const { sig, spans } = markerReading(12, { sr, numbers: true });
  const res = splitWithMarkers(sig, sr, 12, { mode: "number" });
  assert.equal(res.method, "marker");
  assertMatches(res, spans, sr);
  assert.equal(res.dropped.filter((d) => d.why === "marker").length, 12);
  // pauses only (no markers said): falls back to the pause method and says so
  const plain = aiReading([{ gap: 0.6 }, ...names()], sr);
  const fb = splitWithMarkers(plain.sig, sr, 12, { mode: "next" });
  assert.equal(fb.method, "pauses");
  assert.ok(fb.notes.includes("marker_not_found"));
  assertMatches(fb, plain.spans, sr);
});

test("AI batch: prompt marker modes and stored marker choice", async () => {
  const items = [
    { code: "n10", geez: "ሃፍቶም", latin: "haftumu" },
    { code: "n16", geez: "ዳኛቸው", latin: "dagnachaw" },
  ];
  const next = buildPrompt(items, { marker: "next" });
  assert.deepEqual(next.split("\n").slice(-4), ["Next", "ሃፍቶም", "Next", "ዳኛቸው"], "Next before every name, also the first");
  assert.match(next, /Before every name, including the first one, say the English word "Next"/);
  assert.match(next, /no numbers/);
  const num = buildPrompt(items, { marker: "number" });
  assert.deepEqual(num.split("\n").slice(-4), ["1", "ሃፍቶም", "2", "ዳኛቸው"]);
  assert.match(num, /number in English/);
  const next2 = buildPrompt(items, { marker: "next2", pauseSec: 3 });
  assert.deepEqual(next2.split("\n").slice(-4), ["ሃፍቶም", "Next. Next.", "ዳኛቸው", "Next. Next."], "Next. Next. after every item");
  assert.match(next2, /3 seconds/);
  assert.doesNotMatch(num, /no numbers/);
  assert.deepEqual(buildPrompt(items).split("\n").slice(-2), ["ሃፍቶም", "ዳኛቸው"], "pause mode stays names only");
  const root = tmpRoot();
  const store = new Store(root, buildItems(NAMES_CSV, AMOUNTS_CSV));
  await store.createSpeaker("S");
  assert.equal((await store.createBatch("S", { kind: "name", codes: ["n10"], marker: "next" })).marker, "next");
  assert.equal((await store.createBatch("S", { kind: "name", codes: ["n10"], marker: "next2", pauseSec: 3 })).marker, "next2");
  assert.equal((await store.createBatch("S", { kind: "name", codes: ["n10"], pauseSec: 3 })).pauseSec, 3);
  assert.equal((await store.createBatch("S", { kind: "name", codes: ["n16"], marker: "nope" })).marker, "pause");
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------- Claude app (Mac) sound stream ----------------
import { encodeFrame, FrameReader, FRAME_AUDIO, FRAME_STATUS, appTapMessage } from "./public/apptap.mjs";
import { macVersionOk } from "./apptap-server.mjs";

test("app sound: frames survive any chunk split", () => {
  const f = new Float32Array([0.5, -0.25, 0.125, 1]);
  const bytes = new Uint8Array([...encodeFrame(FRAME_STATUS, { event: "ready", rate: 48000 }), ...encodeFrame(FRAME_AUDIO, new Uint8Array(f.buffer)), ...encodeFrame(FRAME_STATUS, { event: "ended" })]);
  for (const step of [1, 3, 7, bytes.length]) {
    const st = [];
    const au = [];
    const r = new FrameReader({ onStatus: (s) => st.push(s.event), onAudio: (a) => au.push(...a) });
    for (let o = 0; o < bytes.length; o += step) r.push(bytes.subarray(o, o + step));
    assert.deepEqual(st, ["ready", "ended"], `step ${step}`);
    assert.deepEqual(au, [0.5, -0.25, 0.125, 1], `step ${step}`);
  }
  assert.match(appTapMessage({ event: "waiting" }), /Claude app/);
  assert.equal(macVersionOk("23.2.0"), true);
  assert.equal(macVersionOk("23.1.0"), false);
  assert.equal(macVersionOk("24.0.0"), true);
});

async function readAppStream(base, target) {
  const r = await fetch(base + "/api/apptap/stream", { method: "POST", body: JSON.stringify({ target }) });
  assert.equal(r.status, 200);
  const st = [];
  const au = [];
  const reader = new FrameReader({ onStatus: (s) => st.push(s), onAudio: (a) => au.push(...a) });
  reader.push(new Uint8Array(await r.arrayBuffer()));
  return { st, au };
}

test("app sound: server streams a helper's sound and status, and passes the target", async () => {
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.cpSync(new URL("./public", import.meta.url), path.join(root, "public"), { recursive: true });
  fs.writeFileSync(path.join(root, "data", "items.json"), JSON.stringify(buildItems(NAMES_CSV, AMOUNTS_CSV)));
  // Fake helper: echoes its arguments, says waiting/ready, writes 3 floats split across odd byte chunks.
  const fake = path.join(root, "fake-helper.mjs");
  fs.writeFileSync(
    fake,
    `const a = process.argv.slice(2);
if (a.includes("boom")) { process.stderr.write(JSON.stringify({ event: "error", message: "no tap" }) + "\\n"); process.exit(1); }
process.stderr.write(JSON.stringify({ event: "waiting", args: a }) + "\\n");
process.stderr.write("not json\\n" + JSON.stringify({ event: "ready", rate: 24000 }) + "\\n");
const b = Buffer.from(new Float32Array([0.25, -0.5, 0.75]).buffer);
process.stdout.write(b.subarray(0, 5));
setTimeout(() => { process.stdout.write(b.subarray(5)); setTimeout(() => process.exit(0), 50); }, 50);
`,
  );
  const server = await createServer({ root, appTapCmd: [process.execPath, fake] });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const { st, au } = await readAppStream(base, "claude");
    assert.deepEqual(st.map((s) => s.event), ["waiting", "ready", "ended"]);
    assert.deepEqual(st[0].args, ["record", "--match", "claude"]);
    assert.equal(st[1].rate, 24000);
    assert.deepEqual(au, [0.25, -0.5, 0.75]);
    const all = await readAppStream(base, "all");
    assert.deepEqual(all.st[0].args, ["record", "--all"]);
    const bad = await readAppStream(base, "evil; rm -rf");
    assert.deepEqual(bad.st[0].args, ["record", "--match", "claude"], "unknown target falls back to claude");
    // cross-site POST is refused
    const evil = await fetch(base + "/api/apptap/stream", { method: "POST", body: "{}", headers: { Origin: "http://evil.example" } });
    assert.equal(evil.status, 403);
    const info = await (await fetch(base + "/api/info")).json();
    assert.equal(info.appTap.mac, process.platform === "darwin");
  } finally {
    server.close();
  }
  // A helper that fails: the error reaches the page, then the stream ends.
  const server2 = await createServer({ root, appTapCmd: [process.execPath, fake, "boom"] });
  await new Promise((r) => server2.listen(0, "127.0.0.1", r));
  try {
    const { st } = await readAppStream(`http://127.0.0.1:${server2.address().port}`, "claude");
    assert.deepEqual(st.map((s) => s.event), ["error", "ended"]);
    assert.equal(st[0].message, "no tap");
  } finally {
    server2.close();
  }
  // Without a helper on Windows/Linux: a clear "Mac only" message.
  if (process.platform !== "darwin") {
    const server3 = await createServer({ root });
    await new Promise((r) => server3.listen(0, "127.0.0.1", r));
    try {
      const { st } = await readAppStream(`http://127.0.0.1:${server3.address().port}`, "claude");
      assert.match(st[0].message, /only on a Mac/);
    } finally {
      server3.close();
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
});
