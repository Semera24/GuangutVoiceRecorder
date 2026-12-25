// Weraje Ale name recorder - browser app. Server files are the source of truth;
// localStorage only remembers UI choices (last speaker, options).
import { processTake, encodeWav, WARNING_TEXT, peakOf, rmsOf, gainToDb, analyzeWindow, splitOnSilence, splitExactN, splitWithMarkers, EXACT_N_DOUBT } from "./dsp.mjs";
import { TIMED, clampSec, isGood, buildTimedQueue, newPaceState, adaptPace, alignPieces, suspiciousLengths, PENDING_TEXT } from "./timed.mjs";
import { FrameReader, appTapMessage, APP_TARGETS } from "./apptap.mjs";
import { BATCH, clampBatchSize, codesInOpenBatches, pickBatch, buildPrompt, batchProgress, poolFromSplit, slidePieces, defaultTicks, planBatchSave } from "./batch.mjs";

const $ = (id) => document.getElementById(id);
const S = {
  items: { name: [], amount: [] },
  byCode: new Map(),
  speakers: [],
  speaker: null,
  consent: null,
  status: {},
  pending: {}, // timed-mode retake queue: code -> { reason: missed | bad | check }
  kind: "name",
  filter: "todo",
  search: "",
  current: null, // item object on screen
  view: "record",
  take: null, // { code, kind, samples, sampleRate, durationMs, warnings, wav, url }
  mic: null,
  recording: false,
  itemShownAt: performance.now(),
  saving: false,
  review: { list: [], current: null },
};
const ui = JSON.parse(localStorage.getItem("recorderUi") || "{}");
const saveUi = () => localStorage.setItem("recorderUi", JSON.stringify(ui));

// ---------------- API ----------------
const enc = encodeURIComponent;
async function api(method, url, body, headers = {}) {
  const opts = { method, headers: { ...headers } };
  if (body !== undefined) {
    if (body instanceof Uint8Array) opts.body = body;
    else (opts.body = JSON.stringify(body)), (opts.headers["Content-Type"] = "application/json");
  }
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function toast(msg, bad = false, ms = 2200) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.toggle("bad", bad);
  t.classList.remove("hidden");
  clearTimeout(toast.h);
  toast.h = setTimeout(() => t.classList.add("hidden"), ms);
}

// ---------------- data ----------------
async function loadItems() {
  const d = await api("GET", "/api/items");
  S.items.name = d.names;
  S.items.amount = d.amounts;
  for (const it of [...d.names, ...d.amounts]) S.byCode.set(it.code, it);
}

async function loadSpeakers(select) {
  S.speakers = await api("GET", "/api/speakers");
  const sel = $("speakerSel");
  sel.innerHTML = "";
  if (!S.speakers.length) sel.append(new Option("(none yet)", ""));
  for (const sp of S.speakers) sel.append(new Option(sp.name, sp.name));
  const want = select ?? ui.speaker;
  if (want && S.speakers.some((s) => s.name === want)) sel.value = want;
  await selectSpeaker(sel.value || null);
}

async function selectSpeaker(name) {
  discardTake();
  S.speaker = name || null;
  ui.speaker = S.speaker;
  saveUi();
  $("noSpeaker").classList.toggle("hidden", !!S.speaker);
  S.status = S.speaker ? await api("GET", `/api/speakers/${enc(S.speaker)}/status`) : {};
  S.consent = S.speaker ? (await api("GET", `/api/speakers/${enc(S.speaker)}/consent`)).consent : null;
  S.pending = S.speaker ? (await api("GET", `/api/speakers/${enc(S.speaker)}/timed`)).pending : {};
  renderTimedPlan();
  await loadBatches();
  renderList(true);
  gotoFirstTodo();
  renderProgress();
  if (S.view === "review") buildReview();
  if (S.speaker && !S.consent) openConsent();
}

// ---------------- queue ----------------
function stateOf(code) {
  const s = S.status[code];
  return s ? s.status : "todo";
}

function matches(it, q) {
  if (!q) return true;
  return it.code.toLowerCase() === q || it.geez.toLowerCase().includes(q) || it.latin.toLowerCase().includes(q) || it.code.toLowerCase().startsWith(q);
}

function filtered() {
  const q = S.search.trim().toLowerCase();
  const keep = (it) => (S.filter === "all" ? true : S.filter === "pending" ? !!S.pending[it.code] : stateOf(it.code) === S.filter);
  return S.items[S.kind].filter((it) => keep(it) && matches(it, q));
}

function renderList(scroll = false) {
  const list = filtered();
  const box = $("list");
  const frag = document.createDocumentFragment();
  for (const it of list) {
    const d = document.createElement("div");
    d.className = "row" + (S.current && S.current.code === it.code ? " cur" : "");
    d.dataset.code = it.code;
    const st = S.status[it.code];
    d.innerHTML = `<span class="s ${st ? st.status : ""} ${st && st.warnings && st.warnings.length ? "warn" : ""} ${S.pending[it.code] ? "pend" : ""}"></span><span class="c"></span><span class="g"></span>`;
    d.children[1].textContent = it.code;
    d.children[2].textContent = it.geez;
    d.title = it.latin + (S.pending[it.code] ? ` - retake queue: ${PENDING_TEXT[S.pending[it.code].reason] || ""}` : "");
    frag.append(d);
  }
  box.replaceChildren(frag);
  $("listInfo").textContent = `${list.length} shown`;
  const done = (k) => S.items[k].filter((it) => stateOf(it.code) === "approved").length;
  $("cntName").textContent = `${done("name")}/${S.items.name.length}`;
  $("cntAmount").textContent = `${done("amount")}/${S.items.amount.length}`;
  if (scroll) scrollCurrent();
}

function scrollCurrent() {
  if (!S.current) return;
  const el = $("list").querySelector(`[data-code="${S.current.code}"]`);
  if (el) el.scrollIntoView({ block: "nearest" });
}

function markCurrentRow() {
  $("list").querySelectorAll(".row.cur").forEach((r) => r.classList.remove("cur"));
  scrollCurrent();
  const el = S.current && $("list").querySelector(`[data-code="${S.current.code}"]`);
  if (el) el.classList.add("cur");
}

function gotoFirstTodo() {
  const all = S.items[S.kind];
  const it = all.find((x) => stateOf(x.code) === "todo") || all.find((x) => stateOf(x.code) === "retake") || all[0];
  showItem(it);
}

function showItem(it) {
  if (S.recording) stopRecording(true);
  if (S.take && (!it || S.take.code !== it.code)) discardTake();
  S.current = it || null;
  S.itemShownAt = performance.now();
  renderCurrent();
  markCurrentRow();
}

function renderCurrent() {
  const it = S.current;
  $("wGeez").textContent = it ? it.geez : "-";
  $("wLatin").textContent = it ? it.latin : "";
  $("wCode").textContent = it ? it.code : "";
  const st = it && S.status[it.code];
  const b = $("wStatus");
  b.className = "badge " + (st ? st.status : "");
  b.textContent = st ? (st.status === "approved" ? `recorded ${(st.durationMs / 1000).toFixed(2)} s` : "needs retake") : "not recorded";
  const list = S.items[S.kind];
  $("wPos").textContent = it ? `#${list.indexOf(it) + 1} of ${list.length} ${S.kind === "name" ? "names" : "amounts"}` : "";
  if (!S.take) {
    drawWave(null);
    const sw = st && st.warnings && st.warnings.length ? st.warnings : [];
    renderWarnings(sw, true);
    $("takeInfo").textContent = st ? "Saved take shown above. Press Space to record again (only this word is replaced)." : "";
  }
  updateButtons();
}

function updateButtons() {
  const ready = !!(S.speaker && S.consent && S.current);
  $("recBtn").disabled = !ready;
  $("retakeBtn").disabled = !ready;
  $("acceptBtn").disabled = !ready || S.saving || S.recording;
  $("playMineBtn").disabled = !(S.take || (S.current && S.status[S.current.code]));
}

function step(delta) {
  const list = filtered();
  let i = S.current ? list.findIndex((x) => x.code === S.current.code) : -1;
  if (i < 0) {
    // current item is not in the filtered list (e.g. just recorded) - find neighbour in full order
    const all = S.items[S.kind];
    const pos = S.current ? all.indexOf(S.current) : -1;
    const cand = delta > 0 ? list.find((x) => all.indexOf(x) > pos) : [...list].reverse().find((x) => all.indexOf(x) < pos);
    if (cand) return showItem(cand);
    return toast(delta > 0 ? "End of this list" : "Start of this list");
  }
  const n = list[i + delta];
  if (n) showItem(n);
  else toast(delta > 0 ? "End of this list" : "Start of this list");
}

// ---------------- progress ----------------
function renderProgress() {
  const total = S.items.name.length + S.items.amount.length;
  let approved = 0;
  let retake = 0;
  let workSum = 0;
  let workN = 0;
  for (const v of Object.values(S.status)) {
    if (v.status === "approved") approved++;
    else if (v.status === "retake") retake++;
    if (v.workMs > 0) (workSum += v.workMs), workN++;
  }
  const pct = total ? (approved / total) * 100 : 0;
  $("progFill").style.width = pct.toFixed(1) + "%";
  if (!S.speaker) return ($("progText").textContent = "No speaker selected");
  const avg = workN >= 5 ? workSum / workN / 1000 : 6;
  const leftSec = (total - approved) * avg;
  const h = Math.floor(leftSec / 3600);
  const m = Math.round((leftSec % 3600) / 60);
  $("progText").textContent =
    `${S.speaker}: ${approved} of ${total} approved (${pct.toFixed(1)}%)` +
    (retake ? `, ${retake} need retake` : "") +
    ` - about ${h ? h + " h " : ""}${m} min left at ${avg.toFixed(1)} s per word${workN >= 5 ? "" : " (estimate)"}`;
}

// ---------------- microphone ----------------
async function ensureMic() {
  if (S.mic) {
    if (S.mic.ctx.state === "suspended") await S.mic.ctx.resume();
    return S.mic;
  }
  if (!navigator.mediaDevices?.getUserMedia) throw new Error("This browser cannot record (open the page via http://localhost:8890)");
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  });
  const mic = await buildCapture(stream, (m, block) => handleBlock(m, block));
  const ctx = mic.ctx;
  const track = stream.getAudioTracks()[0];
  $("micInfo").textContent = `${track ? track.label || "Microphone" : "Microphone"} - ${ctx.sampleRate} Hz (${mic.mode})`;
  S.mic = mic;
  return mic;
}

/**
 * Mono capture graph for a media stream (microphone or shared PC sound): AudioWorklet, or
 * ScriptProcessor on older browsers. onBlock(capture, Float32Array) gets ~2048-sample blocks.
 */
async function buildCapture(stream, onBlock) {
  const ctx = new AudioContext();
  const source = ctx.createMediaStreamSource(stream);
  const sink = ctx.createGain();
  sink.gain.value = 0;
  sink.connect(ctx.destination);
  const cap = { ctx, stream, source, sampleRate: ctx.sampleRate, chunks: [], mode: "" };
  try {
    await ctx.audioWorklet.addModule("recorder-worklet.js");
    const node = new AudioWorkletNode(ctx, "recorder-processor", { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: "explicit" });
    node.port.onmessage = (e) => onBlock(cap, e.data);
    source.connect(node).connect(sink);
    cap.node = node;
    cap.mode = "AudioWorklet";
  } catch {
    const node = ctx.createScriptProcessor(2048, 1, 1);
    node.onaudioprocess = (e) => onBlock(cap, new Float32Array(e.inputBuffer.getChannelData(0)));
    source.connect(node).connect(sink);
    cap.node = node;
    cap.mode = "ScriptProcessor";
  }
  return cap;
}

function handleBlock(mic, block) {
  const pk = peakOf(block);
  // meter: 0..100% for -60..0 dBFS
  const db = Math.max(-60, gainToDb(pk));
  const w = ((db + 60) / 60) * 100 + "%";
  $("meterFill").style.width = w;
  if (B.rec) return B.source === "mic" ? batchBlock(block, w) : undefined;
  if (T.active) {
    $("tMeter").style.width = w;
    timedBlock(block);
    return;
  }
  if (!S.recording) return;
  mic.chunks.push(block);
  const r = rmsOf(block);
  const t = mic.chunks.length * block.length;
  const rec = mic.rec;
  if (t <= mic.sampleRate * 0.25) rec.noise = Math.max(rec.noise, r);
  const speechThr = Math.max(rec.noise * 4, 0.012);
  const quietThr = Math.max(rec.noise * 2, 0.006);
  if (r > speechThr) (rec.heard = true), (rec.quietSamples = 0);
  else if (rec.heard && r < quietThr) rec.quietSamples += block.length;
  const maxSec = rec.kind === "amount" ? 7 : 5;
  if (t > mic.sampleRate * maxSec) return stopRecording();
  if ($("optAutostop").checked && rec.heard && rec.quietSamples > mic.sampleRate * 0.8) stopRecording();
}

