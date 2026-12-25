// Pure audio helpers shared by the browser (recording) and Node (export, tests).
// No dependencies. All sample buffers are mono Float32Array in [-1, 1].

export const TARGET_SAMPLE_RATE = 24000;
export const TARGET_PEAK_DB = -3;

export const dbToGain = (db) => Math.pow(10, db / 20);
export const gainToDb = (g) => (g > 0 ? 20 * Math.log10(g) : -Infinity);

export function peakOf(samples, start = 0, end = samples.length) {
  let p = 0;
  for (let i = start; i < end; i++) {
    const a = Math.abs(samples[i]);
    if (a > p) p = a;
  }
  return p;
}

export function rmsOf(samples, start = 0, end = samples.length) {
  const n = end - start;
  if (n <= 0) return 0;
  let s = 0;
  for (let i = start; i < end; i++) s += samples[i] * samples[i];
  return Math.sqrt(s / n);
}

/** Per-frame RMS (10 ms frames by default). */
export function frameRms(samples, sampleRate, frameMs = 10) {
  const size = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
  const count = Math.ceil(samples.length / size);
  const out = new Float32Array(count);
  for (let f = 0; f < count; f++) {
    out[f] = rmsOf(samples, f * size, Math.min(samples.length, (f + 1) * size));
  }
  return { rms: out, size };
}

/**
 * Find speech by frame energy and cut leading/trailing silence, keeping padMs on each side.
 * Threshold adapts to the take: max(noise floor + 12 dB, loudest frame - 40 dB, -60 dBFS).
 */
export function trimSilence(samples, sampleRate, { padMs = 80, frameMs = 10 } = {}) {
  const { rms, size } = frameRms(samples, sampleRate, frameMs);
  if (rms.length === 0) return { samples: new Float32Array(0), start: 0, end: 0, found: false, thresholdDb: 0 };
  const sorted = Array.from(rms).sort((a, b) => a - b);
  const noise = sorted[Math.floor(sorted.length * 0.1)];
  const loud = sorted[sorted.length - 1];
  const thresholdDb = Math.max(gainToDb(noise) + 12, gainToDb(loud) - 40, -60);
  const thr = dbToGain(thresholdDb);
  let first = -1;
  let last = -1;
  for (let f = 0; f < rms.length; f++) {
    if (rms[f] >= thr) {
      if (first < 0) first = f;
      last = f;
    }
  }
  if (first < 0) return { samples: new Float32Array(0), start: 0, end: 0, found: false, thresholdDb };
  const pad = Math.round((sampleRate * padMs) / 1000);
  const start = Math.max(0, first * size - pad);
  const end = Math.min(samples.length, (last + 1) * size + pad);
  const voicedMs = (((last + 1 - first) * size) / sampleRate) * 1000;
  const voicedStart = first * size;
  const voicedEnd = Math.min(samples.length, (last + 1) * size);
  return { samples: samples.slice(start, end), start, end, found: true, thresholdDb, voicedMs, voicedStart, voicedEnd };
}

/** Short linear fade in/out so trimmed edges never click. */
export function fadeEdges(samples, sampleRate, ms = 5) {
  const n = Math.min(Math.floor(samples.length / 2), Math.round((sampleRate * ms) / 1000));
  for (let i = 0; i < n; i++) {
    const g = i / n;
    samples[i] *= g;
    samples[samples.length - 1 - i] *= g;
  }
  return samples;
}

/** Scale so the peak hits targetDb. Gain is capped (maxGainDb) so near-silence is not blown up. */
export function normalizePeak(samples, targetDb = TARGET_PEAK_DB, maxGainDb = 36) {
  const peak = peakOf(samples);
  if (peak === 0) return { samples: samples.slice(), gainDb: 0 };
  const gainDb = Math.min(maxGainDb, targetDb - gainToDb(peak));
  const g = dbToGain(gainDb);
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) out[i] = Math.max(-1, Math.min(1, samples[i] * g));
  return { samples: out, gainDb };
}

/** Band-limited resampling with a Hann-windowed sinc kernel (works for up- and down-sampling). */
export function resample(samples, fromRate, toRate, halfWidth = 16) {
  if (fromRate === toRate) return samples.slice();
  return resampleByRatio(samples, fromRate / toRate, halfWidth);
}

/**
 * Read the input at `step` input samples per output sample (step > 1 = shorter / higher pitch).
 * Output length = round(len / step). Low-pass cutoff follows the step to avoid aliasing.
 */
export function resampleByRatio(samples, step, halfWidth = 16) {
  const outLen = Math.max(0, Math.round(samples.length / step));
  const out = new Float32Array(outLen);
  const cutoff = Math.min(1, 1 / step) * 0.95;
  const reach = Math.ceil(halfWidth / cutoff);
  for (let j = 0; j < outLen; j++) {
    const x = j * step;
    const center = Math.floor(x);
    let acc = 0;
    let wsum = 0;
    for (let i = center - reach + 1; i <= center + reach; i++) {
      if (i < 0 || i >= samples.length) continue;
      const t = x - i;
      const u = t * cutoff;
      const sinc = u === 0 ? 1 : Math.sin(Math.PI * u) / (Math.PI * u);
      const w = 0.5 + 0.5 * Math.cos((Math.PI * t) / (reach + 1));
      const k = sinc * w;
      acc += samples[i] * k;
      wsum += k;
    }
    out[j] = wsum !== 0 ? acc / wsum : 0;
  }
  return out;
}

/**
 * WSOLA time stretch: output length ≈ len * factor, pitch unchanged.
 * 30 ms Hann frames, 50% overlap, ±10 ms similarity search.
 */
export function timeStretch(samples, sampleRate, factor) {
  if (Math.abs(factor - 1) < 1e-6 || samples.length === 0) return samples.slice();
  const N = Math.max(64, Math.round(sampleRate * 0.03) & ~1);
  const Hs = N / 2;
  const Ha = Hs / factor;
  const tol = Math.round(sampleRate * 0.01);
  const outLen = Math.round(samples.length * factor);
  const out = new Float32Array(outLen + 2 * N);
  const wsum = new Float32Array(outLen + 2 * N);
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
  const src = (i) => (i >= 0 && i < samples.length ? samples[i] : 0);
  let prev = 0;
  for (let k = 0; ; k++) {
    const outPos = k * Hs;
    if (outPos >= outLen) break;
    const nominal = Math.round(k * Ha);
    let best = nominal;
    if (k > 0) {
      const tmpl = prev + Hs; // natural continuation of the previous frame
      let bestScore = -Infinity;
      for (let c = nominal - tol; c <= nominal + tol; c++) {
        let score = 0;
        for (let i = 0; i < N; i += 2) score += src(tmpl + i) * src(c + i);
        if (score > bestScore) {
          bestScore = score;
          best = c;
        }
      }
    }
    for (let i = 0; i < N; i++) {
      out[outPos + i] += src(best + i) * win[i];
      wsum[outPos + i] += win[i];
    }
    prev = best;
  }
  const res = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) res[i] = wsum[i] > 1e-3 ? out[i] / wsum[i] : out[i];
  return res;
}

/**
 * Pitch (semitones) and speed change. With keepDuration the length changes only by speed
 * (WSOLA + resample); without it a plain resample changes pitch and speed together.
 */
