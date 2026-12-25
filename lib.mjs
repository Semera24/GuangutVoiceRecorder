// Node-side helpers: CSV import, path safety, atomic saves, status.json, export.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { decodeWav, encodeWav, normalizePeak, pitchSpeed, VOICE_PRESETS, TARGET_PEAK_DB } from "./public/dsp.mjs";
import { PENDING_REASONS } from "./public/timed.mjs";
import { BATCH, BATCH_ID_RE, SCRIPTS, MARKERS } from "./public/batch.mjs";

/** Free-text label such as "ChatGPT voice": printable, trimmed, at most 60 characters. */
export function cleanLabel(v) {
  return String(v ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
}

export const ROOT = path.dirname(fileURLToPath(import.meta.url));

export function paths(root = ROOT) {
  return {
    root,
    data: path.join(root, "data"),
    items: path.join(root, "data", "items.json"),
    clips: path.join(root, "data", "clips"),
    recordings: path.join(root, "recordings"),
    export: path.join(root, "export"),
    public: path.join(root, "public"),
  };
}

// ---------- CSV ----------

/** RFC-4180-ish CSV parser (quotes, doubled quotes, CRLF, UTF-8 BOM). Returns array of row arrays. */
export function parseCsv(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  let row = [];
  let field = "";
  let inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"') {
        if (text[i + 1] === '"') (field += '"'), i++;
        else inQ = false;
      } else field += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ",") row.push(field), (field = "");
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  if (field !== "" || row.length) row.push(field), rows.push(row);
  return rows.filter((r) => !(r.length === 1 && r[0] === ""));
}

/** Rows → objects keyed by the header row. */
export function csvObjects(text) {
  const [header, ...rows] = parseCsv(text);
  return rows.map((r) => Object.fromEntries(header.map((h, i) => [h.trim(), (r[i] ?? "").trim()])));
}

export const codeFromFile = (file) => path.posix.basename(String(file).replace(/\\/g, "/")).replace(/\.[^.]+$/, "");

export function csvField(v) {
  const s = String(v ?? "");
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Build the item list from names.csv + amounts.csv text.
 * Names keep CSV order (the priority order; no usage counts exist). Amounts are grouped by
 * prefix (a, c, h, k, p … in first-seen order) and sorted numerically inside each group.
 * An optional priority list (codes) moves those codes to the front, in that order.
 */
export function buildItems(namesCsv, amountsCsv, priority = []) {
  const names = csvObjects(namesCsv).map((r) => ({
    code: codeFromFile(r.file),
    kind: "name",
    geez: r.geez,
    latin: r.latin_spellings || "",
  }));
  const amountsRaw = csvObjects(amountsCsv).map((r) => ({
    code: codeFromFile(r.file),
    kind: "amount",
    geez: r.text,
    latin: "",
  }));
  const prefixOrder = [];
  for (const a of amountsRaw) {
    const p = a.code.replace(/\d+$/, "");
    if (!prefixOrder.includes(p)) prefixOrder.push(p);
  }
  const num = (c) => Number(c.replace(/^\D+/, "")) || 0;
  const amounts = amountsRaw.sort((x, y) => {
    const px = prefixOrder.indexOf(x.code.replace(/\d+$/, ""));
    const py = prefixOrder.indexOf(y.code.replace(/\d+$/, ""));
    return px - py || num(x.code) - num(y.code);
  });
  const all = [...names, ...amounts];
  for (const it of all) {
    if (!CODE_RE.test(it.code)) throw new Error(`bad code in CSV: ${it.code}`);
  }
  const seen = new Set();
  for (const it of all) {
    if (seen.has(it.code)) throw new Error(`duplicate code in CSV: ${it.code}`);
    seen.add(it.code);
  }
  if (priority.length) {
    const rank = new Map(priority.map((c, i) => [c, i]));
    const byRank = (list) =>
      list
        .map((it, i) => ({ it, r: rank.has(it.code) ? rank.get(it.code) : priority.length + i }))
        .sort((a, b) => a.r - b.r)
        .map((x) => x.it);
    return { names: byRank(names), amounts: byRank(amounts) };
  }
  return { names, amounts };
}

// ---------- validation / path safety ----------

/** Structural code check. names.csv uses n…, amounts.csv uses a/c/h/k/p…; membership is checked too. */
export const CODE_RE = /^[a-z]\d+$/;
export const SPEAKER_RE = /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,39}$/u;