async function startRecording() {
  if (!S.speaker) return toast("Create or pick a speaker first", true);
  if (!S.consent) return openConsent();
  if (!S.current || S.recording || T.active || B.rec) return;
  let mic;
  try {
    mic = await ensureMic();
  } catch (err) {
    return toast("Microphone: " + err.message, true, 5000);
  }
  discardTake();
  $("player").pause();
  mic.chunks = [];
  mic.rec = { code: S.current.code, kind: S.current.kind, noise: 0, heard: false, quietSamples: 0 };
  S.recording = true;
  $("recBtn").classList.add("on");
  $("recLabel").textContent = "Stop";
  $("takeInfo").textContent = "Recording... say the word once, then pause.";
  renderWarnings([]);
  updateButtons();
}

function stopRecording(cancel = false) {
  if (!S.recording) return;
  S.recording = false;
  $("recBtn").classList.remove("on");
  $("recLabel").textContent = "Record";
  const mic = S.mic;
  const rec = mic.rec;
  const total = mic.chunks.reduce((n, c) => n + c.length, 0);
  const raw = new Float32Array(total);
  let o = 0;
  for (const c of mic.chunks) raw.set(c, o), (o += c.length);
  mic.chunks = [];
  updateButtons();
  // The take belongs to the word that was on screen when recording started.
  if (cancel || !S.current || rec.code !== S.current.code) return;
  const res = processTake(raw, mic.sampleRate, rec.kind);
  const wav = encodeWav(res.samples, res.sampleRate);
  const url = URL.createObjectURL(new Blob([wav], { type: "audio/wav" }));
  S.take = { code: rec.code, kind: rec.kind, ...res, wav, url };
  drawWave(res.samples);
  renderWarnings(res.warnings);
  $("takeInfo").textContent = res.samples.length
    ? `New take: ${(res.durationMs / 1000).toFixed(2)} s - Enter to accept, R to retake, P to play.`
    : "Nothing usable recorded - press Space to try again.";
  updateButtons();
  if (res.samples.length && $("optAutoplay").checked) playUrl(url);
}

function discardTake() {
  if (S.take) URL.revokeObjectURL(S.take.url);
  S.take = null;
}

function renderWarnings(list, saved = false) {
  const ul = $("warnList");
  ul.replaceChildren(
    ...list.map((w) => {
      const li = document.createElement("li");
      li.textContent = (saved ? "Saved take: " : "") + (WARNING_TEXT[w] || w);
      return li;
    }),
  );
}

function drawWave(samples) {
  const c = $("wave");
  const g = c.getContext("2d");
  g.clearRect(0, 0, c.width, c.height);
  g.strokeStyle = "#e2ddd1";
  g.beginPath();
  g.moveTo(0, c.height / 2);
  g.lineTo(c.width, c.height / 2);
  g.stroke();
  if (!samples || !samples.length) return;
  g.fillStyle = "#0f6b4f";
  const per = samples.length / c.width;
  for (let x = 0; x < c.width; x++) {
    const a = Math.floor(x * per);
    const b = Math.max(a + 1, Math.floor((x + 1) * per));
    let mn = 0;
    let mx = 0;
    for (let i = a; i < b && i < samples.length; i++) {
      if (samples[i] < mn) mn = samples[i];
      if (samples[i] > mx) mx = samples[i];
    }
    const y1 = ((1 - mx) / 2) * c.height;
    const y2 = ((1 - mn) / 2) * c.height;
    g.fillRect(x, y1, 1, Math.max(1, y2 - y1));
  }
}

// ---------------- playback ----------------
function playUrl(url) {
  const p = $("player");
  p.pause();
  p.onended = null;
  p.src = url;
  p.currentTime = 0;
  p.play().catch((e) => toast("Cannot play: " + e.message, true));
}
const recUrl = (code) => `/api/speakers/${enc(S.speaker)}/recordings/${enc(code)}?t=${enc(S.status[code]?.at || "")}`;
function playMine() {
  if (S.take) return playUrl(S.take.url);
  if (S.current && S.status[S.current.code]) return playUrl(recUrl(S.current.code));
  toast("Nothing recorded for this word yet");
}
function playMeron(code = S.current?.code) {
  if (code) playUrl(`/clips/${enc(code)}.mp3`);
}

// ---------------- accept / retake ----------------
async function accept() {
  if (S.saving || S.recording || !S.current) return;
  const it = S.current; // the word on screen right now
  if (!S.take) {
    if (S.status[it.code]?.status === "approved") return step(1);
    return toast("Record this word first (Space)", true);
  }
  if (S.take.code !== it.code) {
    discardTake();
    return toast("Take did not belong to this word - discarded", true);
  }
  if (!S.take.samples.length) return toast("Nothing usable recorded - try again", true);
  const listBefore = filtered();
  S.saving = true;
  updateButtons();
  try {
    const meta = { warnings: S.take.warnings, workMs: Math.round(performance.now() - S.itemShownAt) };
    const entry = await api("PUT", `/api/speakers/${enc(S.speaker)}/recordings/${enc(it.code)}`, S.take.wav, {
      "Content-Type": "audio/wav",
      "X-Take-Meta": JSON.stringify(meta),
    });
    if (entry.code !== it.code) throw new Error("server saved a different code?!");
    const { code, ...rest } = entry;
    S.status[code] = rest;
    discardTake();
    toast(`Saved ${it.code}.wav - ${it.geez}`);
    // next = the item after this one in the list as it was before saving
    const i = listBefore.findIndex((x) => x.code === it.code);
    const next = listBefore[i + 1];
    renderList();
    renderProgress();
    if (next) showItem(next);
    else {
      renderCurrent();
      toast("Last word in this list done!");
    }
    if (next && $("optAutoNext").checked) setTimeout(() => S.current === next && startRecording(), 350);
  } catch (err) {
    toast("Save failed: " + err.message, true, 5000);
  } finally {
    S.saving = false;
    updateButtons();
  }
}

function retake() {
  if (S.recording) stopRecording(true);
  discardTake();
  renderCurrent();
  startRecording();
}

// ---------------- review ----------------
function buildReview() {
  const f = $("revFilter").value;
  const all = [...S.items.name, ...S.items.amount].filter((it) => S.status[it.code]);
  S.review.list = all.filter((it) => {
    const s = S.status[it.code];
    if (f === "unreviewed") return !s.reviewed && s.status === "approved";
    if (f === "warn") return s.warnings && s.warnings.length;
    if (f === "retake") return s.status === "retake";
    return true;
  });
  const unrev = all.filter((it) => !S.status[it.code].reviewed && S.status[it.code].status === "approved").length;
  $("revCount").textContent = `${S.review.list.length} shown - ${all.length} recorded, ${unrev} not reviewed`;
  const body = $("revBody");
  const frag = document.createDocumentFragment();
  for (const it of S.review.list.slice(0, 1500)) {
    const s = S.status[it.code];
    const tr = document.createElement("tr");
    tr.dataset.code = it.code;
    if (S.review.current?.code === it.code) tr.className = "cur";
    tr.innerHTML = `<td class="code"></td><td class="g"></td><td></td><td class="muted"></td><td></td><td><button data-a="play">Play</button> <button data-a="meron">Meron</button> <button data-a="ok">OK</button> <button data-a="retake" class="danger">Retake</button></td>`;
    tr.children[0].textContent = it.code;
    tr.children[1].textContent = it.geez;
    tr.children[2].textContent = (s.status === "approved" ? "approved" : "needs retake") + (s.reviewed ? " / reviewed" : "") + (s.mode === "ai-batch" ? ` / AI${s.voice ? ": " + s.voice : ""}` : "");
    tr.children[3].textContent = (s.warnings || []).join(", ");
    tr.children[4].textContent = (s.durationMs / 1000).toFixed(2) + " s";
    frag.append(tr);
  }
  body.replaceChildren(frag);
}

function reviewShow(it) {
  S.review.current = it || null;
  $("revCurrent").classList.toggle("hidden", !it);
  if (!it) return;
  const s = S.status[it.code];
  $("rCode").textContent = it.code;
  $("rGeez").textContent = it.geez;
  $("rLatin").textContent = it.latin;
  $("rStatus").className = "badge " + s.status;
  $("rStatus").textContent = s.status === "approved" ? "approved" : "needs retake";
  document.querySelectorAll("#revBody tr").forEach((tr) => tr.classList.toggle("cur", tr.dataset.code === it.code));
  playUrl(recUrl(it.code));
}

function reviewNext() {
  const cur = S.review.current;
  const pending = [...S.items.name, ...S.items.amount].filter((it) => S.status[it.code] && !S.status[it.code].reviewed && S.status[it.code].status === "approved");
  let next = pending[0];
  if (cur) {
    const order = [...S.items.name, ...S.items.amount];
    const pos = order.indexOf(cur);
    next = pending.find((it) => order.indexOf(it) > pos) || pending[0];
    if (next === cur) next = pending.find((it) => it !== cur);
  }
  if (!next) {
    reviewShow(null);
    return toast("Everything recorded has been reviewed");
  }
  reviewShow(next);
}

async function reviewMark(code, status, advance = false) {
  try {
    const entry = await api("POST", `/api/speakers/${enc(S.speaker)}/status/${enc(code)}`, { status, reviewed: true });
    S.status[code] = entry;
    renderProgress();
    renderList();
    buildReview();
    toast(`${code}: ${status === "approved" ? "OK" : "marked for retake"}`);
    if (advance) reviewNext();
    else if (S.review.current?.code === code) reviewShow(S.review.current);
  } catch (err) {
    toast(err.message, true);
  }
}

// ---------------- export ----------------
async function runExport() {
  if (!S.speaker) return toast("Pick a speaker", true);
  const preset = $("exPreset").value;
  const body = {
    preset: preset === "custom" ? undefined : preset,
    semitones: preset === "custom" ? Number($("exPitch").value) : undefined,
    speed: Number($("exSpeed").value),
    keepDuration: $("exKeep").checked,
  };
  $("exBtn").disabled = true;
  $("exInfo").textContent = "Exporting... (can take a few minutes for thousands of clips)";
  try {
    const r = await api("POST", `/api/speakers/${enc(S.speaker)}/export`, body);
    $("exResult").classList.remove("hidden");
    $("exResult").textContent =
      `Exported ${r.count} clips to ${r.outDir}\n` +
      `Pitch ${r.semitones >= 0 ? "+" : ""}${r.semitones} semitones, speed ${r.speed}, keep length: ${r.keepDuration}\n` +
      (r.ffmpeg ? `MP3 files: ${r.mp3}\n` : "MP3: ffmpeg not found - WAV only\n") +
      (r.skipped ? `Skipped (needs retake / missing): ${r.skipped}\n` : "") +
      r.notes.map((n) => "Note: " + n).join("\n");
    $("exInfo").textContent = "Done.";
  } catch (err) {
    $("exInfo").textContent = "Export failed: " + err.message;
  } finally {
    $("exBtn").disabled = false;
  }
}

// ---------------- dialogs ----------------
function openConsent() {
  if (!S.speaker) return;
  $("consentWho").textContent = S.speaker;
  $("consentName").value = S.speaker;
  $("consentChk").checked = false;
  $("consentErr").textContent = "";
  $("consentDlg").showModal();
}

// ---------------- events ----------------
function setView(v) {
  S.view = v;
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.view === v));
  for (const name of ["record", "timed", "batch", "review", "export"]) $("view-" + name).classList.toggle("hidden", name !== v);
  if (v !== "record" && S.recording) stopRecording(true);
  if (v === "review") buildReview();
  if (v === "timed") renderTimedPlan();
  if (v === "batch") renderBatchPlan();
}

function setKind(k) {
  S.kind = k;
  $("kindName").classList.toggle("active", k === "name");
  $("kindAmount").classList.toggle("active", k === "amount");
  renderList();
  gotoFirstTodo();
  renderTimedPlan();
  renderBatchPlan();
}