export function pitchSpeed(samples, sampleRate, { semitones = 0, speed = 1, keepDuration = true } = {}) {
  const r = Math.pow(2, semitones / 12);
  if (!(speed > 0)) throw new Error("speed must be > 0");
  if (Math.abs(r - 1) < 1e-6 && Math.abs(speed - 1) < 1e-6) return samples.slice();
  if (!keepDuration) return resampleByRatio(samples, r * speed);
  const stretched = timeStretch(samples, sampleRate, r / speed);
  if (Math.abs(r - 1) < 1e-6) return stretched;
  return resampleByRatio(stretched, r);
}

export const VOICE_PRESETS = {
  none: { semitones: 0, label: "None (original voice)" },
  deeper: { semitones: -2, label: "Deeper (-2 semitones)" },
  brighter: { semitones: 2, label: "Brighter (+2 semitones)" },
  child: { semitones: 5, label: "Child-like (+5, may sound robotic)", warning: "+5 semitones may sound robotic" },
};

export const LIMITS = {
  name: { maxSec: 2.5 },
  amount: { maxSec: 4 },
  minSec: 0.15,
};

/**
 * Full processing of one take: trim, quality checks, normalise, fade, resample.
 * kind: "name" | "amount". Returns samples at TARGET_SAMPLE_RATE plus warnings.
 */
export function processTake(raw, sampleRate, kind = "name", { outRate = TARGET_SAMPLE_RATE } = {}) {
  const warnings = [];
  let clippedCount = 0;
  for (let i = 0; i < raw.length; i++) if (Math.abs(raw[i]) >= 0.999) clippedCount++;
  const trim = trimSilence(raw, sampleRate);
  if (!trim.found || trim.samples.length === 0) {
    return { samples: new Float32Array(0), sampleRate: outRate, durationMs: 0, warnings: ["no_speech"], stats: {} };
  }
  const speechPeakDb = gainToDb(peakOf(trim.samples));
  const speechRmsDb = gainToDb(rmsOf(trim.samples));
  // Noise floor: RMS of the trimmed-away parts (if there is enough of it).
  let nsum = 0;
  let ncount = 0;
  for (let i = 0; i < trim.start; i++) (nsum += raw[i] * raw[i]), ncount++;
  for (let i = trim.end; i < raw.length; i++) (nsum += raw[i] * raw[i]), ncount++;
  const noiseDb = ncount > sampleRate * 0.05 ? gainToDb(Math.sqrt(nsum / ncount)) : null;

  if (speechPeakDb < -30 || speechRmsDb < -42) warnings.push("too_quiet");
  if (clippedCount >= 3) warnings.push("clipped");
  if (noiseDb !== null && (noiseDb > -45 || speechRmsDb - noiseDb < 20)) warnings.push("noisy");

  let { samples } = normalizePeak(trim.samples, TARGET_PEAK_DB);
  fadeEdges(samples, sampleRate);
  if (outRate !== sampleRate) samples = resample(samples, sampleRate, outRate);
  const durationMs = Math.round((samples.length / outRate) * 1000);
  // Length checks use the spoken part only (without the 80 ms padding on each side).
  const maxSec = kind === "amount" ? LIMITS.amount.maxSec : LIMITS.name.maxSec;
  if (trim.voicedMs > maxSec * 1000) warnings.push("too_long");
  if (trim.voicedMs < LIMITS.minSec * 1000) warnings.push("too_short");
  return {
    samples,
    sampleRate: outRate,
    durationMs,
    warnings,
    stats: {
      speechPeakDb: round1(speechPeakDb),
      speechRmsDb: round1(speechRmsDb),
      noiseDb: noiseDb === null ? null : round1(noiseDb),
      voicedMs: Math.round(trim.voicedMs),
      speechStartMs: Math.round((trim.voicedStart / sampleRate) * 1000),
      speechEndMs: Math.round((trim.voicedEnd / sampleRate) * 1000),
      clippedCount,
    },
  };
}

const round1 = (x) => Math.round(x * 10) / 10;

export const WARNING_TEXT = {
  no_speech: "No speech found - try again",
  too_quiet: "Too quiet - move closer or speak up",
  clipped: "Clipped (distorted) - move back a little or lower mic gain",
  noisy: "Background noise - find a quieter spot",
  too_long: "Too long - say only the one word",
  too_short: "Too short - was the whole word captured?",
  cut_start: "Starts right at the beginning - the start may be cut off",
  cut_end: "Still talking when time ran out - the end may be cut off",
  lead_removed: "A bit of the previous word was removed from the start",
};

/** 16-bit PCM mono WAV. Returns Uint8Array. */
export function encodeWav(samples, sampleRate) {
  const dataLen = samples.length * 2;
  const buf = new ArrayBuffer(44 + dataLen);
  const v = new DataView(buf);
  const str = (o, s) => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
  };
  str(0, "RIFF");
  v.setUint32(4, 36 + dataLen, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, "data");
  v.setUint32(40, dataLen, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, s < 0 ? Math.round(s * 32768) : Math.round(s * 32767), true);
  }
  return new Uint8Array(buf);
}

