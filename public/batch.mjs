// Pure logic for AI batch mode: pick the next batch, write the prompt for the AI voice, map
// split pieces to words, and decide what to save. No DOM, no audio: shared by app.js and tests.
import { isGood } from "./timed.mjs";

export const BATCH = { min: 10, max: 21, defaultSize: 15, testSize: 3, maxCodes: 30 };
export const BATCH_ID_RE = /^b\d{1,6}$/;
export const SCRIPTS = ["geez", "both", "latin"];
/** How names are separated in the reading: pause only, the word "Next" before each name, or its number. */
export const MARKERS = ["next", "next2", "pause", "number"];
export const MARKER_WORD = "Next";

export function clampBatchSize(x) {
  const n = Math.round(Number(x));
  if (!Number.isFinite(n)) return BATCH.defaultSize;
  return Math.min(BATCH.max, Math.max(BATCH.min, n));
}

/** Codes that sit in batches not saved or discarded yet (so "Next batch" does not repeat them). */
export function codesInOpenBatches(batches = [], exceptId = null) {
  const s = new Set();
  for (const b of batches) if (b.state === "open" && b.id !== exceptId) for (const c of b.codes) s.add(c);
  return s;
}

/**
 * The next batch, in list order. Same rule as Timed mode: words with a good take and words waiting in
 * the retake queue are skipped; words in other open batches are skipped too. When nothing new is left
 * (or retake = true) the batch is taken from the retake queue instead.
 * Returns { codes, from: "new" | "retake" | null }.
 */
export function pickBatch(codes, status = {}, pending = {}, n = BATCH.defaultSize, { exclude = new Set(), retake = false, test = false } = {}) {
  const size = test ? BATCH.testSize : clampBatchSize(n);
  const fresh = [];
  const queued = [];
  for (const c of codes) {
    if (exclude.has(c)) continue;
    if (pending[c]) queued.push(c);
    else if (!isGood(c, status, pending)) fresh.push(c);
  }
  if (!retake && fresh.length) return { codes: fresh.slice(0, size), from: "new" };
  if (queued.length) return { codes: queued.slice(0, size), from: "retake" };
  return { codes: [], from: null };
}

/** First Latin spelling, capitalised ("dagnachaw dagnachew" -> "Dagnachaw"). */
export function latinHint(latin) {
  const first = String(latin || "").trim().split(/\s+/)[0] || "";
  return first ? first[0].toUpperCase() + first.slice(1) : "";
}

/** One prompt line per item. script: geez | both (Ge'ez + Latin hint in brackets) | latin. */
export function promptLine(item, script = "geez") {
  const hint = latinHint(item.latin);
  if (script === "latin") return hint || item.geez;
  if (script === "both" && hint) return `${item.geez} (${hint})`;
  return item.geez;
}

/**
 * Text to paste into the AI assistant. It asks for each word once, slowly, with a fixed pause and
 * nothing else, because the splitter expects exactly that many pieces.
 * marker "next": the English word "Next" is said BEFORE every name (also the first), so every name
 *   has a marker right in front of it and talk before the list stays outside. The list in the
 *   prompt shows it exactly that way: Next / name / Next / name ...
 * marker "number": the number (in English) before every name: 1 / name / 2 / name ...
 * marker "next2": "Next. Next." is said AFTER every item, with the repeated run acting as the separator.
 * marker "pause": names only, with pauses.
 */
export function buildPrompt(items, { script = "geez", pauseSec = 1, kind = "name", marker = "pause" } = {}) {
  const what = kind === "amount" ? "Amharic money amounts" : "Ethiopian names";
  const one = kind === "amount" ? "amount" : "name";
  const pause = pauseSec === 1 ? "about 1 second" : `about ${pauseSec} seconds`;
  const rules = [`Read the following ${items.length} ${what} out loud in Amharic, with natural Amharic pronunciation.`, "Rules:"];
  if (marker === "next") {
    rules.push(`- Before every ${one}, including the first one, say the English word "${MARKER_WORD}". So it goes: ${MARKER_WORD}, ${one}, ${MARKER_WORD}, ${one} ... exactly as the lines below.`);
    rules.push(`- Read every line exactly once, slowly and clearly, in the order given, and stay silent for ${pause} after every line.`);
    rules.push("- Say nothing else: no greeting, no introduction, no numbers, no comments, nothing after the last one.");
  } else if (marker === "next2") {
    rules.push(`- After every ${one}, say exactly "Next. Next." as a separator, including after the last one.`);
    rules.push(`- Read every line exactly once, slowly and clearly, in the order given, and stay silent for ${pause} after each "Next. Next.".`);
    rules.push("- Say nothing else: no greeting, no introduction, no numbers, no comments, nothing except the items and the two Next markers.");
  } else if (marker === "number") {
    rules.push(`- Before every ${one}, say its number in English ("one", "two", "three" ...), exactly as the lines below.`);
    rules.push(`- Read every line exactly once, slowly and clearly, in the order given, and stay silent for ${pause} after every line.`);
    rules.push("- Say nothing else: no greeting, no introduction, no comments, nothing after the last one.");
  } else {
    rules.push("- Read each line exactly once, slowly and clearly, in the order given.");
    rules.push(`- After each one, stay completely silent for ${pause} before the next.`);
    rules.push("- Say nothing else: no greeting, no introduction, no numbers, no comments, nothing after the last one.");
  }
  rules.push("- Start with the first line right away.");
  if (script === "both") rules.push("- The Latin spelling in brackets is only a pronunciation hint. Do not read the brackets.");
  if (script === "latin") rules.push(`- These are Amharic ${kind === "amount" ? "words" : "names"} written in Latin letters. Pronounce them the Amharic way.`);
  const lines = [];
  items.forEach((it, i) => {
    if (marker === "next") lines.push(MARKER_WORD);
    if (marker === "number") lines.push(String(i + 1));
    lines.push(promptLine(it, script));
    if (marker === "next2") lines.push("Next. Next.");
  });
  return [...rules, "", ...lines].join("\n");
}