function wire() {
  $("speakerSel").addEventListener("change", (e) => selectSpeaker(e.target.value || null));
  $("newSpeakerBtn").addEventListener("click", () => {
    $("speakerName").value = "";
    $("speakerErr").textContent = "";
    $("speakerDlg").showModal();
  });
  $("speakerCancel").addEventListener("click", () => $("speakerDlg").close());
  $("speakerForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = $("speakerName").value.trim();
    try {
      await api("POST", "/api/speakers", { name });
      $("speakerDlg").close();
      await loadSpeakers(name);
    } catch (err) {
      $("speakerErr").textContent = err.message;
    }
  });
  $("consentCancel").addEventListener("click", () => $("consentDlg").close());
  $("consentForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!$("consentChk").checked) return ($("consentErr").textContent = "Please tick the box to agree.");
    try {
      S.consent = await api("POST", `/api/speakers/${enc(S.speaker)}/consent`, {
        agree: true,
        signedName: $("consentName").value,
        text: $("consentText").textContent,
      });
      $("consentDlg").close();
      updateButtons();
      toast("Consent saved");
    } catch (err) {
      $("consentErr").textContent = err.message;
    }
  });

  document.querySelectorAll(".tab").forEach((b) => b.addEventListener("click", () => setView(b.dataset.view)));
  $("kindName").addEventListener("click", () => setKind("name"));
  $("kindAmount").addEventListener("click", () => setKind("amount"));
  $("filterSel").addEventListener("change", (e) => {
    S.filter = e.target.value;
    renderList(true);
  });
  $("search").addEventListener("input", (e) => {
    S.search = e.target.value;
    renderList();
  });
  $("search").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      const first = filtered()[0];
      if (first) showItem(first), $("search").blur();
      e.preventDefault();
    }
    if (e.key === "Escape") $("search").blur();
  });
  $("list").addEventListener("click", (e) => {
    const row = e.target.closest(".row");
    if (!row) return;
    const it = S.byCode.get(row.dataset.code);
    if (S.view !== "record") setView("record");
    showItem(it);
  });

  $("recBtn").addEventListener("click", () => (S.recording ? stopRecording() : startRecording()));
  $("retakeBtn").addEventListener("click", retake);
  $("playMineBtn").addEventListener("click", playMine);
  $("playMeronBtn").addEventListener("click", () => playMeron());
  $("acceptBtn").addEventListener("click", accept);
  $("prevBtn").addEventListener("click", () => step(-1));
  $("nextBtn").addEventListener("click", () => step(1));
  for (const id of ["optAutoplay", "optAutostop", "optAutoNext"]) {
    if (ui[id] !== undefined) $(id).checked = ui[id];
    $(id).addEventListener("change", (e) => ((ui[id] = e.target.checked), saveUi()));
  }

  $("revFilter").addEventListener("change", buildReview);
  $("revNextBtn").addEventListener("click", reviewNext);
  $("rReplay").addEventListener("click", () => S.review.current && playUrl(recUrl(S.review.current.code)));
  $("rMeron").addEventListener("click", () => S.review.current && playMeron(S.review.current.code));
  $("rOk").addEventListener("click", () => S.review.current && reviewMark(S.review.current.code, "approved", true));
  $("rRetake").addEventListener("click", () => S.review.current && reviewMark(S.review.current.code, "retake", true));
  $("rSkip").addEventListener("click", reviewNext);
  $("revBody").addEventListener("click", (e) => {
    const btn = e.target.closest("button");
    if (!btn) return;
    const code = btn.closest("tr").dataset.code;
    const it = S.byCode.get(code);
    if (btn.dataset.a === "play") reviewShow(it);
    if (btn.dataset.a === "meron") playMeron(code);
    if (btn.dataset.a === "ok") reviewMark(code, "approved");
    if (btn.dataset.a === "retake") reviewMark(code, "retake");
  });

  $("exPreset").addEventListener("change", (e) => {
    const map = { none: 0, deeper: -2, brighter: 2, child: 5 };
    if (e.target.value in map) $("exPitch").value = map[e.target.value];
    $("exInfo").textContent = e.target.value === "child" ? "Note: +5 semitones may sound robotic - listen before using." : "";
  });
  $("exPitch").addEventListener("input", () => ($("exPreset").value = "custom"));
  $("exBtn").addEventListener("click", runExport);

  wireTimed();
  wireImport();
  wireBatch();
  document.addEventListener("keydown", onKey);
}

function onKey(e) {
  if (T.active) return timedKey(e);
  const tag = (e.target.tagName || "").toLowerCase();
  if (["input", "select", "textarea"].includes(tag) || document.querySelector("dialog[open]")) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key;
  if (S.view === "record") {
    if (k === " ") {
      e.preventDefault();
      if (e.repeat) return;
      return S.recording ? stopRecording() : startRecording();
    }
    if (e.repeat) return;
    if (k === "Enter") return e.preventDefault(), accept();
    if (k === "r" || k === "R") return retake();
    if (k === "p" || k === "P") return playMine();
    if (k === "m" || k === "M") return playMeron();
    if (k === "ArrowRight") return e.preventDefault(), step(1);
    if (k === "ArrowLeft") return e.preventDefault(), step(-1);
  } else if (S.view === "review") {
    if (e.repeat) return;
    const cur = S.review.current;
    if (k === " ") return e.preventDefault(), cur ? playUrl(recUrl(cur.code)) : reviewNext();
    if (k === "a" || k === "A" || k === "Enter") return e.preventDefault(), cur ? reviewMark(cur.code, "approved", true) : reviewNext();
    if (k === "x" || k === "X") return cur && reviewMark(cur.code, "retake", true);
    if (k === "m" || k === "M") return cur && playMeron(cur.code);
    if (k === "n" || k === "N" || k === "ArrowRight") return reviewNext();
  }
}

// ---------------- timed mode ----------------
// One microphone stream stays open. Audio blocks carry a running sample position, and every
// window (one word) is a [start, end) range in that stream - so the cut is sample-exact and
// the take is always saved under the word that was on screen for that range.
const T = {
  active: false,
  phase: "idle", // countdown | window | overtime | paused | between
  settings: { sec: TIMED.defaultSec, lead: 3, beep: true, adaptive: true, font: 150, ...(ui.timed || {}) },
  kind: "name",
  codes: [],
  queue: [],
  idx: 0,
  round: "main",
  winSec: TIMED.defaultSec,
  pace: newPaceState(),
  sr: 48000,
  pos: 0,
  chunks: [], // { pos, data }
  win: null,
  countEnd: 0,
  after: null,
  roundNote: "",
  tally: { saved: 0, check: 0, missed: 0, bad: 0 },
  floorBuf: [],
  noiseFloorDb: -60,
  lastDb: -100,
  history: [], // recent finished windows { code, round, idx, verdict, saved }
  saveChain: Promise.resolve(),
  raf: 0,
};
const secToSamples = (sec) => Math.round(sec * T.sr);

function saveTimedSettings() {
  ui.timed = T.settings;
  saveUi();
}

function readTimedSettings() {
  T.settings.sec = clampSec($("tSec").value);
  T.settings.lead = Math.max(0, Math.min(5, Math.round(Number($("tLead").value) || 0)));
  T.settings.beep = $("tBeep").checked;
  T.settings.adaptive = $("tAdaptive").checked;
  T.settings.font = Math.max(60, Math.min(220, Number($("tFont").value) || 150));
  $("tFontVal").textContent = T.settings.font + " px";
  saveTimedSettings();
}

function wireTimed() {
  $("tSec").value = T.settings.sec;
  $("tLead").value = T.settings.lead;
  $("tBeep").checked = T.settings.beep;
  $("tAdaptive").checked = T.settings.adaptive;
  $("tFont").value = T.settings.font;
  $("tFontVal").textContent = T.settings.font + " px";
  for (const id of ["tSec", "tLead", "tBeep", "tAdaptive", "tFont"]) $(id).addEventListener("change", readTimedSettings);
  $("tFont").addEventListener("input", readTimedSettings);
  $("tStart").addEventListener("click", startTimed);
  $("tPauseBtn").addEventListener("click", timedPauseToggle);
  $("tBackBtn").addEventListener("click", timedBack);
  $("tRedoBtn").addEventListener("click", timedRedo);
  $("tBadBtn").addEventListener("click", timedBad);
  $("tStopBtn").addEventListener("click", () => finishTimed("stopped"));
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && T.active && ["window", "overtime", "countdown"].includes(T.phase)) timedPause();
  });
}

function pendingCounts(codes) {
  const c = { missed: 0, bad: 0, check: 0 };
  for (const code of codes) {
    const p = S.pending[code];
    if (p && c[p.reason] !== undefined) c[p.reason]++;
  }
  return c;
}

function renderTimedPlan() {
  const box = $("tPlan");
  if (!box) return;
  const btn = $("tStart");
  if (!S.speaker) {
    box.textContent = "Create or pick a speaker first (top left).";
    btn.disabled = true;
    return;
  }
  const list = S.items[S.kind];
  const codes = list.map((it) => it.code);
  const q = buildTimedQueue(codes, S.status, S.pending);
  const good = codes.filter((c) => isGood(c, S.status, S.pending)).length;
  const pc = pendingCounts(q.retake);
  const kindName = S.kind === "name" ? "Names" : "Amounts";
  box.replaceChildren();
  const line = (html) => {
    const d = document.createElement("div");
    d.innerHTML = html;
    box.append(d);
    return d;
  };
  line(`List: <b>${kindName}</b> (${list.length}) - switch Names / Amounts on the left.`);
  line(`Good takes: <b>${good}</b> &middot; still to record: <b>${q.main.length}</b> &middot; waiting for a retake: <b>${q.retake.length}</b>` + (q.retake.length ? ` <span class="muted">(missed ${pc.missed}, bad ${pc.bad}, check ${pc.check})</span>` : ""));
  const first = q.main[0] || q.retake[0];
  if (first) {
    const it = S.byCode.get(first);
    const d = line(`Starts at: <b></b> <span class="muted"></span>`);
    d.querySelector("b").textContent = it.geez;
    d.querySelector(".muted").textContent = `#${list.indexOf(it) + 1} (${it.code})` + (q.main.length ? "" : " - retake round");
    const mins = Math.ceil(((q.main.length + q.retake.length) * (T.settings.sec + 0.3)) / 60);
    line(`<span class="muted">About ${mins} min of recording at ${T.settings.sec} s per word.</span>`);
  } else line("Everything in this list has a good take.");
  btn.disabled = !first;
  btn.innerHTML = q.main.length ? "Start timed session &middot; ጀምር" : q.retake.length ? "Start retake round &middot; ጀምር" : "All done";
}

async function startTimed() {
  if (T.active) return;
  if (B.rec) return toast("Stop the AI batch recording first", true);
  if (!S.speaker) return toast("Create or pick a speaker first", true);
  if (!S.consent) return openConsent();
  readTimedSettings();
  if (S.recording) stopRecording(true);
  discardTake();
  let mic;
  try {
    mic = await ensureMic();
  } catch (err) {
    return toast("Microphone: " + err.message, true, 5000);
  }
  T.kind = S.kind;
  T.codes = S.items[T.kind].map((it) => it.code);
  const q = buildTimedQueue(T.codes, S.status, S.pending);
  if (q.main.length) (T.round = "main"), (T.queue = q.main);
  else if (q.retake.length) (T.round = "retake"), (T.queue = q.retake);
  else return toast("Everything in this list has a good take");
  T.idx = 0;
  T.sr = mic.sampleRate;
  T.chunks = [];
  T.win = null;
  T.winSec = T.settings.sec;
  T.pace = newPaceState();
  T.tally = { saved: 0, check: 0, missed: 0, bad: 0 };
  T.history = [];
  T.active = true;
  $("player").pause();
  $("tSummary").classList.add("hidden");
  $("tGeez").style.fontSize = T.settings.font + "px";
  $("tLatin").style.fontSize = Math.max(18, Math.round(T.settings.font * 0.2)) + "px";
  $("tOverlay").classList.remove("hidden");
  $("tLast").textContent = "";
  $("tLast").className = "tlast";
  T.roundNote = T.round === "main" ? "" : `Retake round: ${T.queue.length} words`;
  renderTimedTop();
  beginCountdown(T.settings.lead, startWindow);
  cancelAnimationFrame(T.raf);
  T.raf = requestAnimationFrame(timedFrame);
}

function beginCountdown(sec, then) {
  T.win = null;
  if (!(sec > 0)) {
    T.phase = "between";
    return then();
  }
  T.phase = "countdown";
  T.countEnd = T.pos + secToSamples(sec);
  T.after = then;
  $("tGeez").textContent = "";
  $("tLatin").textContent = "";
  $("tCount").className = "tcount";
  const upcoming = S.byCode.get(T.queue[T.idx]);
  $("tNext").textContent = upcoming ? upcoming.geez : "";
  renderTimedTop();
}