/** Decode a PCM WAV (8/16/24/32-bit int or 32-bit float, any channel count → mono mix). */
export function decodeWav(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const tag = (o) => String.fromCharCode(u8[o], u8[o + 1], u8[o + 2], u8[o + 3]);
  if (u8.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a WAV file");
  let o = 12;
  let fmt = null;
  while (o + 8 <= u8.length) {
    const id = tag(o);
    const size = v.getUint32(o + 4, true);
    const body = o + 8;
    if (id === "fmt ") {
      fmt = {
        format: v.getUint16(body, true),
        channels: v.getUint16(body + 2, true),
        sampleRate: v.getUint32(body + 4, true),
        bits: v.getUint16(body + 14, true),
      };
    } else if (id === "data") {
      if (!fmt) throw new Error("WAV data before fmt");
      const bps = fmt.bits / 8;
      const frames = Math.floor(Math.min(size, u8.length - body) / (bps * fmt.channels));
      const out = new Float32Array(frames);
      for (let f = 0; f < frames; f++) {
        let acc = 0;
        for (let c = 0; c < fmt.channels; c++) {
          const p = body + (f * fmt.channels + c) * bps;
          let s;
          if (fmt.format === 3 && fmt.bits === 32) s = v.getFloat32(p, true);
          else if (fmt.bits === 16) s = v.getInt16(p, true) / 32768;
          else if (fmt.bits === 8) s = (u8[p] - 128) / 128;
          else if (fmt.bits === 24) s = (((u8[p] | (u8[p + 1] << 8) | (u8[p + 2] << 16)) << 8) >> 8) / 8388608;
          else if (fmt.bits === 32) s = v.getInt32(p, true) / 2147483648;
          else throw new Error(`unsupported WAV bit depth ${fmt.bits}`);
          acc += s;
        }
        out[f] = acc / fmt.channels;
      }
      return { sampleRate: fmt.sampleRate, channels: fmt.channels, bits: fmt.bits, samples: out };
    }
    o = body + size + (size & 1);
  }
  throw new Error("WAV has no data chunk");
}

// ---------- timed mode / long-recording helpers ----------

/**
 * Voiced regions by frame energy. Same adaptive threshold as trimSilence unless thresholdDb is given.
 * Runs closer together than minGapMs are merged; regions with less than minRegionMs of voiced
 * frames are dropped (clicks, breaths). Region start/end are sample indices without padding.
 */
export function voicedRegions(samples, sampleRate, { frameMs = 10, minGapMs = 250, minRegionMs = 60, thresholdDb } = {}) {
  const { rms, size } = frameRms(samples, sampleRate, frameMs);
  if (rms.length === 0) return { regions: [], thresholdDb: 0 };
  let thrDb = thresholdDb;
  if (!Number.isFinite(thrDb)) {
    const sorted = Array.from(rms).sort((a, b) => a - b);
    const noise = sorted[Math.floor(sorted.length * 0.1)];
    const loud = sorted[sorted.length - 1];
    thrDb = Math.max(gainToDb(noise) + 12, gainToDb(loud) - 40, -60);
  }
  const thr = dbToGain(thrDb);
  const gapFrames = Math.max(1, Math.round(minGapMs / frameMs));
  const runs = [];
  let cur = null;
  for (let f = 0; f < rms.length; f++) {
    if (rms[f] < thr) continue;
    if (cur && f - cur.last <= gapFrames) {
      cur.last = f;
      cur.voiced++;
    } else {
      cur = { first: f, last: f, voiced: 1 };
      runs.push(cur);
    }
  }
  const regions = runs
    .filter((r) => r.voiced * frameMs >= minRegionMs)
    .map((r) => ({
      start: r.first * size,
      end: Math.min(samples.length, (r.last + 1) * size),
      voicedMs: r.voiced * frameMs,
    }));
  return { regions, thresholdDb: thrDb };
}

/**
 * Split one long recording (names read in order with pauses) into pieces.
 * Pieces are padded by padMs on each side, but never past the middle of the gap to a neighbour.
 */
export function splitOnSilence(samples, sampleRate, { minSilenceMs = 400, minSpeechMs = 120, padMs = 150 } = {}) {
  const { regions } = voicedRegions(samples, sampleRate, { minGapMs: minSilenceMs, minRegionMs: minSpeechMs });
  const pad = Math.round((sampleRate * padMs) / 1000);
  return regions.map((r, i) => {
    const prevEnd = i > 0 ? regions[i - 1].end : 0;
    const nextStart = i < regions.length - 1 ? regions[i + 1].start : samples.length;
    const lo = i > 0 ? Math.ceil((prevEnd + r.start) / 2) : 0;
    const hi = i < regions.length - 1 ? Math.floor((r.end + nextStart) / 2) : samples.length;
    return {
      start: Math.max(lo, r.start - pad),
      end: Math.min(hi, r.end + pad),
      voicedStart: r.start,
      voicedEnd: r.end,
      voicedMs: Math.round(((r.end - r.start) / sampleRate) * 1000),
    };
  });
}

/**
 * Judge one timed-mode window. raw = all audio of the window (including any overtime).
 * skipStartMs ignores the beep at the start. noiseFloorDb (from the live mic) helps tell
 * "nothing said" from "said quietly".
 * verdict: "ok" | "check" | "missed"; reasons = why it is not ok.
 */
export function analyzeWindow(raw, sampleRate, { kind = "name", skipStartMs = 0, noiseFloorDb = null, edgeMs = 100, outRate = TARGET_SAMPLE_RATE } = {}) {
  const skip = Math.min(raw.length, Math.round((sampleRate * skipStartMs) / 1000));
  let body = raw.subarray(skip);
  let offset = skip;
  const edge = Math.round((sampleRate * edgeMs) / 1000);
  const extra = [];
  // A short blob right at the start followed by a pause is the tail of the previous word: drop it.
  const vr = voicedRegions(body, sampleRate, { minGapMs: 150, minRegionMs: 30 });
  if (vr.regions.length >= 2 && vr.regions[0].start <= edge) {
    const [r0, r1] = vr.regions;
    const rest = vr.regions.slice(1).reduce((n, r) => n + r.voicedMs, 0);
    if (rest >= 150 && r0.voicedMs < rest) {
      const cut = Math.round((r0.end + r1.start) / 2);
      body = body.subarray(cut);
      offset += cut;
      extra.push("lead_removed");
    }
  }
  const res = processTake(body, sampleRate, kind, { outRate });
  const missed = (why) => ({ verdict: "missed", reasons: [why], warnings: [why], samples: new Float32Array(0), sampleRate: outRate, durationMs: 0, stats: res.stats || {} });
  if (res.warnings.includes("no_speech")) return missed("no_speech");
  const st = res.stats;
  if (st.voicedMs < 100) return missed("no_speech");
  if (Number.isFinite(noiseFloorDb) && st.speechPeakDb < noiseFloorDb + 18) return missed("no_speech");
  const warnings = [...extra, ...res.warnings];
  const startSample = Math.round((st.speechStartMs / 1000) * sampleRate);
  const endSample = Math.round((st.speechEndMs / 1000) * sampleRate);
  if (startSample <= edge) warnings.push("cut_start");
  if (body.length - endSample <= edge) warnings.push("cut_end");
  const reasons = warnings.filter((w) => ["clipped", "too_quiet", "too_short", "cut_start", "cut_end"].includes(w));
  const offMs = (offset / sampleRate) * 1000;
  return {
    verdict: reasons.length ? "check" : "ok",
    reasons,
    warnings,
    samples: res.samples,
    sampleRate: res.sampleRate,
    durationMs: res.durationMs,
    stats: st,
    speechStartMs: Math.round(st.speechStartMs + offMs),
    speechEndMs: Math.round(st.speechEndMs + offMs),
  };
}

// ---------- AI batch mode: split a recording into a KNOWN number of words ----------

const median = (arr) => {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Doubtful below this confidence (0..1). */
export const EXACT_N_DOUBT = 0.7;

/**
 * Split a recording of an AI voice reading a known list into exactly `n` pieces.
 *
 * 1. Adaptive threshold from the noise floor (10th percentile frame) and the loud level (99th).
 * 2. Voiced "atoms" are grouped into pieces; the pause that still counts as "inside one word" adapts
 *    to the reader's typical pause between words.
 * 3. Edge chatter ("Sure, here are the names ...", "Let me know if ...") may be dropped: every way of
 *    dropping 0-3 pieces at the start and the end is tried, the rest is forced to n pieces (too many:
 *    tiny noise is dropped first, then the two pieces with the shortest gap are merged; too few: the
 *    longest piece is split at its deepest internal dip), and the layout that best fits a steady
 *    "word, pause, word" pattern wins. Dropping a piece that looks like a word costs a lot; dropping a
 *    piece much longer than the words (a sentence) costs little.
 * 4. Each piece gets a confidence (0..1) and reasons; below EXACT_N_DOUBT it is doubtful.
 *
 * Returns { pieces: [{ start, end, voicedStart, voicedEnd, voicedMs, confidence, reasons, forced }],
 *           dropped: [{ voicedStart, voicedEnd, voicedMs, why }], natural, thresholdDb, notes }.
 * start/end include padding (never past the middle of the gap to a neighbour).
 */
export function splitExactN(samples, sampleRate, n, { dropChatter = true, maxEdgeDrop = 3, padMs = 150, frameMs = 10 } = {}) {
  n = Math.max(1, Math.floor(n));
  const { rms, size } = frameRms(samples, sampleRate, frameMs);
  const empty = { pieces: [], dropped: [], natural: 0, thresholdDb: 0, notes: ["no_speech"] };
  if (!rms.length) return empty;
  const sorted = Array.from(rms).sort((a, b) => a - b);
  const noiseDb = gainToDb(sorted[Math.floor(sorted.length * 0.1)]);
  const loudDb = gainToDb(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))]);
  const thresholdDb = Math.max(noiseDb + 10, loudDb - 35, -60);
  const atoms = voicedRegions(samples, sampleRate, { frameMs, minGapMs: 80, minRegionMs: 40, thresholdDb }).regions;
  if (!atoms.length) return { ...empty, thresholdDb };
  const sec = (x) => x / sampleRate;

  // typical pause between words = median of the (n-1) largest gaps between atoms
  const gaps = [];
  for (let i = 1; i < atoms.length; i++) gaps.push(sec(atoms[i].start - atoms[i - 1].end));
  const topGaps = gaps.slice().sort((a, b) => b - a).slice(0, Math.max(1, n - 1));
  const typGap = topGaps.length ? median(topGaps) : 1;
  const intraGap = Math.min(0.5, Math.max(0.15, 0.45 * typGap));

  // natural pieces
  let natural = [];
  for (const a of atoms) {
    const last = natural[natural.length - 1];
    if (last && sec(a.start - last.end) < intraGap) last.end = a.end;
    else natural.push({ start: a.start, end: a.end });
  }
  natural = natural.map((p) => ({ ...p, peak: peakOf(samples, p.start, p.end), forced: null }));

  const len = (p) => sec(p.end - p.start);
  const splitAtDip = (p) => {
    const f0 = Math.ceil(p.start / size) + 15; // keep 150 ms on each side
    const f1 = Math.floor(p.end / size) - 15;
    if (f1 - f0 < 1) return null;
    let best = -1;
    let bestCost = Infinity;
    for (let f = f0; f <= f1; f++) {
      const sm = (rms[f - 1] + rms[f] + rms[f + 1]) / 3;
      const rel = (f - f0) / (f1 - f0);
      const cost = sm * (1 + 0.6 * Math.abs(rel - 0.5));
      if (cost < bestCost) (bestCost = cost), (best = f);
    }
    // widen the cut over the quiet frames around the dip so neither half keeps the pause
    const thr = dbToGain(thresholdDb);
    let qa = best;
    let qb = best;
    if (rms[best] < thr) {
      while (qa - 1 > f0 - 15 && rms[qa - 1] < thr) qa--;
      while (qb + 1 < f1 + 15 && rms[qb + 1] < thr) qb++;
    }
    const cutA = qa * size;
    const cutB = Math.min(p.end, (qb + 1) * size);
    const parts = [
      { start: p.start, end: cutA, peak: peakOf(samples, p.start, cutA), forced: "split" },
      { start: cutB, end: p.end, peak: peakOf(samples, cutB, p.end), forced: "split" },
    ];
    parts.silentGap = rms[best] < thr;
    return parts;
  };

  /** Bring a list of pieces to exactly n (if possible). Returns { list, merges, mergeGap, splits, noise }. */
  const forceCount = (core) => {
    const list = core.map((p) => ({ ...p }));
    let merges = 0;
    let mergeGap = 0;
    let splits = 0;
    const noise = [];
    while (list.length > n) {
      const med = median(list.map(len));
      let shortest = 0;
      for (let i = 1; i < list.length; i++) if (len(list[i]) < len(list[shortest])) shortest = i;
      if (len(list[shortest]) < Math.max(0.15, 0.3 * med)) {
        noise.push(...list.splice(shortest, 1));
        continue;
      }
      let bi = 0;
      let bg = Infinity;
      for (let i = 0; i + 1 < list.length; i++) {
        const g = sec(list[i + 1].start - list[i].end);
        if (g < bg) (bg = g), (bi = i);
      }
      const a = list[bi];
      const b = list[bi + 1];
      list.splice(bi, 2, { start: a.start, end: b.end, peak: Math.max(a.peak, b.peak), forced: "merged" });
      merges++;
      mergeGap += bg;
    }
    while (list.length < n) {
      // Prefer a piece with a real (silent) gap inside - two words run together - then the longest.
      const med = median(list.map(len)) || 0.001;
      let li = -1;
      let liScore = -Infinity;
      let liParts = null;
      for (let i = 0; i < list.length; i++) {
        if (len(list[i]) < 0.4) continue;
        const parts = splitAtDip(list[i]);
        if (!parts) continue;
        const score = len(list[i]) / med + (parts.silentGap ? 2 : 0);
        if (score > liScore) (liScore = score), (li = i), (liParts = parts);
      }
      if (li < 0) break;
      list.splice(li, 1, ...liParts);
      splits++;
    }
    return { list, merges, mergeGap, splits, noise };
  };

  const layoutCost = (r, droppedPieces, coreMed) => {
    const d = r.list.map(len);
    const med = median(d) || 0.001;
    let cost = 50 * Math.abs(r.list.length - n);
    for (const x of d) cost += Math.max(0, Math.abs(Math.log(Math.max(0.02, x) / med)) - 0.47);
    const g = [];
    for (let i = 1; i < r.list.length; i++) g.push(Math.max(0.02, sec(r.list[i].start - r.list[i - 1].end)));
    const medG = median(g) || 1;
    for (const x of g) cost += 0.5 * Math.max(0, Math.abs(Math.log(x / medG)) - 0.5);
    cost += r.merges + (4 * r.mergeGap) / medG;
    cost += 1.5 * r.splits;
    cost += 0.5 * r.noise.length;
    // Dropped edge pieces close together form one stretch of talk ("Sure! ... here are the names").
    // A stretch much longer than a word is cheap to drop; a word-sized one is expensive.
    for (const side of droppedPieces) {
      let block = null;
      const blocks = [];
      for (const p of side) {
        if (block && sec(p.start - block.end) < 0.6 * medG) block.end = p.end;
        else blocks.push((block = { start: p.start, end: p.end }));
      }
      for (const b of blocks) {
        const ratio = len(b) / (coreMed || med);
        cost += ratio >= 2 ? 0.3 : ratio >= 1.7 ? 2.5 : ratio < 0.35 ? 1 : 4;
      }
    }
    return cost;
  };

  const m = natural.length;
  const maxDrop = dropChatter ? Math.min(maxEdgeDrop, Math.max(0, m - 1)) : 0;
  const layouts = [];
  for (let L = 0; L <= maxDrop; L++) {
    for (let T = 0; T <= maxDrop; T++) {
      if (L + T >= m) continue;
      const core = natural.slice(L, m - T);
      const coreMed = median(core.map(len));
      const r = forceCount(core);
      const droppedPieces = [natural.slice(0, L), natural.slice(m - T)];
      layouts.push({ cost: layoutCost(r, droppedPieces, coreMed), L, T, r });
    }
  }
  // stable: on a tie the earlier layout (fewer pieces dropped at the start) wins
  const ranked = layouts.map((x, i) => ({ ...x, i })).sort((a, b) => a.cost - b.cost || a.i - b.i);
  const best = ranked[0];
  const { L, T, r } = best;
  // A close runner-up that starts at a different piece means the words may be off by one
  // (e.g. a short "Okay." at the start or "Done." at the end looks just like a name).
  const rival = ranked.find((x) => x !== best && x.L - x.T !== L - T && x.r.list.length === n && x.cost - best.cost < 2);
  const edgeAmbiguous = !!rival && r.list.length === n;
  const list = r.list;

  // confidence
  const d = list.map(len);
  const med = median(d) || 0.001;
  const g = [];
  for (let i = 1; i < list.length; i++) g.push(sec(list[i].start - list[i - 1].end));
  const medG = median(g) || 1;
  const medPeakDb = gainToDb(median(list.map((p) => p.peak)));
  const pad = Math.round((sampleRate * padMs) / 1000);
  const pieces = list.map((p, i) => {
    const reasons = [];
    let c = 1;
    const ratio = d[i] / med;
    if (p.forced === "merged") (c -= 0.35), reasons.push("two pieces joined to fit the count");
    if (p.forced === "split") (c -= 0.35), reasons.push("cut out of a longer piece to fit the count");
    if (d[i] < 0.2) (c -= 0.4), reasons.push("very short");
    else if (ratio < 0.45) (c -= 0.35), reasons.push("much shorter than the others");
    else if (ratio < 0.6) (c -= 0.15), reasons.push("shorter than the others");
    if (d[i] > 2.5) (c -= 0.35), reasons.push("too long for one name");
    else if (ratio > 2) (c -= 0.35), reasons.push("much longer than the others");
    else if (ratio > 1.6) (c -= 0.15), reasons.push("longer than the others");
    const nb = [d[i - 1], d[i + 1]].filter((x) => x !== undefined);
    if (nb.length) {
      const nr = d[i] / (nb.reduce((s, x) => s + x, 0) / nb.length);
      if ((nr > 2.2 || nr < 0.45) && !reasons.some((x) => /others|very short|too long/.test(x))) (c -= 0.15), reasons.push("odd length next to its neighbours");
    }
    const gb = i > 0 ? g[i - 1] : null;
    const ga = i < g.length ? g[i] : null;
    if (list.length >= 4 && !p.forced && [gb, ga].some((x) => x !== null && x < 0.4 * medG)) (c -= 0.2), reasons.push("pause to a neighbour is unusually short");
    if (medPeakDb - gainToDb(p.peak) > 12) (c -= 0.2), reasons.push("much quieter than the others");
    const prevEnd = i > 0 ? list[i - 1].end : 0;
    const nextStart = i < list.length - 1 ? list[i + 1].start : samples.length;
    const lo = i > 0 ? Math.ceil((prevEnd + p.start) / 2) : 0;
    const hi = i < list.length - 1 ? Math.floor((p.end + nextStart) / 2) : samples.length;
    return {
      start: Math.max(lo, p.start - pad),
      end: Math.min(hi, p.end + pad),
      voicedStart: p.start,
      voicedEnd: p.end,
      voicedMs: Math.round(d[i] * 1000),
      confidence: Math.round(Math.max(0, Math.min(1, c)) * 100) / 100,
      reasons,
      forced: p.forced,
    };
  });
  if (edgeAmbiguous) {
    for (const i of [0, pieces.length - 1]) {
      pieces[i].confidence = Math.round(Math.max(0, pieces[i].confidence - 0.35) * 100) / 100;
      pieces[i].reasons.push("words may be off by one - an extra short piece at the start or end");
    }
  }
  // first/last piece must not swallow the dropped chatter through padding
  if (pieces.length && L > 0) pieces[0].start = Math.max(pieces[0].start, Math.ceil((natural[L - 1].end + list[0].start) / 2));
  if (pieces.length && T > 0) pieces[pieces.length - 1].end = Math.min(pieces[pieces.length - 1].end, Math.floor((list[list.length - 1].end + natural[m - T].start) / 2));
  const dropped = [
    ...natural.slice(0, L).map((p) => ({ voicedStart: p.start, voicedEnd: p.end, voicedMs: Math.round(len(p) * 1000), why: "before" })),
    ...r.noise.map((p) => ({ voicedStart: p.start, voicedEnd: p.end, voicedMs: Math.round(len(p) * 1000), why: "noise" })),
    ...natural.slice(m - T).map((p) => ({ voicedStart: p.start, voicedEnd: p.end, voicedMs: Math.round(len(p) * 1000), why: "after" })),
  ].sort((a, b) => a.voicedStart - b.voicedStart);
  const notes = [];
  if (pieces.length < n) notes.push("too_few");
  if (r.merges) notes.push("merged");
  if (r.splits) notes.push("split");
  if (L || T) notes.push("chatter");
  if (edgeAmbiguous) notes.push("edge_ambiguous");
  return { pieces, dropped, natural: m, thresholdDb, typicalGapMs: Math.round(medG * 1000), notes };
}