export function isSafeSpeaker(name) {
  if (typeof name !== "string") return false;
  if (name.includes("..") || /[\\/:*?"<>|\0]/.test(name)) return false;
  if (name !== name.trim()) return false;
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name)) return false;
  return SPEAKER_RE.test(name);
}

/** Valid if structurally safe AND (when a code set is given) present in the CSV list. */
export function isSafeCode(code, knownCodes) {
  if (typeof code !== "string" || code.includes("..") || /[\\/]/.test(code)) return false;
  if (!CODE_RE.test(code)) return false;
  return knownCodes ? knownCodes.has(code) : true;
}

/** Join and verify the result stays inside base (belt and braces on top of the regexes). */
export function safeJoin(base, ...parts) {
  const p = path.resolve(base, ...parts);
  const b = path.resolve(base);
  if (p !== b && !p.startsWith(b + path.sep)) throw new Error("path escapes base");
  return p;
}

// ---------- atomic file writes ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function atomicWrite(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  const fh = await fsp.open(tmp, "w");
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
  // Windows can refuse the rename briefly if a reader (e.g. the audio player) has the file open.
  for (let attempt = 0; ; attempt++) {
    try {
      await fsp.rename(tmp, file);
      return;
    } catch (err) {
      if (attempt >= 20 || !["EPERM", "EBUSY", "EACCES"].includes(err.code)) {
        await fsp.rm(tmp, { force: true });
        throw err;
      }
      await sleep(50);
    }
  }
}