function startWindow() {
  if (!T.active) return;
  if (T.idx >= T.queue.length) return endOfRound();
  const code = T.queue[T.idx];
  const it = S.byCode.get(code);
  T.phase = "window";
  T.win = {
    code,
    round: T.round,
    idx: T.idx,
    start: T.pos,
    end: T.pos + secToSamples(T.winSec),
    winMs: Math.round(T.winSec * 1000),
    overtime: false,
    otEnd: 0,
    quiet: 0,
    skipMs: T.settings.beep ? 160 : 0,
  };
  $("tCount").className = "tcount hidden";
  $("tGeez").textContent = it.geez;
  $("tLatin").textContent = it.latin ? it.latin.split(/\s+/).slice(0, 3).join(" / ") : "";
  const nx = S.byCode.get(T.queue[T.idx + 1]);
  $("tNext").textContent = nx ? nx.geez : T.round === "main" ? "(end of list)" : "(end of retake round)";
  $("tBarFill").classList.remove("over");
  renderTimedTop();
  if (T.settings.beep) beep();
}

function beep() {
  const ctx = S.mic?.ctx;
  if (!ctx) return;
  const t = ctx.currentTime + 0.005;
  const o = ctx.createOscillator();
  const g = ctx.createGain();
  o.type = "sine";
  o.frequency.value = 880;
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(0.06, t + 0.01);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.09);
  o.connect(g).connect(ctx.destination);
  o.start(t);
  o.stop(t + 0.1);
}

/** Live noise floor: 10th percentile of block levels over the last ~8 s. */
function updateFloor(db) {
  T.floorBuf.push(db);
  const keep = Math.ceil((T.sr * 8) / 2048);
  if (T.floorBuf.length > keep) T.floorBuf.splice(0, T.floorBuf.length - keep);
  if (T.floorBuf.length % 8 === 0 || T.floorBuf.length < 8) {
    const s = T.floorBuf.slice().sort((a, b) => a - b);
    T.noiseFloorDb = Math.max(-90, s[Math.floor(s.length * 0.1)]);
  }
}

function timedBlock(block) {
  T.chunks.push({ pos: T.pos, data: block });
  T.pos += block.length;
  const oldest = T.pos - secToSamples(30);
  while (T.chunks.length && T.chunks[0].pos + T.chunks[0].data.length < oldest) T.chunks.shift();
  const db = Math.max(-100, gainToDb(rmsOf(block)));
  updateFloor(db);
  const speakingDb = Math.max(T.noiseFloorDb + 12, -55);
  const quietDb = Math.max(T.noiseFloorDb + 8, -60);
  if (T.phase === "countdown") {
    if (T.pos >= T.countEnd) {
      const f = T.after;
      T.after = null;
      T.phase = "between";
      if (f) f();
    }
  } else if (T.phase === "window") {
    if (T.pos >= T.win.end) {
      // Still talking when time is up? Keep listening a little longer instead of cutting the word.
      if (db > speakingDb || T.lastDb > speakingDb) {
        T.phase = "overtime";
        T.win.overtime = true;
        T.win.otEnd = T.win.end + secToSamples(TIMED.maxOvertimeMs / 1000);
        T.win.quiet = 0;
        $("tBarFill").classList.add("over");
      } else finishWindow(T.pos);
    }
  } else if (T.phase === "overtime") {
    T.win.quiet = db < quietDb ? T.win.quiet + block.length : 0;
    if (T.win.quiet >= secToSamples(TIMED.quietStopMs / 1000) || T.pos >= T.win.otEnd) finishWindow(T.pos);
  }
  T.lastDb = db;
}

function sliceAudio(from, to) {
  const out = new Float32Array(Math.max(0, to - from));
  for (const c of T.chunks) {
    const a = Math.max(from, c.pos);
    const b = Math.min(to, c.pos + c.data.length);
    if (b > a) out.set(c.data.subarray(a - c.pos, b - c.pos), a - from);
  }
  return out;
}

function finishWindow(cutPos) {
  const w = T.win;
  T.win = null;
  const raw = sliceAudio(w.start, cutPos);
  judgeWindow(w, raw);
  T.idx++;
  startWindow();
}

function judgeWindow(w, raw) {
  const it = S.byCode.get(w.code);
  const res = analyzeWindow(raw, T.sr, { kind: T.kind, skipStartMs: w.skipMs, noiseFloorDb: T.noiseFloorDb });
  const touchedEnd = w.overtime || res.reasons.includes("cut_end");
  if (T.settings.adaptive) {
    const a = adaptPace(T.winSec, T.pace, { verdict: res.verdict, touchedEnd, speechEndMs: res.speechEndMs, windowMs: w.winMs });
    T.pace = a.state;
    if (a.changed) {
      T.winSec = a.winSec;
      $("tSecNow").classList.add("flash");
      setTimeout(() => $("tSecNow").classList.remove("flash"), 1200);
    }
  }
  const hist = { code: w.code, round: w.round, idx: w.idx, verdict: res.verdict, saved: false };
  T.history.push(hist);
  if (T.history.length > 5) T.history.shift();
  const last = $("tLast");
  if (res.verdict === "missed") {
    T.tally.missed++;
    S.pending[w.code] = { reason: "missed" };
    last.className = "tlast missed";
    last.textContent = `Nothing heard for ${it.geez} - it will come back in the retake round`;
    queueTimedSave(() => api("POST", `/api/speakers/${enc(S.speaker)}/timed`, { set: { [w.code]: "missed" } }));
  } else {
    const wav = encodeWav(res.samples, res.sampleRate);
    const flag = res.verdict === "check" ? "check" : undefined;
    if (flag) {
      T.tally.check++;
      S.pending[w.code] = { reason: "check" };
      last.className = "tlast check";
      last.textContent = `Saved ${it.geez}, but check: ` + res.reasons.map((r) => (WARNING_TEXT[r] || r).split(" - ")[0]).join(", ");
    } else {
      T.tally.saved++;
      delete S.pending[w.code];
      last.className = "tlast ok";
      last.textContent = `\u2713 Saved ${it.geez} (${(res.durationMs / 1000).toFixed(2)} s)`;
    }
    hist.saved = true;
    const meta = { mode: "timed", flag, warnings: res.warnings, workMs: w.winMs };
    queueTimedSave(async () => {
      try {
        const entry = await api("PUT", `/api/speakers/${enc(S.speaker)}/recordings/${enc(w.code)}`, wav, { "Content-Type": "audio/wav", "X-Take-Meta": JSON.stringify(meta) });
        const { code, ...rest } = entry;
        S.status[code] = rest;
        renderProgress();
      } catch (err) {
        hist.saved = false;
        S.pending[w.code] = { reason: "missed" };
        toast(`Could not save ${w.code}: ${err.message} - it will be asked again`, true, 5000);
        await api("POST", `/api/speakers/${enc(S.speaker)}/timed`, { set: { [w.code]: "missed" } }).catch(() => {});
      }
    });
  }
  renderTimedTop();
}

function queueTimedSave(fn) {
  T.saveChain = T.saveChain.then(fn).catch((err) => toast("Save problem: " + err.message, true, 5000));
}

function endOfRound() {
  T.phase = "between";
  T.win = null;
  if (T.round === "main") {
    const retake = T.codes.filter((c) => S.pending[c]);
    if (retake.length) {
      T.round = "retake";
      T.queue = retake;
      T.idx = 0;
      T.roundNote = `List finished! Retake round: ${retake.length} words`;
      return beginCountdown(Math.max(3, T.settings.lead), startWindow);
    }
  }
  finishTimed("done");
}

function discardWindow() {
  T.win = null;
  T.after = null;
}

function timedPause() {
  if (!T.active || !["window", "overtime", "countdown"].includes(T.phase)) return;
  discardWindow();
  T.phase = "paused";
  $("tCount").className = "tcount paused";
  $("tCount").textContent = "Paused - press Space to continue";
  const resumeWith = S.byCode.get(T.queue[T.idx]);
  $("tNext").textContent = resumeWith ? resumeWith.geez : "";
  $("tGeez").textContent = "";
  $("tLatin").textContent = "";
  $("tPauseBtn").innerHTML = "Continue (Space) &middot; ቀጥል";
}

function timedPauseToggle() {
  if (T.phase === "paused") {
    $("tPauseBtn").innerHTML = "Pause (Space) &middot; ቆም";
    return beginCountdown(Math.max(1, T.settings.lead), startWindow);
  }
  timedPause();
}

function timedBack() {
  if (!T.active || !["window", "overtime", "paused"].includes(T.phase)) return;
  discardWindow();
  T.idx = Math.max(0, T.idx - 1);
  T.pace.touchRun = 0;
  $("tPauseBtn").innerHTML = "Pause (Space) &middot; ቆም";
  $("tLast").className = "tlast";
  $("tLast").textContent = "Going back one word - say it again";
  startWindow();
}

function timedRedo() {
  if (!T.active || !["window", "overtime", "paused"].includes(T.phase)) return;
  discardWindow();
  $("tPauseBtn").innerHTML = "Pause (Space) &middot; ቆም";
  startWindow();
}

/**
 * B = bad. Pressed in the first 0.7 s of a word it almost always means the word just said, so
 * the previous word goes to the retake queue and the current one carries on. Later than that
 * it means the current word: it is skipped and queued.
 */
function timedBad() {
  if (!T.active || !["window", "overtime"].includes(T.phase)) return;
  const w = T.win;
  const prev = T.history[T.history.length - 1];
  const early = T.pos - w.start < secToSamples(0.7);
  const markBad = (code, wasSaved) => {
    S.pending[code] = { reason: "bad" };
    T.tally.bad++;
    queueTimedSave(async () => {
      await api("POST", `/api/speakers/${enc(S.speaker)}/timed`, { set: { [code]: "bad" } });
      if (wasSaved) {
        const entry = await api("POST", `/api/speakers/${enc(S.speaker)}/status/${enc(code)}`, { status: "retake" });
        S.status[code] = entry;
      }
    });
    $("tLast").className = "tlast missed";
    $("tLast").textContent = `Marked ${S.byCode.get(code).geez} as bad - it will come back in the retake round`;
  };
  if (early && prev && prev.round === w.round && prev.idx === w.idx - 1) {
    if (prev.verdict === "ok") T.tally.saved--;
    else if (prev.verdict === "check") T.tally.check--;
    else if (prev.verdict === "missed") T.tally.missed--;
    prev.verdict = "bad";
    markBad(prev.code, prev.saved);
    renderTimedTop();
    return;
  }
  discardWindow();
  markBad(w.code, false);
  T.idx++;
  renderTimedTop();
  startWindow();
}

async function finishTimed(why) {
  if (!T.active) return;
  T.active = false;
  T.phase = "idle";
  discardWindow();
  cancelAnimationFrame(T.raf);
  $("tOverlay").classList.add("hidden");
  $("tPauseBtn").innerHTML = "Pause (Space) &middot; ቆም";
  const sum = $("tSummary");
  sum.classList.remove("hidden");
  sum.textContent = "Saving the last words...";
  await T.saveChain;
  try {
    S.pending = (await api("GET", `/api/speakers/${enc(S.speaker)}/timed`)).pending;
    S.status = await api("GET", `/api/speakers/${enc(S.speaker)}/status`);
  } catch (err) {
    toast("Could not refresh: " + err.message, true);
  }
  const t = T.tally;
  const left = T.codes.filter((c) => S.pending[c]).length;
  const paceNote = T.settings.adaptive && T.winSec !== T.settings.sec ? `\nYour pace ended at ${T.winSec} s per word - saved as the new setting.` : "";
  if (T.settings.adaptive && T.winSec !== T.settings.sec) {
    T.settings.sec = clampSec(T.winSec);
    $("tSec").value = T.settings.sec;
    saveTimedSettings();
  }
  sum.textContent =
    (why === "done" ? "Session finished." : "Session stopped - your progress is saved. Press Start to continue where you stopped.") +
    `\nSaved ${t.saved} good, ${t.check} to check, ${t.missed} missed, ${t.bad} marked bad.` +
    (left ? `\n${left} words are waiting in the retake queue (left panel filter "Retake queue").` : "") +
    paceNote;
  renderList();
  renderProgress();
  renderTimedPlan();
  if (S.current) renderCurrent();
}

function renderTimedTop() {
  const t = T.tally;
  $("tTally").innerHTML = `<span class="ok">Saved ${t.saved}</span><span class="ck">Check ${t.check}</span><span class="ms">Missed ${t.missed}</span><span class="bd">Bad ${t.bad}</span>`;
  $("tSecNow").textContent = `${T.winSec.toFixed(2).replace(/0$/, "")} s per word` + (T.settings.adaptive ? " (auto)" : "");
  const n = Math.min(T.idx + 1, T.queue.length);
  $("tPos").textContent = `${T.round === "main" ? "Word" : "Retake"} ${n} of ${T.queue.length}`;
  $("tRound").textContent = T.round === "retake" ? T.roundNote || "Retake round" : "";
}