// ---------- AI batch mode: spoken markers ("Next" / numbers) between names ----------

/** In-place radix-2 FFT (re/im Float64Array, length a power of two). */
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
}

/**
 * Spectral-shape features for a stretch of audio: one vector per 10 ms frame with the log energy in
 * 16 log-spaced bands (150 Hz - 6 kHz) minus its mean, so loudness does not matter, only the sound.
 * A loose stand-in for MFCCs; good enough to recognise the same word said again by the same voice.
 */
export function makeFeaturizer(samples, sampleRate) {
  const k = Math.max(1, Math.floor(sampleRate / 16000));
  const rate = sampleRate / k;
  const ds = new Float32Array(Math.floor(samples.length / k));
  for (let i = 0; i < ds.length; i++) {
    let s = 0;
    for (let j = 0; j < k; j++) s += samples[i * k + j];
    ds[i] = s / k;
  }
  const size = rate > 24000 ? 1024 : 512;
  const hop = Math.max(1, Math.round(rate * 0.01));
  const win = new Float64Array(size);
  for (let i = 0; i < size; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size);
  const BANDS = 16;
  const lo = 150;
  const hi = Math.min(6000, rate * 0.47);
  const edges = [];
  for (let b = 0; b <= BANDS; b++) edges.push(Math.max(1, Math.round(((lo * Math.pow(hi / lo, b / BANDS)) / rate) * size)));
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  /** Features for sample range [start, end) of the ORIGINAL signal. */
  return (start, end) => {
    const a = Math.floor(start / k);
    const b = Math.max(a + 1, Math.floor(end / k));
    const frames = [];
    for (let f = a; f === a || f + size <= b; f += hop) {
      for (let i = 0; i < size; i++) {
        const x = f + i < b && f + i < ds.length ? ds[f + i] : 0;
        re[i] = x * win[i];
        im[i] = 0;
      }
      fft(re, im);
      const v = new Float32Array(BANDS);
      let mean = 0;
      for (let band = 0; band < BANDS; band++) {
        let e = 1e-10;
        for (let i = edges[band]; i < Math.max(edges[band] + 1, edges[band + 1]); i++) e += re[i] * re[i] + im[i] * im[i];
        v[band] = Math.log(e);
        mean += v[band];
      }
      mean /= BANDS;
      for (let band = 0; band < BANDS; band++) v[band] -= mean;
      frames.push(v);
    }
    return frames;
  };
}

