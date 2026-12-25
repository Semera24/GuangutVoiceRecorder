// Pure logic for Timed mode and long-recording import. No DOM, no audio: shared by the
// browser (app.js) and Node (tests, server).

export const TIMED = {
  minSec: 1.5,
  maxSec: 6,
  defaultSec: 2.5,
  growStep: 0.5, // lengthen by this when speech hits the end twice in a row
  shrinkStep: 0.25, // shorten by this when the speaker is consistently early
  earlyRun: 5, // ... for this many takes in a row
  earlyMarginMs: 1000, // "early" = speech ended at least this long before the window end
  safetyMs: 800, // never shrink below (latest recent speech end + this)
  touchRun: 2,
  maxOvertimeMs: 600, // keep listening up to this long past the window end while still talking
  quietStopMs: 150, // ... and stop as soon as this much quiet is heard
};

export const PENDING_REASONS = ["missed", "bad", "check"];

export const PENDING_TEXT = {
  missed: "missed (nothing heard)",
  bad: "marked bad",
  check: "needs a check",
};

export function clampSec(x, min = TIMED.minSec, max = TIMED.maxSec) {
  const n = Number(x);
  if (!Number.isFinite(n)) return TIMED.defaultSec;
  return Math.min(max, Math.max(min, Math.round(n * 4) / 4));
}

/** A "good take" = saved, approved, not flagged for a check, not waiting in the retake queue. */
export function isGood(code, status, pending) {
  const s = status[code];
  return !!s && s.status === "approved" && !s.flag && !pending[code];
}

/**
 * What a timed session should record, in list order.
 * main   = every code without a good take that is not already waiting for a retake
 * retake = codes waiting for a retake (missed / bad / check)
 */
export function buildTimedQueue(codes, status = {}, pending = {}) {
  const main = [];
  const retake = [];
  for (const c of codes) {
    if (pending[c]) retake.push(c);
    else if (!isGood(c, status, pending)) main.push(c);
  }
  return { main, retake };
}

export function newPaceState() {
  return { earlyRun: 0, touchRun: 0, recentEnds: [] };
}

/**
 * Adaptive pace. take = { verdict, touchedEnd, speechEndMs, windowMs }.
 * Returns { winSec, state, changed: "longer" | "shorter" | null }.
 */
export function adaptPace(winSec, state, take, { min = TIMED.minSec, max = TIMED.maxSec } = {}) {
  const st = { earlyRun: state.earlyRun, touchRun: state.touchRun, recentEnds: state.recentEnds.slice(-(TIMED.earlyRun - 1)) };
  let changed = null;
  let sec = winSec;
  if (take.touchedEnd) {
    st.touchRun++;
    st.earlyRun = 0;
    st.recentEnds = [];
    if (st.touchRun >= TIMED.touchRun) {
      const next = Math.min(max, sec + TIMED.growStep);
      if (next > sec) (sec = next), (changed = "longer");
      st.touchRun = 0;
    }
    return { winSec: sec, state: st, changed };
  }
  st.touchRun = 0;
  if (take.verdict === "ok" && Number.isFinite(take.speechEndMs) && take.speechEndMs <= take.windowMs - TIMED.earlyMarginMs) {
    st.earlyRun++;
    st.recentEnds.push(take.speechEndMs);
  } else {
    st.earlyRun = 0;
    st.recentEnds = [];
  }
  if (st.earlyRun >= TIMED.earlyRun) {
    const latest = Math.max(...st.recentEnds);
    const floor = Math.ceil(((latest + TIMED.safetyMs) / 1000) * 4) / 4;
    const next = Math.max(min, floor, sec - TIMED.shrinkStep);
    if (next < sec) (sec = next), (changed = "shorter");
    st.earlyRun = 0;
    st.recentEnds = [];
  }
  return { winSec: sec, state: st, changed };
}

/**
 * Long-recording import: which code each piece gets.
 * Piece i → codes[startIndex + i + (sum of shifts for rows 0..i)]. A shift on a row moves that
 * row and every row after it. Rows that fall outside the list get code null; codes used by
 * more than one row are marked dup.
 */
export function alignPieces(pieceCount, codes, startIndex = 0, shifts = {}) {
  const rows = [];
  let acc = 0;
  const count = new Map();
  for (let i = 0; i < pieceCount; i++) {
    acc += Number(shifts[i]) || 0;
    const idx = startIndex + i + acc;
    const code = idx >= 0 && idx < codes.length ? codes[idx] : null;
    rows.push({ piece: i, index: idx, code, dup: false });
    if (code) count.set(code, (count.get(code) || 0) + 1);
  }
  for (const r of rows) if (r.code && count.get(r.code) > 1) r.dup = true;
  return rows;
}

/**
 * Flag pieces whose spoken length looks wrong: very short, too long for one word, or far from
 * the typical (median) piece. Returns one reason string or null per piece.
 */
export function suspiciousLengths(voicedMsList, kind = "name") {
  const sorted = voicedMsList.filter((x) => x > 0).sort((a, b) => a - b);
  const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
  const maxMs = kind === "amount" ? 4000 : 2500;
  return voicedMsList.map((ms) => {
    if (ms < 200) return "very short";
    if (ms > maxMs) return "too long for one word";
    if (sorted.length >= 5 && median > 0) {
      if (ms > median * 2.5) return "much longer than the others";
      if (ms < median * 0.35) return "much shorter than the others";
    }
    return null;
  });
}