function timedFrame() {
  if (!T.active) return;
  if (T.phase === "countdown") {
    const left = Math.max(0, Math.ceil((T.countEnd - T.pos) / T.sr));
    $("tCount").textContent = left > 0 ? String(left) : "";
    $("tBarFill").style.width = "100%";
  } else if ((T.phase === "window" || T.phase === "overtime") && T.win) {
    const frac = (T.pos - T.win.start) / (T.win.end - T.win.start);
    $("tBarFill").style.width = Math.max(0, (1 - frac) * 100) + "%";
  }
  T.raf = requestAnimationFrame(timedFrame);
}

function timedKey(e) {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key;
  if ([" ", "ArrowLeft", "ArrowRight", "Escape", "Enter"].includes(k)) e.preventDefault();
  if (e.repeat) return;
  if (k === " ") return timedPauseToggle();
  if (k === "ArrowLeft") return timedBack();
  if (k === "r" || k === "R") return timedRedo();
  if (k === "b" || k === "B") return timedBad();
  if (k === "Escape") return finishTimed("stopped");
}

// ---------------- import a long recording ----------------
const IM = { pieces: [], sr: 24000, kind: "name", codes: [], startIndex: 0, shifts: {}, tick: [], sus: [], url: null };

function wireImport() {
  $("imSplit").addEventListener("click", importSplit);
  $("imSave").addEventListener("click", importSave);
  $("imBody").addEventListener("click", (e) => {
    const btn = e.target.closest("button");
    if (btn) {
      const i = Number(btn.closest("tr").dataset.i);
      const a = btn.dataset.a;
      if (a === "play") importPlay(i);
      if (a === "meron") {
        const row = alignPieces(IM.pieces.length, IM.codes, IM.startIndex, IM.shifts)[i];
        if (row.code) playMeron(row.code);
      }
      if (a === "up" || a === "down") {
        IM.shifts[i] = (IM.shifts[i] || 0) + (a === "up" ? 1 : -1);
        if (!IM.shifts[i]) delete IM.shifts[i];
        renderImport();
      }
      return;
    }
    const cb = e.target.closest("input[type=checkbox]");
    if (cb) {
      IM.tick[Number(cb.closest("tr").dataset.i)] = cb.checked;
      renderImportCount();
    }
  });
}

function findStartIndex(list, q) {
  const s = q.trim().toLowerCase();
  if (!s) {
    const codes = list.map((it) => it.code);
    const i = codes.findIndex((c) => !isGood(c, S.status, S.pending));
    return i < 0 ? 0 : i;
  }
  let i = list.findIndex((it) => it.code.toLowerCase() === s || it.geez.toLowerCase() === s);
  if (i < 0) i = list.findIndex((it) => it.latin.toLowerCase().split(/\s+/).includes(s));
  return i;
}

async function importSplit() {
  if (!S.speaker) return toast("Pick a speaker first", true);
  if (!S.consent) return openConsent();
  const file = $("imFile").files[0];
  if (!file) return toast("Choose the recording file first", true);
  const list = S.items[S.kind];
  const start = findStartIndex(list, $("imStart").value);
  if (start < 0) return toast("Could not find that first word in the list", true);
  $("imInfo").textContent = "Reading the file...";
  $("imSplit").disabled = true;
  try {
    const ab = await file.arrayBuffer();
    let ctx;
    try {
      ctx = new AudioContext({ sampleRate: 24000 });
    } catch {
      ctx = new AudioContext();
    }
    const buf = await ctx.decodeAudioData(ab);
    ctx.close();
    const n = buf.length;
    const mono = new Float32Array(n);
    for (let c = 0; c < buf.numberOfChannels; c++) {
      const d = buf.getChannelData(c);
      for (let i = 0; i < n; i++) mono[i] += d[i] / buf.numberOfChannels;
    }
    $("imInfo").textContent = "Finding the words...";
    await new Promise((r) => setTimeout(r, 20));
    const gap = Math.max(0.2, Math.min(2, Number($("imGap").value) || 0.4));
    const parts = splitOnSilence(mono, buf.sampleRate, { minSilenceMs: gap * 1000 });
    IM.sr = buf.sampleRate;
    IM.kind = S.kind;
    IM.codes = list.map((it) => it.code);
    IM.startIndex = start;
    IM.shifts = {};
    IM.pieces = parts.map((p) => {
      const res = processTake(mono.subarray(p.start, p.end), buf.sampleRate, S.kind);
      return { ...p, res };
    });
    IM.sus = suspiciousLengths(IM.pieces.map((p) => p.voicedMs), IM.kind);
    const rows = alignPieces(IM.pieces.length, IM.codes, IM.startIndex, IM.shifts);
    IM.tick = rows.map((r, i) => !!r.code && !r.dup && !IM.sus[i] && IM.pieces[i].res.samples.length > 0 && !isGood(r.code, S.status, S.pending));
    const durMin = (n / buf.sampleRate / 60).toFixed(1);
    $("imInfo").textContent = `${durMin} min of audio, ${IM.pieces.length} pieces found, starting at ${list[start].geez} (${list[start].code}).`;
    renderImport();
  } catch (err) {
    $("imInfo").textContent = "Could not read this file: " + err.message;
  } finally {
    $("imSplit").disabled = false;
  }
}

function renderImport() {
  const rows = alignPieces(IM.pieces.length, IM.codes, IM.startIndex, IM.shifts);
  const frag = document.createDocumentFragment();
  rows.forEach((r, i) => {
    const p = IM.pieces[i];
    const it = r.code ? S.byCode.get(r.code) : null;
    const notes = [];
    if (IM.sus[i]) notes.push(IM.sus[i]);
    if (r.dup) notes.push("same word as another piece");
    if (!r.code) notes.push("past the end of the list");
    if (r.code && isGood(r.code, S.status, S.pending)) notes.push("already has a good take");
    if (IM.shifts[i]) notes.push(`shifted ${IM.shifts[i] > 0 ? "+" : ""}${IM.shifts[i]} here`);
    const tr = document.createElement("tr");
    tr.dataset.i = i;
    tr.className = !r.code ? "none" : r.dup ? "dup" : IM.sus[i] ? "sus" : "";
    tr.innerHTML = `<td><input type="checkbox"></td><td class="muted"></td><td><button data-a="play" type="button">Play</button> <button data-a="meron" type="button">Meron</button></td><td class="g"></td><td class="code"></td><td></td><td class="n"></td><td><button data-a="down" type="button" title="This row and all below: one word earlier">-1</button> <button data-a="up" type="button" title="This row and all below: one word later">+1</button></td>`;
    const cb = tr.querySelector("input");
    cb.checked = !!IM.tick[i] && !!r.code;
    cb.disabled = !r.code || !p.res.samples.length;
    tr.children[1].textContent = String(i + 1);
    tr.children[3].textContent = it ? it.geez : "-";
    tr.children[4].textContent = r.code || "";
    tr.children[5].textContent = (p.voicedMs / 1000).toFixed(2) + " s";
    tr.children[6].textContent = notes.join("; ");
    frag.append(tr);
  });
  $("imBody").replaceChildren(frag);
  $("imReview").classList.toggle("hidden", !IM.pieces.length);
  renderImportCount();
}

function renderImportCount() {
  const n = IM.tick.filter(Boolean).length;
  $("imCount").textContent = `${n} of ${IM.pieces.length} pieces ticked`;
}

function importPlay(i) {
  const p = IM.pieces[i];
  if (!p || !p.res.samples.length) return toast("This piece is empty", true);
  if (IM.url) URL.revokeObjectURL(IM.url);
  IM.url = URL.createObjectURL(new Blob([encodeWav(p.res.samples, p.res.sampleRate)], { type: "audio/wav" }));
  playUrl(IM.url);
}

async function importSave() {
  if (!S.speaker || !S.consent) return toast("Pick a speaker with consent first", true);
  const rows = alignPieces(IM.pieces.length, IM.codes, IM.startIndex, IM.shifts);
  const chosen = rows.filter((r, i) => IM.tick[i] && r.code);
  const seen = new Set();
  for (const r of chosen) {
    if (seen.has(r.code)) return toast(`Two ticked pieces are both ${r.code} - untick one`, true, 5000);
    seen.add(r.code);
  }
  if (!chosen.length) return toast("Nothing ticked", true);
  $("imSave").disabled = true;
  let ok = 0;
  let check = 0;
  try {
    for (const r of chosen) {
      const p = IM.pieces[r.piece];
      const needsCheck = !!IM.sus[r.piece] || p.res.warnings.some((w) => ["clipped", "too_quiet", "too_short"].includes(w));
      const meta = { mode: "import", flag: needsCheck ? "check" : undefined, warnings: p.res.warnings };
      const entry = await api("PUT", `/api/speakers/${enc(S.speaker)}/recordings/${enc(r.code)}`, encodeWav(p.res.samples, p.res.sampleRate), {
        "Content-Type": "audio/wav",
        "X-Take-Meta": JSON.stringify(meta),
      });
      const { code, ...rest } = entry;
      S.status[code] = rest;
      if (needsCheck) (S.pending[code] = { reason: "check" }), check++;
      else delete S.pending[code], ok++;
      IM.tick[r.piece] = false;
      $("imCount").textContent = `Saving... ${ok + check} of ${chosen.length}`;
    }
    toast(`Saved ${ok + check} words` + (check ? ` (${check} need a check)` : ""));
  } catch (err) {
    toast("Save failed: " + err.message, true, 5000);
  } finally {
    $("imSave").disabled = false;
    renderImport();
    renderList();
    renderProgress();
    renderTimedPlan();
  }
}

