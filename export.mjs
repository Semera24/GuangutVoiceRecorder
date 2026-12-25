#!/usr/bin/env node
// Export one speaker's approved recordings, optionally with a voice effect. Originals stay untouched.
// Usage:
//   node export.mjs --speaker Yonas                       (no effect)
//   node export.mjs --speaker Yonas --preset deeper       (none | deeper | brighter | child)
//   node export.mjs --speaker Yonas --pitch +2 --speed 1.0
//   flags: --no-keep-duration (plain resample: pitch and speed change together)
//          --no-mp3 (skip ffmpeg)   --include-retake (also export items marked "needs retake")
import { exportSpeaker, loadItems } from "./lib.mjs";
import { VOICE_PRESETS } from "./public/dsp.mjs";

const args = process.argv.slice(2);
const get = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const has = (name) => args.includes(name);

const speaker = get("--speaker");
if (!speaker || has("--help")) {
  console.log("Usage: node export.mjs --speaker <name> [--preset none|deeper|brighter|child] [--pitch <semitones>] [--speed <0.5-2>] [--no-keep-duration] [--no-mp3] [--include-retake]");
  console.log("Presets:", Object.entries(VOICE_PRESETS).map(([k, v]) => `${k} (${v.semitones >= 0 ? "+" : ""}${v.semitones})`).join(", "));
  process.exit(speaker ? 0 : 1);
}
const pitch = get("--pitch");
const speed = get("--speed");
const items = await loadItems();
if (!items) {
  console.error("data/items.json missing - run: node import.mjs");
  process.exit(1);
}
try {
  const r = await exportSpeaker({
    items,
    speaker,
    preset: get("--preset"),
    semitones: pitch === undefined ? undefined : Number(pitch),
    speed: speed === undefined ? 1 : Number(speed),
    keepDuration: !has("--no-keep-duration"),
    mp3: !has("--no-mp3"),
    includeRetake: has("--include-retake"),
    log: (m) => console.log(m),
  });
  console.log(`Exported ${r.count} clips to ${r.outDir} (pitch ${r.semitones >= 0 ? "+" : ""}${r.semitones} st, speed ${r.speed}, keep duration ${r.keepDuration}).`);
  console.log(r.ffmpeg ? `MP3: ${r.mp3} files via ${r.ffmpeg}` : "MP3: none (WAV only)");
  if (r.skipped) console.log(`Skipped ${r.skipped} (needs retake or missing file).`);
  for (const n of r.notes) console.log("Note:", n);
} catch (e) {
  console.error("Export failed:", e.message);
  process.exit(1);
}