/** DTW distance between two feature sequences, normalised by path length, plus a length mismatch term. */
export function dtwDistance(A, B) {
  const m = A.length;
  const n = B.length;
  if (!m || !n) return Infinity;
  const band = Math.max(Math.abs(m - n) + 2, Math.ceil(Math.max(m, n) * 0.3));
  let prev = new Float64Array(n + 1).fill(Infinity);
  let cur = new Float64Array(n + 1).fill(Infinity);
  prev[0] = 0;
  for (let i = 1; i <= m; i++) {
    cur.fill(Infinity);
    const jc = Math.round((i * n) / m);
    for (let j = Math.max(1, jc - band); j <= Math.min(n, jc + band); j++) {
      const a = A[i - 1];
      const b = B[j - 1];
      let d = 0;
      for (let q = 0; q < a.length; q++) d += (a[q] - b[q]) * (a[q] - b[q]);
      d = Math.sqrt(d);
      cur[j] = d + Math.min(prev[j - 1], prev[j], cur[j - 1]);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[n] / (m + n) + 0.5 * Math.abs(Math.log(m / n));
}

/**
 * Split an AI reading with a spoken marker before every name ("Next, <name>, Next, <name> ..." or
 * "1, <name>, 2, <name> ...") into exactly n names, with the markers removed.
 *
 * mode "next": the repeated marker word is the same sound every time, so it forms the tightest
 *   cluster of pieces. A template (the medoid of that cluster) is learned and every piece is scored
 *   against it with DTW. A marker run straight into the name ("Next Abebe") is found by sliding the
 *   template over the start (and end) of a longer piece and cutting right after it.
 * mode "number": numbers all differ, so markers are told apart by being short and by alternating
 *   with the names.
 * The labels (lead-in talk / marker / name / end talk) are decoded with a small Viterbi pass that
 * expects marker-name alternation. Each marker opens a slot for one name; extra sounds in a slot
 * (a filler "okay") are removed; a slot holding two names (a forgotten marker) is split; a name read
 * before the first marker is used when a name is missing. If no marker can be found the pause method
 * (splitExactN) is used and notes include "marker_not_found".
 * Returns the same shape as splitExactN, plus method ("marker" | "pauses") and markers (count).
 * Dropped pieces have why: "marker" | "filler" | "before" | "after".
 */
export function splitWithMarkers(samples, sampleRate, n, { mode = "next", padMs = 150, frameMs = 10 } = {}) {
  n = Math.max(1, Math.floor(n));
  // next2 uses the same repeated-marker recognition as next; the prompt places the
  // marker run after each item, which is equivalent to a marker run before the next item.
  if (mode === "next2") mode = "next";
  const fallback = (why) => {
    const r = splitExactN(samples, sampleRate, n, { padMs, frameMs });
    return { ...r, method: "pauses", markers: 0, notes: [...r.notes, why] };
  };
  const { rms, size } = frameRms(samples, sampleRate, frameMs);
  if (!rms.length) return fallback("marker_not_found");
  const sorted = Array.from(rms).sort((a, b) => a - b);
  const noiseDb = gainToDb(sorted[Math.floor(sorted.length * 0.1)]);
  const loudDb = gainToDb(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))]);
  const thresholdDb = Math.max(noiseDb + 10, loudDb - 35, -60);
  const thr = dbToGain(thresholdDb);
  const atoms = voicedRegions(samples, sampleRate, { frameMs, minGapMs: 80, minRegionMs: 40, thresholdDb }).regions;
  if (atoms.length < 2) return fallback("marker_not_found");
  const sec = (x) => x / sampleRate;
  const gaps = [];
  for (let i = 1; i < atoms.length; i++) gaps.push(sec(atoms[i].start - atoms[i - 1].end));
  const typGap = median(gaps.slice().sort((a, b) => b - a).slice(0, Math.max(1, 2 * n - 1))) || 0.8;
  const intraGap = Math.min(0.3, Math.max(0.12, 0.4 * typGap));
  let pieces = [];
  for (const a of atoms) {
    const last = pieces[pieces.length - 1];
    if (last && sec(a.start - last.end) < intraGap) last.end = a.end;
    else pieces.push({ start: a.start, end: a.end });
  }
  const natural = pieces.length;
  const len = (p) => sec(p.end - p.start);
  const feat = makeFeaturizer(samples, sampleRate);
  const hopS = Math.max(1, Math.floor(sampleRate / 16000)) * Math.max(1, Math.round((sampleRate / Math.max(1, Math.floor(sampleRate / 16000))) * 0.01));
  for (const p of pieces) p.f = feat(p.start, p.end);

  // ---- marker template (mode next) ----
  let template = null;
  let mThr = 0;
  if (mode === "next") {
    const cand = pieces.map((p, i) => i).filter((i) => len(pieces[i]) >= 0.1 && len(pieces[i]) <= 1.2);
    if (cand.length < 3) return fallback("marker_not_found");
    const D = new Map();
    const dist = (i, j) => {
      const key = i < j ? `${i}:${j}` : `${j}:${i}`;
      if (!D.has(key)) D.set(key, i === j ? 0 : dtwDistance(pieces[i].f, pieces[j].f));
      return D.get(key);
    };
    const kNear = Math.max(2, Math.floor(n / 2));
    let seed = -1;
    let seedScore = Infinity;
    for (const i of cand) {
      const ds = cand.filter((j) => j !== i).map((j) => dist(i, j)).sort((a, b) => a - b).slice(0, kNear);
      const sc = ds.reduce((s, x) => s + x, 0) / ds.length;
      if (sc < seedScore) (seedScore = sc), (seed = i);
    }
    const near = cand.slice().sort((a, b) => dist(seed, a) - dist(seed, b)).slice(0, kNear + 1);
    let medoid = seed;
    let best = Infinity;
    for (const i of near) {
      const s = near.reduce((acc, j) => acc + dist(i, j), 0);
      if (s < best) (best = s), (medoid = i);
    }
    // threshold at the biggest jump in the sorted distances to the medoid
    const ds = pieces.map((p, i) => (i === medoid ? 0 : dtwDistance(pieces[medoid].f, p.f)));
    const sd = ds.slice().sort((a, b) => a - b);
    const kMin = Math.max(2, Math.ceil(n / 3));
    const kMax = Math.min(sd.length - 1, n + 6);
    let jump = 0;
    let kBest = -1;
    for (let k = kMin; k <= kMax; k++) {
      const r = (sd[k] + 0.05) / (sd[k - 1] + 0.05);
      if (r > jump) (jump = r), (kBest = k);
    }
    if (kBest < 0 || jump < 1.3) return fallback("marker_not_found");
    mThr = Math.sqrt((sd[kBest - 1] + 0.05) * (sd[kBest] + 0.05));
    template = pieces[medoid];
    const tLen = template.f.length;
    pieces.forEach((p, i) => (p.m = ds[i] / mThr));
    // a real marker alternates with the names: members should rarely sit next to each other
    const members = pieces.map((p) => p.m <= 1);
    const nMem = members.filter(Boolean).length;
    let adjacent = 0;
    for (let i = 1; i < members.length; i++) if (members[i] && members[i - 1]) adjacent++;
    if (nMem > 1.6 * n + 2 || adjacent > Math.max(1, 0.25 * nMem)) return fallback("marker_not_found");

    // ---- markers glued to a name: "Next Abebe" / "Abebe next" ----
    const out = [];
    for (const p of pieces) {
      if (p.m <= 1 || p.f.length < tLen * 1.4 + 15) {
        out.push(p);
        continue;
      }
      const tryCut = (fromStart) => {
        let bestE = -1;
        let bestD = Infinity;
        for (let e = Math.round(tLen * 0.6); e <= Math.min(p.f.length - 15, Math.round(tLen * 1.5)); e++) {
          const seg = fromStart ? p.f.slice(0, e) : p.f.slice(p.f.length - e);
          const d = dtwDistance(template.f, seg) / mThr;
          if (d < bestD) (bestD = d), (bestE = e);
        }
        return { e: bestE, d: bestD };
      };
      const head = tryCut(true);
      const tail = tryCut(false);
      const useHead = head.d <= tail.d;
      const hit = useHead ? head : tail;
      if (hit.e < 0 || hit.d > 0.9) {
        out.push(p);
        continue;
      }
      // cut at the frame boundary, then move the name edge to its first / last loud frame
      const cut = useHead ? p.start + hit.e * hopS : p.end - hit.e * hopS;
      const fr = (s) => Math.min(rms.length - 1, Math.max(0, Math.floor(s / size)));
      let markerPart;
      let namePart;
      if (useHead) {
        let s = fr(cut);
        while (s < fr(p.end) && rms[s] < thr) s++;
        markerPart = { start: p.start, end: cut, m: hit.d, glued: true };
        namePart = { start: Math.max(cut, s * size), end: p.end, m: 9, cutStart: true };
      } else {
        let s = fr(cut);
        while (s > fr(p.start) && rms[s] < thr) s--;
        namePart = { start: p.start, end: Math.min(cut, (s + 1) * size), m: 9, cutEnd: true };
        markerPart = { start: cut, end: p.end, m: hit.d, glued: true };
      }
      namePart.f = feat(namePart.start, namePart.end);
      markerPart.f = [];
      out.push(...(useHead ? [markerPart, namePart] : [namePart, markerPart]));
    }
    pieces = out;
  }

  // ---- emissions ----
  const P = pieces.length;
  const costM = new Float64Array(P);
  const costX = new Float64Array(P);
  if (mode === "next") {
    pieces.forEach((p, i) => {
      costM[i] = p.m <= 1 ? 0 : Math.min(5, (p.m - 1) * 4);
      costX[i] = p.m >= 1 ? 0 : Math.min(5, (1 - p.m) * 4);
    });
  } else {
    // numbers: two-means on log length; markers are the short class
    const ld = pieces.map((p) => Math.log(Math.max(0.05, len(p))));
    let c1 = Math.min(...ld);
    let c2 = Math.max(...ld);
    for (let it = 0; it < 20; it++) {
      const a = ld.filter((x) => Math.abs(x - c1) <= Math.abs(x - c2));
      const b = ld.filter((x) => Math.abs(x - c1) > Math.abs(x - c2));
      if (!a.length || !b.length) break;
      c1 = a.reduce((s, x) => s + x, 0) / a.length;
      c2 = b.reduce((s, x) => s + x, 0) / b.length;
    }
    if (c2 - c1 < Math.log(1.25)) return fallback("marker_not_found");
    const mid = (c1 + c2) / 2;
    const spread = Math.max(0.12, (c2 - c1) / 2);
    ld.forEach((x, i) => {
      const z = (x - mid) / spread;
      costM[i] = Math.max(0, Math.min(2.5, z * 0.8 + 0.1));
      costX[i] = Math.max(0, Math.min(2.5, -z * 0.8 + 0.1));
    });
  }

  // ---- Viterbi over states 0 lead-in, 1 marker, 2 name, 3 end talk ----
  const INF = Infinity;
  // numbers carry little sound evidence, so the alternation itself must weigh more
  const brk = mode === "number" ? 2.5 : 1;
  const T = [
    [0, 0, 0.8, INF],
    [INF, 0.8 * brk, 0, 0.5],
    [INF, 0, 1.0 * brk, 0],
    [INF, INF, INF, 0],
  ];
  const start = [0, 0, 0.8, INF];
  const emit = (s, i) => (s === 1 ? costM[i] : s === 2 ? costX[i] : costX[i] + 0.4);
  let score = start.map((c, s) => c + emit(s, 0));
  const back = [];
  for (let i = 1; i < P; i++) {
    const ns = [INF, INF, INF, INF];
    const bp = [0, 0, 0, 0];
    for (let s = 0; s < 4; s++)
      for (let r = 0; r < 4; r++) {
        const c = score[r] + T[r][s];
        if (c < ns[s]) (ns[s] = c), (bp[s] = r);
      }
    for (let s = 0; s < 4; s++) ns[s] += emit(s, i);
    back.push(bp);
    score = ns;
  }
  const endCost = [INF, 0.5, 0, 0];
  let last = 0;
  for (let s = 1; s < 4; s++) if (score[s] + endCost[s] < score[last] + endCost[last]) last = s;
  const labels = new Array(P);
  labels[P - 1] = last;
  for (let i = P - 1; i > 0; i--) labels[i - 1] = back[i - 1][labels[i]];
  const markerCount = labels.filter((l) => l === 1).length;
  if (markerCount < Math.max(2, Math.ceil(n / 3))) return fallback("marker_not_found");

  // ---- slots: each marker run opens a slot; names inside slots ----
  const lead = [];
  const tailTalk = [];
  const markers = [];
  const slots = [];
  let curSlot = null;
  pieces.forEach((p, i) => {
    const l = labels[i];
    p.cm = costM[i];
    if (l === 0 || (l === 2 && !curSlot)) lead.push(p);
    else if (l === 1) {
      markers.push(p);
      if (!curSlot || curSlot.x.length) slots.push((curSlot = { marker: p, x: [] }));
      else curSlot.marker = p;
    } else if (l === 2) curSlot.x.push(p);
    else tailTalk.push(p);
  });
  const chunksOf = (list) => {
    const ch = [];
    for (const p of list) {
      const c = ch[ch.length - 1];
      if (c && sec(p.start - c.end) < 0.3 && !p.cutStart) (c.end = p.end), (c.parts += 1), (c.cutEnd = p.cutEnd || c.cutEnd);
      else ch.push({ start: p.start, end: p.end, parts: 1, cutStart: !!p.cutStart, cutEnd: !!p.cutEnd });
    }
    return ch;
  };
  const slotChunks = slots.filter((s) => s.x.length).map((s) => ({ marker: s.marker, chunks: chunksOf(s.x) }));
  const single = slotChunks.filter((s) => s.chunks.length === 1).map((s) => len(s.chunks[0]));
  const medName = median(single.length ? single : slotChunks.flatMap((s) => s.chunks.map(len))) || 0.6;
  const names = [];
  const fillers = [];
  for (const s of slotChunks) {
    const ok = s.chunks.filter((c) => len(c) <= 2.2 * medName);
    const pool = ok.length ? ok : s.chunks;
    let pick = pool[0];
    for (const c of pool) if (Math.abs(Math.log(len(c) / medName)) < Math.abs(Math.log(len(pick) / medName))) pick = c;
    names.push({ ...pick, marker: s.marker, reasons: [], forced: null, hadFiller: s.chunks.length > 1 });
    for (const c of s.chunks) if (c !== pick) fillers.push({ ...c, why: c.start > pick.start && slotChunks[slotChunks.length - 1] === s && len(c) > 1.5 * medName ? "after" : "filler", slot: s });
  }
  const leadChunks = chunksOf(lead);
  const notes = [];
  const byTime = () => names.sort((a, b) => a.start - b.start);
  // too few: a name read before the first marker, then a second name inside one slot
  if (names.length < n && leadChunks.length) {
    const c = leadChunks[leadChunks.length - 1];
    if (len(c) <= 2.2 * medName && len(c) >= 0.15) {
      leadChunks.pop();
      names.push({ ...c, marker: null, reasons: ["no marker before it"], forced: null });
      byTime();
      notes.push("first_without_marker");
    }
  }
  // end talk that is name-sized right after the list may be a last name read without its marker
  const tailChunks = chunksOf(tailTalk);
  if (names.length < n && tailChunks.length) {
    const c = tailChunks[0];
    const prev = names[names.length - 1];
    if (len(c) <= 2.2 * medName && len(c) >= 0.2 && (!prev || c.start > prev.end)) {
      tailChunks.shift();
      names.push({ ...c, marker: null, reasons: ["no marker before it"], forced: null });
      byTime();
      notes.push("missing_marker");
    }
  }
  while (names.length < n) {
    const cands = fillers.filter((f) => f.why === "filler" && len(f) >= 0.2 && len(f) <= 2.2 * medName);
    if (!cands.length) break;
    const f = cands.reduce((a, b) => (len(b) > len(a) ? b : a));
    fillers.splice(fillers.indexOf(f), 1);
    const nm = { start: f.start, end: f.end, marker: null, reasons: [], forced: null, cutStart: f.cutStart, cutEnd: f.cutEnd };
    names.push(nm);
    byTime();
    // of the two names in that slot, the later one is the one whose marker was not said
    const pair = names.filter((x) => x === nm || x.marker === f.slot.marker).sort((x, y) => x.start - y.start);
    pair.forEach((x, k) => {
      x.marker = k === 0 ? f.slot.marker : null;
      if (k > 0) x.reasons.push("no marker before it - two names in one slot?");
    });
    notes.push("missing_marker");
  }
  while (names.length < n) {
    // a piece taken for a marker that does not sound / look like one is probably a name
    const cands = markers.filter((p) => p.cm > (mode === "number" ? 0.15 : 0.5) && len(p) >= 0.2);
    if (!cands.length) break;
    const p = cands.reduce((a, b) => (b.cm > a.cm ? b : a));
    markers.splice(markers.indexOf(p), 1);
    for (const x of names) if (x.marker === p) (x.marker = null), x.reasons.push("no marker before it");
    names.push({ start: p.start, end: p.end, marker: null, reasons: ["was taken for a marker at first"], forced: "relabel" });
    byTime();
    notes.push("relabelled");
  }
  while (names.length < n) {
    // last resort: cut the longest name at its quietest point
    let li = -1;
    names.forEach((x, i) => {
      if (len(x) >= 0.4 && (li < 0 || len(x) > len(names[li]))) li = i;
    });
    if (li < 0) break;
    const x = names[li];
    const f0 = Math.ceil(x.start / size) + 15;
    const f1 = Math.floor(x.end / size) - 15;
    if (f1 - f0 < 1) break;
    let bf = f0;
    for (let f = f0; f <= f1; f++) if (rms[f] < rms[bf]) bf = f;
    const a = { ...x, end: bf * size, forced: "split", reasons: [...x.reasons] };
    const b = { ...x, start: Math.min(x.end, (bf + 1) * size), marker: null, forced: "split", reasons: [...x.reasons] };
    names.splice(li, 1, a, b);
    notes.push("split");
  }
  while (names.length > n) {
    // too many: drop the least likely name (no marker before it first, then the shortest)
    let wi = 0;
    const bad = (x) => (x.marker ? 0 : 10) + Math.abs(Math.log(len(x) / medName));
    names.forEach((x, i) => {
      if (bad(x) > bad(names[wi])) wi = i;
    });
    const [x] = names.splice(wi, 1);
    fillers.push({ start: x.start, end: x.end, why: "filler" });
    notes.push("dropped_extra");
  }

  // ---- confidence + padding ----
  const d = names.map(len);
  const med = median(d) || 0.001;
  const peaks = names.map((x) => peakOf(samples, x.start, x.end));
  const medPeakDb = gainToDb(median(peaks));
  const pad = Math.round((sampleRate * padMs) / 1000);
  const edgesAll = [...pieces.map((p) => [p.start, p.end])].sort((a, b) => a[0] - b[0]);
  const out = names.map((x, i) => {
    const reasons = [...x.reasons];
    let c = 1;
    if (!x.marker && i > 0) c -= 0.35;
    else if (!x.marker) c -= 0.15;
    if (x.marker && mode === "next" && x.marker.m > 0.7) (c -= 0.1), reasons.push("marker before it is unclear");
    if (x.forced === "split") (c -= 0.35), reasons.push("cut out of a longer piece to fit the count");
    if (x.forced === "relabel") c -= 0.35;
    if (x.cutStart || x.cutEnd) (c -= 0.05), reasons.push("marker cut off right next to it");
    if (x.hadFiller) (c -= 0.1), reasons.push("an extra sound was removed next to it");
    const ratio = d[i] / med;
    if (d[i] < 0.2) (c -= 0.4), reasons.push("very short");
    else if (ratio < 0.45) (c -= 0.35), reasons.push("much shorter than the others");
    else if (ratio < 0.6) (c -= 0.15), reasons.push("shorter than the others");
    if (d[i] > 2.5) (c -= 0.35), reasons.push("too long for one name");
    else if (ratio > 2) (c -= 0.35), reasons.push("much longer than the others");
    else if (ratio > 1.6) (c -= 0.15), reasons.push("longer than the others");
    if (medPeakDb - gainToDb(peaks[i]) > 12) (c -= 0.2), reasons.push("much quieter than the others");
    // padding never reaches into any neighbouring sound (marker, filler, other name)
    let prevEnd = 0;
    let nextStart = samples.length;
    for (const [s, e] of edgesAll) {
      if (e <= x.start && e > prevEnd) prevEnd = e;
      if (s >= x.end && s < nextStart) nextStart = s;
    }
    const lo = x.cutStart ? x.start : prevEnd > 0 ? Math.ceil((prevEnd + x.start) / 2) : 0;
    const hi = x.cutEnd ? x.end : nextStart < samples.length ? Math.floor((x.end + nextStart) / 2) : samples.length;
    return {
      start: Math.max(lo, x.start - pad),
      end: Math.min(hi, x.end + pad),
      voicedStart: x.start,
      voicedEnd: x.end,
      voicedMs: Math.round(d[i] * 1000),
      confidence: Math.round(Math.max(0, Math.min(1, c)) * 100) / 100,
      reasons,
      forced: x.forced,
    };
  });
  const drop = (p, why) => ({ voicedStart: p.start, voicedEnd: p.end, voicedMs: Math.round(len(p) * 1000), why });
  const dropped = [
    ...markers.map((p) => drop(p, "marker")),
    ...fillers.map((p) => drop(p, p.why)),
    ...leadChunks.map((p) => drop(p, "before")),
    ...tailChunks.map((p) => drop(p, "after")),
  ].sort((a, b) => a.voicedStart - b.voicedStart);
  if (out.length < n) notes.push("too_few");
  if (lead.length && leadChunks.length) notes.push("chatter");
  // Numbers give no sound template, so any repair means the order may have slipped: say so.
  if (mode === "number" && notes.some((x) => ["missing_marker", "relabelled", "split", "dropped_extra"].includes(x))) notes.push("order_uncertain");
  return { pieces: out, dropped, natural, thresholdDb, typicalGapMs: Math.round(typGap * 1000), notes: [...new Set(notes)], method: "marker", markers: markerCount };
}