// ---------------- AI batch mode ----------------
// An AI voice reads a short list (10-21 words) with pauses. The recording is split into exactly that
// many pieces (splitExactN), each piece is shown next to its word, and ticked rows are saved through
// the normal save path (processTake + PUT), marked mode "ai-batch" with the voice label and batch id.
const B = {
  batches: [],
  current: null, // batch object
  rec: false,
  chunks: [],
  sr: 48000,
  live: null, // live piece counter while recording
  audio: null, // Float32Array of the whole reading
  audioSr: 48000,
  res: null, // splitExactN result
  pool: [], // all pieces in time order (+ take = processTake result)
  map: [], // word index -> pool index | null
  tick: [],
  bad: [],
  goodAlready: [],
  saving: false,
  url: null,
  playing: -1,
  timer: 0,
};
const batchUi = { size: BATCH.defaultSize, test: false, script: "geez", pause: 1, voice: "", autoStop: true, marker: "next", source: "pc", appTarget: "claude", ...(ui.batch || {}) };
const saveBatchUi = () => ((ui.batch = batchUi), saveUi());
/** JSON for the X-Take-Meta header: non-ASCII (e.g. an Amharic voice label) as \u escapes. */
const asciiJson = (o) => JSON.stringify(o).replace(/[\u007f-\uffff]/g, (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
const batchItems = (b) => b.codes.map((c) => S.byCode.get(c)).filter(Boolean);
const fmtSec = (ms) => (ms / 1000).toFixed(2) + " s";

function wireBatch() {
  $("bSize").value = clampBatchSize(batchUi.size);
  $("bScript").value = batchUi.script;
  $("bPause").value = String(batchUi.pause);
  $("bVoice").value = batchUi.voice;
  $("bAutoStop").checked = batchUi.autoStop;
  $("bMarker").value = batchUi.marker;
  $("bAppTarget").value = APP_TARGETS.includes(batchUi.appTarget) ? batchUi.appTarget : "claude";
  ({ mic: $("bSrcMic"), app: $("bSrcApp") }[batchUi.source] || $("bSrcPc")).checked = true;
  const showSource = () => {
    const src = batchSource();
    $("bPcHelp").classList.toggle("hidden", src !== "pc");
    $("bAppHelp").classList.toggle("hidden", src !== "app");
    $("bMicHelp").classList.toggle("hidden", src !== "mic");
  };
  B.showSource = showSource;
  showSource();
  for (const id of ["bSrcPc", "bSrcMic", "bSrcApp"])
    $(id).addEventListener("change", () => {
      batchUi.source = batchSource();
      saveBatchUi();
      showSource();
    });
  $("bAppTarget").addEventListener("change", () => {
    batchUi.appTarget = $("bAppTarget").value;
    saveBatchUi();
  });
  const read = () => {
    batchUi.size = clampBatchSize($("bSize").value);
    batchUi.script = $("bScript").value;
    batchUi.pause = Number($("bPause").value) || 1;
    batchUi.voice = $("bVoice").value.trim().slice(0, 60);
    batchUi.autoStop = $("bAutoStop").checked;
    batchUi.marker = $("bMarker").value;
    saveBatchUi();
  };
  for (const id of ["bSize", "bScript", "bPause", "bVoice", "bAutoStop", "bRetake", "bMarker"]) $(id).addEventListener("change", () => (read(), renderBatchPlan()));
  $("bSize").addEventListener("blur", () => ($("bSize").value = clampBatchSize($("bSize").value)));
  // Changing how names are written re-writes the prompt of the current batch (same words).
  $("bScript").addEventListener("change", () => B.current && renderBatchCurrent());
  $("bPause").addEventListener("change", () => B.current && renderBatchCurrent());
  $("bMarker").addEventListener("change", () => B.current && renderBatchCurrent());
  $("bMake").addEventListener("click", () => makeBatch());
  $("bNext").addEventListener("click", () => makeBatch());
  $("bTest").addEventListener("click", () => {
    batchUi.test = true;
    saveBatchUi();
    renderBatchPlan();
    toast("Next batch will contain 3 items for testing");
  });
  $("bCopy").addEventListener("click", copyPrompt);
  $("bRec").addEventListener("click", () => (B.rec ? stopBatchRec() : startBatchRec()));
  $("bFile").addEventListener("change", batchFile);
  $("bSave").addEventListener("click", saveBatch);
  $("bPlayAll").addEventListener("click", () => (B.playing >= 0 ? stopBatchPlay() : batchPlayAll(0)));
  $("bTickConf").addEventListener("click", () => {
    B.tick = defaultTicks(B.map, B.pool, { doubt: EXACT_N_DOUBT, goodAlready: B.goodAlready }).map((t, i) => t && !B.bad[i] && usable(i));
    renderBatchGrid();
  });
  $("bResplit").addEventListener("click", () => B.audio && runBatchSplit());
  $("bBody").addEventListener("click", (e) => {
    const tr = e.target.closest("tr");
    if (!tr) return;
    const i = Number(tr.dataset.i);
    const btn = e.target.closest("button");
    if (btn) {
      const a = btn.dataset.a;
      if (a === "play") batchPlayRow(i);
      if (a === "meron") playMeron(B.current.codes[i]);
      if (a === "up" || a === "down") batchSlide(i, a);
      if (a === "bad") {
        B.bad[i] = !B.bad[i];
        if (B.bad[i]) B.tick[i] = false;
        renderBatchGrid();
      }
      return;
    }
    const cb = e.target.closest("input[type=checkbox]");
    if (cb) {
      B.tick[i] = cb.checked;
      if (cb.checked) B.bad[i] = false;
      renderBatchGrid();
    }
  });
  $("bExtras").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-p]");
    if (btn) playPoolPiece(Number(btn.dataset.p), -1);
    const mk = e.target.closest("button[data-m]");
    if (mk) playTake(B.markers[Number(mk.dataset.m)].take);
  });
  $("bHist").addEventListener("click", async (e) => {
    const btn = e.target.closest("button");
    if (!btn) return;
    const id = btn.closest("tr").dataset.id;
    const b = B.batches.find((x) => x.id === id);
    if (!b) return;
    if (btn.dataset.a === "open") openBatch(b);
    if (btn.dataset.a === "discard") {
      try {
        const upd = await api("POST", `/api/speakers/${enc(S.speaker)}/batches/${enc(id)}`, { state: "discarded" });
        Object.assign(b, upd);
        if (B.current?.id === id) closeBatch();
        renderBatchPlan();
        toast(`${id} discarded - its words can go into a new batch`);
      } catch (err) {
        toast(err.message, true);
      }
    }
  });
}

async function loadBatches() {
  if (B.rec) stopBatchRec(true);
  closeBatch();
  B.batches = [];
  if (S.speaker) {
    try {
      B.batches = (await api("GET", `/api/speakers/${enc(S.speaker)}/batches`)).batches;
    } catch (err) {
      toast("Could not load batches: " + err.message, true);
    }
    // reopen the batch this speaker was working on
    const last = (ui.batchCur || {})[S.speaker];
    const b = B.batches.find((x) => x.id === last && x.state === "open");
    if (b) openBatch(b, false);
  }
  renderBatchPlan();
}

function renderBatchPlan() {
  const box = $("bPlan");
  if (!box) return;
  const btn = $("bMake");
  box.replaceChildren();
  const line = (html) => {
    const d = document.createElement("div");
    d.innerHTML = html;
    box.append(d);
    return d;
  };
  if (!S.speaker) {
    line("Create or pick a speaker first (top left). Tip: use one speaker per AI voice, e.g. <b>AI ChatGPT</b>, so AI takes never mix with a real voice.");
    btn.disabled = true;
    renderBatchHistory();
    return;
  }
  const list = S.items[S.kind];
  const codes = list.map((it) => it.code);
  const q = buildTimedQueue(codes, S.status, S.pending);
  const inOpen = codesInOpenBatches(B.batches.filter((b) => b.kind === S.kind), B.current?.id);
  const next = pickBatch(codes, S.status, S.pending, batchUi.size, { exclude: inOpen, retake: $("bRetake").checked, test: batchUi.test });
  line(`List: <b>${S.kind === "name" ? "Names" : "Amounts"}</b> (${list.length}) &middot; still to record: <b>${q.main.length}</b> &middot; retake queue: <b>${q.retake.length}</b>` + (inOpen.size ? ` &middot; <span class="muted">${inOpen.size} words wait in other open batches</span>` : ""));
  if (next.codes.length) {
    const first = S.byCode.get(next.codes[0]);
    const d = line(`Next batch: <b>${next.codes.length}</b> words${next.from === "retake" ? " from the retake queue" : ""}, starting at <b></b> <span class="muted"></span>`);
    d.querySelector("b:last-of-type").textContent = first.geez;
    d.querySelector(".muted").textContent = `(${first.code})`;
    const batchSizeLabel = batchUi.test ? BATCH.testSize : batchUi.size;
    const left = q.main.length + q.retake.length;
    const nb = Math.ceil(left / batchSizeLabel);
    line(`<span class="muted">About ${nb} batch${nb === 1 ? "" : "es"} left in this list at ${batchSizeLabel} items each${batchUi.test ? " (test mode)" : ""}.</span>`);
  } else line("Nothing left to put in a batch for this list.");
  btn.disabled = !next.codes.length;
  btn.innerHTML = B.current ? "Make a new batch &middot; አዲስ ዝርዝር" : "Make batch &middot; ዝርዝር አዘጋጅ";
  renderBatchHistory();
}

async function makeBatch() {
  if (!S.speaker) return toast("Create or pick a speaker first", true);
  if (B.rec) return toast("Stop the recording first", true);
  const list = S.items[S.kind];
  const codes = list.map((it) => it.code);
  const inOpen = codesInOpenBatches(B.batches.filter((b) => b.kind === S.kind));
  const next = pickBatch(codes, S.status, S.pending, batchUi.size, { exclude: inOpen, retake: $("bRetake").checked, test: batchUi.test });
  if (!next.codes.length) return toast("Nothing left to put in a batch for this list");
  try {
    const b = await api("POST", `/api/speakers/${enc(S.speaker)}/batches`, {
      kind: S.kind,
      codes: next.codes,
      script: batchUi.script,
      pauseSec: batchUi.pause,
      voice: batchUi.voice,
      marker: batchUi.marker,
    });
    B.batches.push(b);
    batchUi.test = false;
    saveBatchUi();
    openBatch(b);
    $("bCurrent").scrollIntoView({ behavior: "smooth", block: "start" });
    toast(`${b.id}: ${b.codes.length} words - copy the prompt into the AI`);
  } catch (err) {
    toast("Could not make the batch: " + err.message, true, 5000);
  }
}

function openBatch(b, scroll = true) {
  if (B.rec) stopBatchRec(true);
  stopBatchPlay();
  B.current = b;
  B.audio = null;
  B.res = null;
  B.pool = [];
  B.markers = [];
  ui.batchCur = { ...(ui.batchCur || {}), [S.speaker]: b.id };
  saveUi();
  if (b.script) $("bScript").value = b.script;
  if (b.pauseSec) $("bPause").value = String(b.pauseSec);
  $("bMarker").value = b.marker || "pause";
  if (b.voice && !$("bVoice").value) $("bVoice").value = b.voice;
  $("bCurrent").classList.remove("hidden");
  $("bReview").classList.add("hidden");
  $("bDone").classList.add("hidden");
  $("bNext").classList.add("hidden");
  $("bRecInfo").textContent = "Not recording.";
  $("bFile").value = "";
  renderBatchCurrent();
  renderBatchPlan();
  if (scroll) $("bCurrent").scrollIntoView({ behavior: "smooth", block: "start" });
}

function closeBatch() {
  stopBatchPlay();
  B.current = null;
  B.audio = null;
  B.res = null;
  B.pool = [];
  B.markers = [];
  $("bCurrent")?.classList.add("hidden");
  $("bReview")?.classList.add("hidden");
}

function renderBatchCurrent() {
  const b = B.current;
  if (!b) return;
  const items = batchItems(b);
  const script = $("bScript").value;
  const pauseSec = Number($("bPause").value) || 1;
  const marker = $("bMarker").value;
  $("bPrompt").value = buildPrompt(items, { script, pauseSec, kind: b.kind, marker });
  $("bPrompt").rows = Math.min(34, (marker === "pause" ? 1 : 2) * items.length + 9);
  $("bId").textContent = b.id;
  const pr = batchProgress(b, S.status, S.pending);
  $("bState").className = "badge " + pr.state;
  $("bState").textContent = pr.state;
  $("bMeta").textContent = `${b.codes.length} ${b.kind === "name" ? "names" : "amounts"} - made ${new Date(b.createdAt).toLocaleString()}` + (pr.good ? ` - ${pr.good} already good` : "");
  $("bCopied").textContent = "";
}

async function copyPrompt() {
  const text = $("bPrompt").value;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    $("bPrompt").select();
    document.execCommand("copy");
  }
  $("bCopied").textContent = "Copied - paste it into the AI app, then press Start below. ተቀድቷል";
}

// ----- capture: live microphone -----
/** Which source is picked: "app" only counts when its row is shown (on a Mac). */
function batchSource() {
  if ($("bSrcApp").checked && !$("bSrcAppRow").classList.contains("hidden")) return "app";
  return $("bSrcMic").checked ? "mic" : "pc";
}

async function startBatchRec() {
  if (B.appPending) return closeAppSound("Cancelled.");
  if (!B.current) return toast("Make a batch first", true);
  if (!S.consent) return openConsent();
  if (T.active || S.recording) return toast("Another recording is running", true);
  const source = batchSource();
  let sr;
  if (source === "app") {
    try {
      sr = await openAppSound();
    } catch (err) {
      $("bRecInfo").textContent = err.message;
      return toast(err.message, true, 12000);
    }
  } else if (source === "mic") {
    try {
      sr = (await ensureMic()).sampleRate;
    } catch (err) {
      return toast("Microphone: " + err.message, true, 5000);
    }
  } else {
    try {
      sr = await openPcSound();
    } catch (err) {
      $("bRecInfo").textContent = err.message;
      return toast(err.message, true, 9000);
    }
  }
  stopBatchPlay();
  $("player").pause();
  B.source = source;
  B.chunks = [];
  B.sr = sr;
  B.live = { floor: [], floorDb: -70, inSpeech: false, voiced: 0, quiet: 0, pieces: 0, heard: false, total: 0, sinceLast: 0 };
  B.rec = true;
  $("bRec").classList.add("on");
  $("bRecLabel").innerHTML = "Stop &middot; አቁም";
  $("bReview").classList.add("hidden");
  $("bRecInfo").textContent =
    source === "app" ? appTapMessage({ event: "ready" }, $("bAppTarget").value) : source === "pc" ? "Recording PC sound - go to the AI and let it read now." : "Recording - let the AI read now.";
}

/**
 * "Claude app (Mac)": the server runs a small Mac helper that taps only that app's sound and streams it here.
 * Resolves with the sample rate once the tap is ready (it may first wait until the app makes sound).
 */