/**
 * How far a batch is: good takes now / total.
 * state: discarded (owner threw it away) | done (all good) | partly (some good) | open.
 */
export function batchProgress(batch, status = {}, pending = {}) {
  const total = batch.codes.length;
  const good = batch.codes.filter((c) => isGood(c, status, pending)).length;
  const queued = batch.codes.filter((c) => pending[c]).length;
  let state = "open";
  if (batch.state === "discarded") state = "discarded";
  else if (total && good === total) state = "done";
  else if (good > 0 || batch.state === "saved") state = "partly";
  return { good, total, queued, state };
}

// ---------- word <-> piece mapping in the review grid ----------

/**
 * All pieces of a split in time order - the n chosen ones plus the ones dropped as AI talk or noise
 * (extra: "before" | "after" | "noise"), so the slide buttons can pull a dropped piece back in.
 * Dropped pieces get the same padding rule (never past the middle of the gap to a neighbour).
 * Returns { pool, map, markers } where map[word] = pool index of its piece (or null); removed
 * marker pieces are in markers (not in pool).
 */
export function poolFromSplit(res, wordCount, sampleRate, totalSamples, padMs = 150) {
  const pool = [
    ...res.pieces.map((p) => ({ ...p, extra: null })),
    ...res.dropped.map((d) => ({ ...d, start: d.voicedStart, end: d.voicedEnd, confidence: 0, reasons: [], forced: null, extra: d.why })),
  ].sort((a, b) => a.voicedStart - b.voicedStart);
  const pad = Math.round((sampleRate * padMs) / 1000);
  pool.forEach((p, i) => {
    if (!p.extra) return;
    const lo = i > 0 ? Math.ceil((pool[i - 1].voicedEnd + p.voicedStart) / 2) : 0;
    const hi = i < pool.length - 1 ? Math.floor((p.voicedEnd + pool[i + 1].voicedStart) / 2) : totalSamples;
    p.start = Math.max(lo, p.voicedStart - pad);
    p.end = Math.min(hi, p.voicedEnd + pad);
  });
  // removed markers ("Next" / numbers) are listed apart so the slide buttons never pull one into a row
  const markers = pool.filter((p) => p.extra === "marker");
  const rest = pool.filter((p) => p.extra !== "marker");
  const chosen = rest.map((p, i) => (p.extra ? -1 : i)).filter((i) => i >= 0);
  const map = Array.from({ length: wordCount }, (_, w) => (w < chosen.length ? chosen[w] : null));
  return { pool: rest, map, markers };
}

/** Word i gets piece i at first; words past the last piece get null. */
export function initialMap(wordCount, pieceCount) {
  return Array.from({ length: wordCount }, (_, i) => (i < pieceCount ? i : null));
}

/**
 * Move pieces from row w downwards.
 * "down": the pieces slide one row down from w - use it when the AI skipped the word on row w (row w
 *         is left without a piece), or when the first name was wrongly dropped as AI talk (row w takes
 *         that free earlier piece). The last piece falls off the end.
 * "up":   the pieces slide one row up into w (the piece that was on row w is dropped) - use it when the
 *         piece on row w is junk (a cough, an extra word). The next unused piece fills the last row.
 * down then up on the same row restores the map.
 */
export function slidePieces(map, w, dir, pieceCount) {
  if (w < 0 || w >= map.length) return map.slice();
  if (dir === "down") {
    // row w takes the piece just before its old one if no other row uses it (e.g. a name that was
    // wrongly dropped as AI talk at the start), otherwise it is left empty
    const prev = map[w] === null ? null : map[w] - 1;
    const free = prev !== null && prev >= 0 && !map.includes(prev) ? prev : null;
    return [...map.slice(0, w), free, ...map.slice(w, map.length - 1)];
  }
  if (dir === "up") {
    const used = map.filter((x) => x !== null);
    const nextFree = used.length ? Math.max(...used) + 1 : 0;
    const tail = nextFree < pieceCount ? nextFree : null;
    return [...map.slice(0, w), ...map.slice(w + 1), tail];
  }
  return map.slice();
}

/**
 * Default tick per row: a piece with confidence at or above `doubt` and no "bad" mark, for words that
 * don't already have a good take.
 */
export function defaultTicks(map, pieces, { doubt = 0.7, goodAlready = [] } = {}) {
  return map.map((p, i) => p !== null && !!pieces[p] && pieces[p].confidence >= doubt && !goodAlready[i]);
}

/**
 * What saving the grid does.
 * rows: [{ code, piece (index|null), ticked, bad, good (already has a good take), empty (piece has no
 * usable audio) }]. Ticked rows with a usable piece are saved. Rows marked bad go to the retake queue
 * as "bad"; other unticked rows (doubtful, no piece) go as "missed". Words that already had a good take
 * are left alone.
 */
export function planBatchSave(rows) {
  const save = [];
  const queue = {};
  for (const r of rows) {
    if (r.good && !r.ticked) continue;
    if (r.bad) queue[r.code] = "bad";
    else if (r.ticked && r.piece !== null && !r.empty) save.push({ code: r.code, piece: r.piece });
    else queue[r.code] = "missed";
  }
  return { save, queue };
}