export async function readJson(file, fallback) {
  try {
    return JSON.parse(await fsp.readFile(file, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return fallback;
    throw err;
  }
}

// ---------- speaker store ----------

export class Store {
  constructor(root = ROOT, items = null) {
    this.p = paths(root);
    this.items = items;
    this.knownCodes = items ? new Set([...items.names, ...items.amounts].map((i) => i.code)) : null;
    this.queues = new Map(); // speaker -> promise chain (serialises status.json writes)
  }

  speakerDir(speaker) {
    if (!isSafeSpeaker(speaker)) throw httpError(400, "invalid speaker name");
    return safeJoin(this.p.recordings, speaker);
  }

  checkCode(code) {
    if (!isSafeCode(code, this.knownCodes)) throw httpError(400, "invalid or unknown code");
    return code;
  }

  serial(speaker, fn) {
    const prev = this.queues.get(speaker) || Promise.resolve();
    const next = prev.then(fn, fn);
    this.queues.set(
      speaker,
      next.catch(() => {}),
    );
    return next;
  }

  async listSpeakers() {
    await fsp.mkdir(this.p.recordings, { recursive: true });
    const ents = await fsp.readdir(this.p.recordings, { withFileTypes: true });
    const out = [];
    for (const e of ents) {
      if (!e.isDirectory() || !isSafeSpeaker(e.name)) continue;
      const dir = safeJoin(this.p.recordings, e.name);
      const consent = await readJson(path.join(dir, "consent.json"), null);
      const status = await readJson(path.join(dir, "status.json"), {});
      out.push({ name: e.name, consent, summary: summarize(status) });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  async createSpeaker(name) {
    const dir = this.speakerDir(name);
    await fsp.mkdir(dir, { recursive: true });
    const statusFile = path.join(dir, "status.json");
    if (!fs.existsSync(statusFile)) await atomicWrite(statusFile, "{}\n");
    return { name };
  }

  async getConsent(speaker) {
    return readJson(path.join(this.speakerDir(speaker), "consent.json"), null);
  }

  async setConsent(speaker, { agree, signedName, text }) {
    if (agree !== true) throw httpError(400, "consent checkbox must be ticked");
    const dir = this.speakerDir(speaker);
    if (!fs.existsSync(dir)) throw httpError(404, "no such speaker");
    const signed = String(signedName || "").trim().slice(0, 100);
    if (!signed) throw httpError(400, "please type your name");
    const consent = { speaker, signedName: signed, agreed: true, text: String(text || ""), date: new Date().toISOString() };
    await atomicWrite(path.join(dir, "consent.json"), JSON.stringify(consent, null, 2) + "\n");
    return consent;
  }

  async getStatus(speaker) {
    const dir = this.speakerDir(speaker);
    return readJson(path.join(dir, "status.json"), {});
  }

  /**
   * Save one take. The code is the item that was on screen when Accept was pressed; it is
   * validated against the CSV list and used directly as the filename.
   */
  async saveRecording(speaker, code, wavBytes, meta = {}) {
    const dir = this.speakerDir(speaker);
    this.checkCode(code);
    if (!fs.existsSync(dir)) throw httpError(404, "no such speaker");
    const consent = await this.getConsent(speaker);
    if (!consent?.agreed) throw httpError(403, "consent not given for this speaker");
    const wav = decodeWav(wavBytes); // throws on garbage
    const durationMs = Math.round((wav.samples.length / wav.sampleRate) * 1000);
    const mode = ["manual", "timed", "import", "ai-batch"].includes(meta.mode) ? meta.mode : "manual";
    const flag = meta.flag === "check" ? "check" : null;
    // AI batch takes carry the voice label and batch id so AI-voice clips stay distinguishable.
    const source = {};
    if (mode === "ai-batch") {
      const voice = cleanLabel(meta.voice);
      if (voice) source.voice = voice;
      if (typeof meta.batch === "string" && BATCH_ID_RE.test(meta.batch)) source.batch = meta.batch;
    }
    return this.serial(speaker, async () => {
      await atomicWrite(safeJoin(dir, `${code}.wav`), wavBytes);
      const statusFile = path.join(dir, "status.json");
      const status = await readJson(statusFile, {});
      status[code] = {
        status: "approved",
        at: new Date().toISOString(),
        durationMs,
        warnings: Array.isArray(meta.warnings) ? meta.warnings.map(String).slice(0, 10) : [],
        ...(Number.isFinite(meta.workMs) ? { workMs: Math.max(0, Math.min(120000, Math.round(meta.workMs))) } : {}),
        takes: (status[code]?.takes || 0) + 1,
        reviewed: false,
        mode,
        ...source,
        ...(flag ? { flag } : {}),
      };
      await atomicWrite(statusFile, JSON.stringify(status, null, 1) + "\n");
      // Retake queue: a take that needs a check waits for the retake round; a good take leaves it.
      await this.#editPending(dir, (pending) => {
        if (flag) pending[code] = { reason: "check", at: new Date().toISOString() };
        else delete pending[code];
      });
      return status[code];
    });
  }

  // ---------- timed mode: retake queue (recordings/<speaker>/timed.json) ----------

  async #readTimed(dir) {
    const t = await readJson(path.join(dir, "timed.json"), {});
    if (!t.pending || typeof t.pending !== "object") t.pending = {};
    return t;
  }

  async #editPending(dir, fn) {
    const t = await this.#readTimed(dir);
    const before = JSON.stringify(t.pending);
    fn(t.pending);
    if (JSON.stringify(t.pending) === before) return t;
    t.updatedAt = new Date().toISOString();
    await atomicWrite(path.join(dir, "timed.json"), JSON.stringify(t, null, 1) + "\n");
    return t;
  }

  async getTimed(speaker) {
    const dir = this.speakerDir(speaker);
    const t = await this.#readTimed(dir);
    return { pending: t.pending };
  }

  /**
   * Add codes to / remove codes from the retake queue.
   * set: { code: "missed" | "bad" | "check" }, clear: [code, ...]
   */
  async updateTimed(speaker, { set = {}, clear = [] } = {}) {
    const dir = this.speakerDir(speaker);
    if (!fs.existsSync(dir)) throw httpError(404, "no such speaker");
    if (typeof set !== "object" || set === null || Array.isArray(set)) throw httpError(400, "set must be an object");
    if (!Array.isArray(clear)) throw httpError(400, "clear must be a list");
    const entries = Object.entries(set);
    if (entries.length + clear.length > 5000) throw httpError(400, "too many codes");
    for (const [code, reason] of entries) {
      this.checkCode(code);
      if (!PENDING_REASONS.includes(reason)) throw httpError(400, `bad reason: ${reason}`);
    }
    for (const code of clear) this.checkCode(code);
    return this.serial(speaker, async () => {
      const t = await this.#editPending(dir, (pending) => {
        const at = new Date().toISOString();
        for (const code of clear) delete pending[code];
        for (const [code, reason] of entries) pending[code] = { reason, at };
      });
      return { pending: t.pending };
    });
  }

  async setItemStatus(speaker, code, { status, reviewed }) {
    const dir = this.speakerDir(speaker);
    this.checkCode(code);
    if (status !== undefined && !["approved", "retake"].includes(status)) throw httpError(400, "bad status");
    return this.serial(speaker, async () => {
      const statusFile = path.join(dir, "status.json");
      const all = await readJson(statusFile, {});
      const cur = all[code];
      if (!cur) throw httpError(404, "nothing recorded for this code");
      if (status !== undefined) cur.status = status;
      if (reviewed !== undefined) {
        cur.reviewed = !!reviewed;
        cur.reviewedAt = new Date().toISOString();
      }
      // A listener saying "sounds right" settles a take that was flagged for a check.
      if (status === "approved" && cur.flag) delete cur.flag;
      await atomicWrite(statusFile, JSON.stringify(all, null, 1) + "\n");
      if (status === "approved") await this.#editPending(dir, (pending) => delete pending[code]);
      return cur;
    });
  }

  // ---------- AI batch mode: recordings/<speaker>/batches.json ----------

  async #readBatches(dir) {
    const b = await readJson(path.join(dir, "batches.json"), {});
    if (!Array.isArray(b.batches)) b.batches = [];
    if (!Number.isInteger(b.next) || b.next < 1) b.next = b.batches.length + 1;
    return b;
  }

  async listBatches(speaker) {
    const dir = this.speakerDir(speaker);
    return { batches: (await this.#readBatches(dir)).batches };
  }

  /** New batch: { kind, codes (in reading order), script, pauseSec, voice, marker }. The server assigns the id. */
  async createBatch(speaker, { kind, codes, script, pauseSec, voice, marker } = {}) {
    const dir = this.speakerDir(speaker);
    if (!fs.existsSync(dir)) throw httpError(404, "no such speaker");
    if (!["name", "amount"].includes(kind)) throw httpError(400, "kind must be name or amount");
    if (!Array.isArray(codes) || !codes.length || codes.length > BATCH.maxCodes) throw httpError(400, `a batch needs 1-${BATCH.maxCodes} codes`);
    for (const c of codes) this.checkCode(c);
    if (new Set(codes).size !== codes.length) throw httpError(400, "a code appears twice in the batch");
    const batch = {
      kind,
      codes: codes.slice(),
      script: SCRIPTS.includes(script) ? script : "geez",
      pauseSec: [1, 1.5, 2, 3].includes(Number(pauseSec)) ? Number(pauseSec) : 1,
      marker: MARKERS.includes(marker) ? marker : "pause",
      voice: cleanLabel(voice),
      state: "open",
    };
    return this.serial(speaker, async () => {
      const b = await this.#readBatches(dir);
      const out = { id: `b${b.next}`, createdAt: new Date().toISOString(), ...batch };
      b.next++;
      b.batches.push(out);
      await atomicWrite(path.join(dir, "batches.json"), JSON.stringify(b, null, 1) + "\n");
      return out;
    });
  }

  /** Update a batch: { state: open | saved | discarded, voice, result: { saved, check, retake } }. */
  async updateBatch(speaker, id, { state, voice, result } = {}) {
    const dir = this.speakerDir(speaker);
    if (typeof id !== "string" || !BATCH_ID_RE.test(id)) throw httpError(400, "bad batch id");
    if (state !== undefined && !["open", "saved", "discarded"].includes(state)) throw httpError(400, "bad batch state");
    return this.serial(speaker, async () => {
      const b = await this.#readBatches(dir);
      const cur = b.batches.find((x) => x.id === id);
      if (!cur) throw httpError(404, "no such batch");
      if (state !== undefined) cur.state = state;
      if (state === "saved") cur.savedAt = new Date().toISOString();
      if (voice !== undefined) cur.voice = cleanLabel(voice);
      if (result && typeof result === "object") {
        const num = (x) => Math.max(0, Math.min(1000, Math.round(Number(x) || 0)));
        cur.result = { saved: num(result.saved), check: num(result.check), retake: num(result.retake) };
      }
      await atomicWrite(path.join(dir, "batches.json"), JSON.stringify(b, null, 1) + "\n");
      return cur;
    });
  }

  recordingPath(speaker, code) {
    const dir = this.speakerDir(speaker);
    this.checkCode(code);
    return safeJoin(dir, `${code}.wav`);
  }
}

export function summarize(status) {
  const s = { recorded: 0, approved: 0, retake: 0, reviewed: 0, workMsSum: 0, workCount: 0 };
  for (const v of Object.values(status)) {
    s.recorded++;
    if (v.status === "approved") s.approved++;
    if (v.status === "retake") s.retake++;
    if (v.reviewed) s.reviewed++;
    if (Number.isFinite(v.workMs) && v.workMs > 0) (s.workMsSum += v.workMs), s.workCount++;
  }
  return s;
}

export function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

// ---------- export ----------

export function findFfmpeg() {
  const r = spawnSync(process.platform === "win32" ? "where" : "which", ["ffmpeg"], { encoding: "utf8" });
  if (r.status !== 0) return null;
  const first = r.stdout.split(/\r?\n/).find((l) => l.trim());
  return first ? first.trim() : null;
}

function runFfmpeg(ffmpeg, inFile, outFile) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-i", inFile, "-codec:a", "libmp3lame", "-q:a", "4", outFile], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let err = "";
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg failed: ${err.trim()}`))));
  });
}

/**
 * Export approved recordings with an optional voice effect. Originals are only read.
 * Writes export/<speaker>/<code>.wav (+ .mp3 when ffmpeg exists) and manifest.csv.
 */
export async function exportSpeaker({ root = ROOT, items, speaker, preset, semitones, speed = 1, keepDuration = true, mp3 = true, includeRetake = false, log = () => {} }) {
  const store = new Store(root, items);
  const dir = store.speakerDir(speaker);
  if (!fs.existsSync(dir)) throw httpError(404, `no such speaker: ${speaker}`);
  if (preset && !VOICE_PRESETS[preset]) throw httpError(400, `unknown preset ${preset}`);
  const st = Number.isFinite(semitones) ? semitones : VOICE_PRESETS[preset || "none"].semitones;
  if (Math.abs(st) > 12) throw httpError(400, "pitch must be within ±12 semitones");
  if (!(speed >= 0.5 && speed <= 2)) throw httpError(400, "speed must be between 0.5 and 2");
  const notes = [];
  if (st >= 5) notes.push("Pitch +5 or more may sound robotic - listen before using.");
  const outDir = safeJoin(paths(root).export, speaker);
  await fsp.mkdir(outDir, { recursive: true });
  const status = await store.getStatus(speaker);
  const byCode = new Map([...items.names, ...items.amounts].map((i) => [i.code, i]));
  const ffmpeg = mp3 ? findFfmpeg() : null;
  if (mp3 && !ffmpeg) notes.push("ffmpeg not found on PATH - exported WAV only.");
  const rows = [["code", "geez", "latin_spellings", "file", "duration"]];
  let count = 0;
  let skipped = 0;
  const order = [...items.names, ...items.amounts].map((i) => i.code);
  const mp3Jobs = [];
  for (const code of order) {
    const s = status[code];
    if (!s) continue;
    if (s.status !== "approved" && !includeRetake) {
      skipped++;
      continue;
    }
    const src = safeJoin(dir, `${code}.wav`);
    if (!fs.existsSync(src)) {
      skipped++;
      continue;
    }
    const wav = decodeWav(await fsp.readFile(src));
    let samples = pitchSpeed(wav.samples, wav.sampleRate, { semitones: st, speed, keepDuration });
    if (st !== 0 || speed !== 1) samples = normalizePeak(samples, TARGET_PEAK_DB).samples;
    const outWav = safeJoin(outDir, `${code}.wav`);
    await atomicWrite(outWav, encodeWav(samples, wav.sampleRate));
    const it = byCode.get(code);
    const fileName = ffmpeg ? `${code}.mp3` : `${code}.wav`;
    if (ffmpeg) mp3Jobs.push([outWav, safeJoin(outDir, `${code}.mp3`)]);
    rows.push([code, it?.geez ?? "", it?.latin ?? "", fileName, (samples.length / wav.sampleRate).toFixed(3)]);
    count++;
    if (count % 100 === 0) log(`processed ${count}`);
  }
  // mp3 encoding, 4 at a time
  let mp3Done = 0;
  const queue = mp3Jobs.slice();
  await Promise.all(
    Array.from({ length: Math.min(4, queue.length) }, async () => {
      while (queue.length) {
        const [a, b] = queue.shift();
        await runFfmpeg(ffmpeg, a, b);
        mp3Done++;
      }
    }),
  );
  const csv = "\ufeff" + rows.map((r) => r.map(csvField).join(",")).join("\r\n") + "\r\n";
  await atomicWrite(path.join(outDir, "manifest.csv"), csv);
  return { speaker, outDir, count, skipped, mp3: mp3Done, ffmpeg: ffmpeg || null, semitones: st, speed, keepDuration, notes };
}

export async function loadItems(root = ROOT) {
  const file = paths(root).items;
  if (!fs.existsSync(file)) return null;
  return JSON.parse(await fsp.readFile(file, "utf8"));
}