function openAppSound() {
  const target = $("bAppTarget").value;
  const ctl = new AbortController();
  B.appCtl = ctl;
  B.appPending = true;
  $("bRecLabel").innerHTML = "Cancel &middot; ተው";
  return new Promise((resolve, reject) => {
    let ready = false;
    let failed = null;
    const reader = new FrameReader({
      onStatus: (s) => {
        if (s.event === "ready") {
          ready = true;
          B.appPending = false;
          resolve(s.rate);
          return;
        }
        if (s.event === "error") failed = new Error(appTapMessage(s, target));
        if (s.event === "ended") return;
        const msg = appTapMessage(s, target);
        if (msg && !B.rec) $("bRecInfo").textContent = msg;
      },
      onAudio: (f32) => {
        if (!B.rec || B.source !== "app") return;
        for (let o = 0; o < f32.length; o += 2048) {
          const block = f32.subarray(o, Math.min(f32.length, o + 2048));
          const db = Math.max(-60, gainToDb(peakOf(block)));
          batchBlock(block, ((db + 60) / 60) * 100 + "%");
          if (!B.rec) break;
        }
      },
    });
    fetch("/api/apptap/stream", { method: "POST", body: JSON.stringify({ target }), signal: ctl.signal, headers: { "Content-Type": "application/json" } })
      .then(async (r) => {
        if (!r.ok || !r.body) throw new Error("The recorder server refused (HTTP " + r.status + ")");
        const rd = r.body.getReader();
        for (;;) {
          const { done, value } = await rd.read();
          if (done) break;
          reader.push(value);
        }
        // stream ended
        if (!ready) throw failed || new Error("The Mac helper stopped before recording started.");
        if (B.rec && B.source === "app") {
          if (failed) toast(failed.message, true, 9000);
          stopBatchRec();
        }
      })
      .catch((err) => {
        if (ctl.signal.aborted) err = new Error(B.appCancelMsg || "Stopped.");
        B.appPending = false;
        if (B.appCtl === ctl) B.appCtl = null;
        if (!ready) {
          $("bRecLabel").innerHTML = "Start &middot; ጀምር";
          reject(err);
        }
      });
  });
}

function closeAppSound(msg) {
  B.appCancelMsg = msg || "";
  const ctl = B.appCtl;
  B.appCtl = null;
  if (ctl) ctl.abort();
}

/**
 * "Record PC sound": share a tab or the screen WITH audio (Chrome / Edge need video in the request;
 * the video track is stopped at once). Returns the sample rate. Throws with a how-to-fix message.
 */
async function openPcSound() {
  if (!navigator.mediaDevices?.getDisplayMedia) throw new Error("This browser cannot record PC sound. Use Chrome or Edge, or switch to Microphone.");
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false },
      systemAudio: "include",
      selfBrowserSurface: "exclude",
      surfaceSwitching: "include",
      preferCurrentTab: false,
    });
  } catch (err) {
    if (err && err.name === "NotAllowedError") throw new Error("Sharing was cancelled. Press Start again and pick the AI's tab (or Entire screen).");
    throw new Error("Could not share PC sound: " + (err?.message || err));
  }
  for (const t of stream.getVideoTracks()) t.stop();
  const audio = stream.getAudioTracks();
  if (!audio.length) {
    for (const t of stream.getTracks()) t.stop();
    throw new Error('No sound was shared. Press Start again, pick the AI\'s TAB (or "Entire screen" for an app) and switch ON "Also share tab audio" / "Share system audio". A single app window cannot share its sound.');
  }
  const cap = await buildCapture(new MediaStream(audio), (c, block) => {
    if (!B.rec || B.source !== "pc") return;
    const db = Math.max(-60, gainToDb(peakOf(block)));
    batchBlock(block, ((db + 60) / 60) * 100 + "%");
  });
  audio[0].addEventListener("ended", () => B.rec && B.source === "pc" && stopBatchRec());
  B.pcCap = cap;
  return cap.sampleRate;
}

function closePcSound() {
  const cap = B.pcCap;
  B.pcCap = null;
  if (!cap) return;
  for (const t of cap.stream.getTracks()) t.stop();
  cap.ctx.close().catch(() => {});
}

/** One mic block while recording a batch: keep it, update the meter and a rough live word count. */
function batchBlock(block, meterWidth) {
  $("bMeter").style.width = meterWidth;
  B.chunks.push(block);
  const L = B.live;
  const n = block.length;
  L.total += n;
  const db = Math.max(-100, gainToDb(rmsOf(block)));
  L.floor.push(db);
  if (L.floor.length > 400) L.floor.shift();
  if (L.floor.length % 10 === 1) {
    const s = L.floor.slice().sort((a, b) => a - b);
    L.floorDb = s[Math.floor(s.length * 0.1)];
  }
  const speaking = db > Math.max(L.floorDb + 12, -55);
  if (speaking) {
    L.voiced += n;
    L.quiet = 0;
    if (!L.inSpeech && L.voiced > B.sr * 0.12) (L.inSpeech = true), L.pieces++, (L.heard = true);
  } else {
    L.quiet += n;
    if (L.quiet > B.sr * 0.35) (L.inSpeech = false), (L.voiced = 0);
  }
  const want = B.current.codes.length;
  const secs = L.total / B.sr;
  if (Math.floor(secs * 4) !== Math.floor(((L.total - n) / B.sr) * 4)) {
    const marker = $("bMarker").value;
    const expected = marker === "pause" ? want : marker === "next2" ? `about ${3 * want}: ${want} items + repeated markers` : `about ${2 * want}: ${want} items + markers`;
    $("bRecInfo").textContent = `Recording ${Math.floor(secs / 60)}:${String(Math.floor(secs % 60)).padStart(2, "0")} - pieces heard: ${L.pieces} (expecting ${expected}, plus any AI talk)` + (!L.heard && secs > 20 ? " - nothing heard yet: is the AI playing, is the volume up?" : "");
  }
  if ($("bAutoStop").checked && L.pieces >= want && L.quiet > B.sr * 4) return stopBatchRec();
  if (secs > 8 * 60) return stopBatchRec();
}

function stopBatchRec(cancel = false) {
  if (!B.rec) return;
  B.rec = false;
  if (B.source === "pc") closePcSound();
  if (B.source === "app") closeAppSound();
  $("bRec").classList.remove("on");
  $("bRecLabel").innerHTML = "Start &middot; ጀምር";
  $("bMeter").style.width = "0";
  const total = B.chunks.reduce((n, c) => n + c.length, 0);
  const audio = new Float32Array(total);
  let o = 0;
  for (const c of B.chunks) audio.set(c, o), (o += c.length);
  B.chunks = [];
  if (cancel) return ($("bRecInfo").textContent = "Recording cancelled.");
  $("bRecInfo").textContent = `Recorded ${(total / B.sr).toFixed(1)} s - splitting...`;
  B.audio = audio;
  B.audioSr = B.sr;
  setTimeout(runBatchSplit, 20);
}

// ----- capture: file -----
async function batchFile() {
  const file = $("bFile").files[0];
  if (!file || !B.current) return;
  if (!S.consent) return openConsent();
  if (B.rec) stopBatchRec(true);
  $("bRecInfo").textContent = "Reading the file...";
  try {
    const ab = await file.arrayBuffer();
    let ctx;
    try {
      ctx = new AudioContext({ sampleRate: 24000 });
    } catch {
      ctx = new AudioContext();
    }
    const buf = await ctx.decodeAudioData(ab);
    ctx.close();
    const n = buf.length;
    const mono = new Float32Array(n);
    for (let c = 0; c < buf.numberOfChannels; c++) {
      const d = buf.getChannelData(c);
      for (let i = 0; i < n; i++) mono[i] += d[i] / buf.numberOfChannels;
    }
    B.audio = mono;
    B.audioSr = buf.sampleRate;
    $("bRecInfo").textContent = `File: ${(n / buf.sampleRate).toFixed(1)} s - splitting...`;
    setTimeout(runBatchSplit, 20);
  } catch (err) {
    $("bRecInfo").textContent = "Could not read this file: " + err.message;
  }
}

// ----- split + review grid -----
const usable = (i) => B.map[i] !== null && B.map[i] !== undefined && B.pool[B.map[i]]?.take.samples.length > 0;

function runBatchSplit() {
  const b = B.current;
  if (!b || !B.audio) return;
  stopBatchPlay();
  const n = b.codes.length;
  const marker = $("bMarker").value;
  const useMarker = marker !== "pause" && $("bUseMarker").checked;
  const res = useMarker
    ? splitWithMarkers(B.audio, B.audioSr, n, { mode: marker })
    : { ...splitExactN(B.audio, B.audioSr, n, { dropChatter: $("bDropChatter").checked }), method: "pauses" };
  B.res = res;
  const { pool, map, markers } = poolFromSplit(res, n, B.audioSr, B.audio.length);
  const withTake = (p) => ({ ...p, take: processTake(B.audio.subarray(p.start, p.end), B.audioSr, b.kind) });
  B.pool = pool.map(withTake);
  B.markers = markers.map(withTake);
  B.map = map;
  B.bad = map.map(() => false);
  B.goodAlready = b.codes.map((c) => isGood(c, S.status, S.pending));
  B.tick = defaultTicks(map, B.pool, { doubt: EXACT_N_DOUBT, goodAlready: B.goodAlready }).map((t, i) => t && usable(i));
  const ambiguous = res.notes.includes("edge_ambiguous");
  const uncertain = res.notes.includes("order_uncertain");
  if (ambiguous || uncertain) B.tick = B.tick.map(() => false);
  // summary
  const info = $("bSplitInfo");
  const dur = (B.audio.length / B.audioSr).toFixed(1);
  const doubt = res.pieces.filter((p) => p.confidence < EXACT_N_DOUBT).length;
  const parts = [`${dur} s of audio. Found ${res.natural} pieces of sound for ${n} words.`];
  const before = res.dropped.filter((d) => d.why === "before").length;
  const after = res.dropped.filter((d) => d.why === "after").length;
  const noise = res.dropped.filter((d) => d.why === "noise").length;
  const markersOut = res.dropped.filter((d) => d.why === "marker").length;
  const fillers = res.dropped.filter((d) => d.why === "filler").length;
  const markerName = marker === "number" ? "number" : marker === "next2" ? '"Next. Next."' : '"Next"';
  if (res.method === "marker") parts.push(`Found ${res.markers} spoken ${marker === "number" ? "numbers" : marker === "next2" ? '"Next" marker sounds' : '"Next" markers'} and removed them${res.notes.includes("missing_marker") ? " (at least one was missing)" : ""}.`);
  if (fillers) parts.push(`Removed ${fillers} extra sound${fillers > 1 ? "s" : ""} (filler words, repeats).`);
  if (before) parts.push(`Left out ${before} piece${before > 1 ? "s" : ""} of AI talk at the start.`);
  if (after) parts.push(`Left out ${after} piece${after > 1 ? "s" : ""} of AI talk at the end.`);
  if (noise) parts.push(`Left out ${noise} short noise${noise > 1 ? "s" : ""}.`);
  if (res.notes.includes("merged")) parts.push("Some pieces were joined to fit the count.");
  if (res.notes.includes("split")) parts.push("Some pieces were cut in two to fit the count.");
  if (res.notes.includes("relabelled")) parts.push(`A piece first taken for a ${markerName} was used as a name.`);
  parts.push(doubt ? `${doubt} row${doubt > 1 ? "s" : ""} to check (orange, not ticked).` : "All rows look confident.");
  info.textContent = parts.join(" ");
  const warn = $("bWarn");
  const warns = [];
  if (!res.pieces.length) warns.push("No speech found in this recording. Check the microphone and the volume, then record again.");
  else if (res.pieces.length < n) warns.push(`Only ${res.pieces.length} pieces could be found for ${n} words - the AI may have skipped names. Listen and use the arrows, or record again.`);
  if (ambiguous) warns.push("There is one word-sized piece too many at the start or the end (like \"Okay\" or \"Done\"), so the words may be off by one. Listen to the first and last rows. If they are right, press \"Tick confident rows\". If the first word is missing, press \u25bc on row 1.");
  if (useMarker && res.notes.includes("marker_not_found")) warns.push(`Could not find the spoken ${markerName} between the names, so the names were found by the pauses only. If the AI did say ${markerName}, check the rows carefully (the ${markerName} may be inside some clips) or record again.`);
  if (uncertain) warns.push(`A ${markerName} was missing or unclear, so the order may have slipped from some row on. Nothing is ticked: press Play all, fix with the arrows, then press "Tick confident rows". "Next" mode is more reliable than numbers.`);
  const expectPieces = res.method === "marker" ? (marker === "next2" ? 3 * n : 2 * n) : n;
  if (res.natural > expectPieces + 6 || res.natural < n - 4) warns.push(`The recording looks very different from what was asked (${res.natural} pieces for ${n} words). Did the AI read the right list, once? Recording again may be faster than fixing.`);
  warn.textContent = warns.join(" ");
  warn.classList.toggle("hidden", !warns.length);
  $("bReview").classList.remove("hidden");
  $("bDone").classList.add("hidden");
  $("bNext").classList.add("hidden");
  $("bSave").disabled = false;
  $("bRecInfo").textContent = `Split done - ${res.pieces.length} pieces. Check them below.`;
  renderBatchGrid();
  $("bReview").scrollIntoView({ behavior: "smooth", block: "start" });
}

function confBadge(c) {
  if (c >= 0.85) return ["hi", "sure"];
  if (c >= EXACT_N_DOUBT) return ["mid", "likely"];
  return ["lo", "check"];
}

function renderBatchGrid() {
  const b = B.current;
  if (!b) return;
  const maxMs = Math.max(1, ...B.pool.map((p) => p.voicedMs));
  const frag = document.createDocumentFragment();
  b.codes.forEach((code, i) => {
    const it = S.byCode.get(code);
    const pi = B.map[i];
    const p = pi === null ? null : B.pool[pi];
    const notes = [];
    if (!p) notes.push("no piece for this word");
    else {
      if (p.extra === "before") notes.push("this piece was left out as AI talk at the start");
      if (p.extra === "after") notes.push("this piece was left out as AI talk at the end");
      if (p.extra === "noise") notes.push("this piece was left out as noise");
      if (p.extra === "marker") notes.push("this piece was removed as a marker word / number");
      if (p.extra === "filler") notes.push("this piece was removed as an extra sound");
      notes.push(...p.reasons);
      for (const w of p.take.warnings) if (w !== "noisy") notes.push((WARNING_TEXT[w] || w).split(" - ")[0]);
    }
    if (B.goodAlready[i]) notes.push("already has a good take (not changed unless ticked)");
    const tr = document.createElement("tr");
    tr.dataset.i = i;
    const doubt = p && p.confidence < EXACT_N_DOUBT;
    tr.className = [B.bad[i] ? "bad" : "", !p ? "none" : doubt ? "doubt" : "", B.playing === i ? "playing" : ""].join(" ").trim();
    tr.innerHTML = `<td><input type="checkbox"></td><td class="muted"></td><td class="g"><span></span><small></small></td>
      <td><button data-a="play" type="button">Play</button> <button data-a="meron" type="button" title="How Meron says it">Meron</button></td>
      <td class="pc"><span class="pbar"><i></i></span><span class="muted"></span></td><td><span class="conf"></span></td><td class="n"></td>
      <td><button data-a="up" type="button" title="Junk piece here: the pieces below move up one row">&#9650;</button> <button data-a="down" type="button" title="The AI skipped this word: the pieces move down one row from here">&#9660;</button></td>
      <td><button data-a="bad" type="button" title="Wrong or bad piece: retake later">Bad</button></td>`;
    const cb = tr.querySelector("input");
    cb.checked = !!B.tick[i];
    cb.disabled = !usable(i);
    tr.children[1].textContent = String(i + 1);
    tr.children[2].firstChild.textContent = it ? it.geez : code;
    tr.children[2].lastChild.textContent = `${code}${it && it.latin ? " - " + it.latin.split(/\s+/)[0] : ""}`;
    tr.querySelector('[data-a="play"]').disabled = !usable(i);
    if (p) {
      tr.querySelector(".pbar").classList.toggle("extra", !!p.extra);
      tr.querySelector(".pbar i").style.width = Math.round((p.voicedMs / maxMs) * 100) + "%";
      tr.querySelector(".pc .muted").textContent = fmtSec(p.voicedMs);
      const [cls, label] = p.extra ? ["lo", "left out"] : confBadge(p.confidence);
      const badge = tr.querySelector(".conf");
      badge.className = "conf " + cls;
      badge.textContent = p.extra ? label : `${label} ${Math.round(p.confidence * 100)}%`;
    }
    tr.querySelector('[data-a="bad"]').classList.toggle("on", !!B.bad[i]);
    tr.children[6].textContent = notes.join("; ");
    frag.append(tr);
  });
  $("bBody").replaceChildren(frag);
  // pieces not on any row (AI talk, noise, pushed off the end)
  const used = new Set(B.map.filter((x) => x !== null));
  const extras = B.pool.map((p, i) => ({ p, i })).filter(({ i }) => !used.has(i));
  const ex = $("bExtras");
  ex.replaceChildren();
  if (B.markers && B.markers.length) {
    const d = document.createElement("div");
    d.append(`Removed ${B.markers.length} ${$("bMarker").value === "number" ? "numbers" : $("bMarker").value === "next2" ? '"Next" marker sounds' : '"Next"'}: `);
    B.markers.forEach((p, k) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.dataset.m = k;
      btn.textContent = String(k + 1);
      btn.title = `Play (${fmtSec(p.voicedMs)})`;
      d.append(btn);
    });
    ex.append(d);
  }
  if (extras.length) {
    ex.append("Not used: ");
    for (const { p, i } of extras) {
      const what = { before: "AI talk at the start", after: "AI talk at the end", noise: "noise", marker: $("bMarker").value === "number" ? "number" : $("bMarker").value === "next2" ? '"Next" marker sound' : '"Next"', filler: "extra sound" }[p.extra] || "extra piece";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.dataset.p = i;
      btn.textContent = `Play ${what} (${fmtSec(p.voicedMs)})`;
      ex.append(btn);
    }
  }
  const nt = B.tick.filter(Boolean).length;
  const nb = B.bad.filter(Boolean).length;
  $("bCount").textContent = `${nt} of ${b.codes.length} ticked` + (nb ? `, ${nb} bad` : "");
}

function batchSlide(i, dir) {
  const before = B.map.slice();
  B.map = slidePieces(B.map, i, dir, B.pool.length);
  // rows whose piece changed get the default tick again
  B.map.forEach((p, r) => {
    if (p === before[r]) return;
    B.bad[r] = false;
    B.tick[r] = p !== null && B.pool[p].confidence >= EXACT_N_DOUBT && !B.goodAlready[r] && usable(r);
  });
  renderBatchGrid();
}

function playTake(take) {
  if (!take || !take.samples.length) return false;
  if (B.url) URL.revokeObjectURL(B.url);
  B.url = URL.createObjectURL(new Blob([encodeWav(take.samples, take.sampleRate)], { type: "audio/wav" }));
  playUrl(B.url);
  return true;
}

function playPoolPiece(pi, row) {
  const p = B.pool[pi];
  if (!p || !playTake(p.take)) return false;
  setPlayingRow(row);
  return true;
}

function setPlayingRow(row) {
  B.playing = row;
  document.querySelectorAll("#bBody tr").forEach((tr) => tr.classList.toggle("playing", Number(tr.dataset.i) === row));
  $("bPlayAll").innerHTML = row >= 0 && B.playAllOn ? "Stop playing &middot; አቁም" : "Play all &middot; ሁሉንም አጫውት";
}

function batchPlayRow(i) {
  B.playAllOn = false;
  if (!usable(i)) return toast("No usable piece on this row", true);
  playPoolPiece(B.map[i], i);
  $("player").onended = () => setPlayingRow(-1);
}

/** Play every row in order with a short gap, highlighting the row being played. */
function batchPlayAll(start) {
  B.playAllOn = true;
  let i = start;
  while (i < B.map.length && !usable(i)) i++;
  if (i >= B.map.length) return stopBatchPlay();
  playPoolPiece(B.map[i], i);
  setPlayingRow(i);
  $("player").onended = () => {
    if (!B.playAllOn) return;
    clearTimeout(B.timer);
    B.timer = setTimeout(() => B.playAllOn && batchPlayAll(i + 1), 350);
  };
}

function stopBatchPlay() {
  B.playAllOn = false;
  clearTimeout(B.timer);
  if (B.playing >= 0) $("player").pause();
  setPlayingRow(-1);
}

async function saveBatch() {
  const b = B.current;
  if (!b || B.saving) return;
  if (!S.speaker || !S.consent) return toast("Pick a speaker with consent first", true);
  stopBatchPlay();
  const rows = b.codes.map((code, i) => ({ code, piece: B.map[i], ticked: !!B.tick[i], bad: !!B.bad[i], good: !!B.goodAlready[i], empty: !usable(i) }));
  const plan = planBatchSave(rows);
  const nQueue = Object.keys(plan.queue).length;
  if (!plan.save.length && !nQueue) return toast("Nothing to save", true);
  const voice = $("bVoice").value.trim().slice(0, 60);
  B.saving = true;
  $("bSave").disabled = true;
  let ok = 0;
  let check = 0;
  let failed = 0;
  try {
    for (const s of plan.save) {
      const take = B.pool[s.piece].take;
      const needsCheck = take.warnings.some((w) => ["clipped", "too_quiet", "too_short", "too_long"].includes(w));
      const meta = { mode: "ai-batch", voice, batch: b.id, flag: needsCheck ? "check" : undefined, warnings: take.warnings };
      try {
        const entry = await api("PUT", `/api/speakers/${enc(S.speaker)}/recordings/${enc(s.code)}`, encodeWav(take.samples, take.sampleRate), {
          "Content-Type": "audio/wav",
          "X-Take-Meta": asciiJson(meta),
        });
        const { code, ...rest } = entry;
        S.status[code] = rest;
        if (needsCheck) (S.pending[code] = { reason: "check" }), check++;
        else delete S.pending[code], ok++;
      } catch (err) {
        failed++;
        plan.queue[s.code] = "missed";
        toast(`Could not save ${s.code}: ${err.message}`, true, 5000);
      }
      $("bCount").textContent = `Saving... ${ok + check + failed} of ${plan.save.length}`;
    }
    if (Object.keys(plan.queue).length) {
      const r = await api("POST", `/api/speakers/${enc(S.speaker)}/timed`, { set: plan.queue });
      S.pending = r.pending;
    }
    const retake = Object.keys(plan.queue).length;
    const upd = await api("POST", `/api/speakers/${enc(S.speaker)}/batches/${enc(b.id)}`, { state: "saved", voice, result: { saved: ok, check, retake } });
    Object.assign(b, upd);
    const done = $("bDone");
    done.textContent =
      `${b.id} saved: ${ok} good` +
      (check ? `, ${check} saved but need a check` : "") +
      (retake ? `, ${retake} went to the retake queue (they come back in a retake batch or in Timed mode)` : "") +
      ".\nPress Next batch for the next prompt.";
    done.classList.remove("hidden");
    $("bNext").classList.remove("hidden");
    B.tick = B.tick.map(() => false);
    B.goodAlready = b.codes.map((c) => isGood(c, S.status, S.pending));
    toast(`Saved ${ok + check} words` + (retake ? `, ${retake} to retake` : ""));
    $("bNext").scrollIntoView({ behavior: "smooth", block: "center" });
  } catch (err) {
    toast("Save failed: " + err.message, true, 5000);
    $("bSave").disabled = false;
  } finally {
    B.saving = false;
    renderBatchGrid();
    renderBatchCurrent();
    renderBatchPlan();
    renderList();
    renderProgress();
    renderTimedPlan();
  }
}

function renderBatchHistory() {
  const body = $("bHist");
  if (!body) return;
  const frag = document.createDocumentFragment();
  for (const b of B.batches.slice().reverse()) {
    const pr = batchProgress(b, S.status, S.pending);
    const tr = document.createElement("tr");
    tr.dataset.id = b.id;
    if (B.current?.id === b.id) tr.className = "cur";
    tr.innerHTML = `<td class="code"></td><td class="muted"></td><td></td><td></td><td><span class="badge"></span></td><td class="muted"></td><td><button data-a="open" type="button">Open</button> <button data-a="discard" type="button" class="danger">Discard</button></td>`;
    tr.children[0].textContent = b.id;
    tr.children[1].textContent = new Date(b.createdAt).toLocaleString([], { dateStyle: "short", timeStyle: "short" });
    tr.children[2].textContent = `${b.kind === "name" ? "Names" : "Amounts"} (${b.codes.length})`;
    tr.children[3].textContent = `${pr.good} / ${pr.total}` + (pr.queued ? ` (${pr.queued} to retake)` : "");
    const badge = tr.querySelector(".badge");
    badge.className = "badge " + pr.state;
    badge.textContent = { done: "done", partly: "partly done", open: "open", discarded: "discarded" }[pr.state];
    tr.children[5].textContent = b.voice || "";
    tr.querySelector('[data-a="discard"]').disabled = b.state !== "open";
    frag.append(tr);
  }
  body.replaceChildren(frag);
  $("bHistEmpty").classList.toggle("hidden", B.batches.length > 0);
}

// ---------------- boot ----------------
(async () => {
  wire();
  drawWave(null);
  try {
    await loadItems();
    await loadSpeakers();
    const info = await api("GET", "/api/info");
    if (!info.ffmpeg) $("exInfo").textContent = "ffmpeg not found - export will write WAV only.";
    if (info.appTap?.mac) {
      $("bSrcAppRow").classList.remove("hidden");
      if (batchUi.source === "app") $("bSrcApp").checked = true;
      B.showSource?.();
    } else if ($("bSrcApp").checked) {
      $("bSrcPc").checked = true;
      B.showSource?.();
    }
  } catch (err) {
    toast("Cannot reach the recorder server: " + err.message, true, 8000);
  }
})();
