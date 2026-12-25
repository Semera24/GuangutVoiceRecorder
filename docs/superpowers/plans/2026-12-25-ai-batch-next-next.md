# AI Batch Next-Next Recording Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans or superpowers:subagent-driven-development to implement this plan task-by-task.

**Goal:** Extend the existing AI Batch workflow with a three-item test batch, a three-second pause, and a repeated `Next. Next.` marker mode that splits Claude recordings into individual clips.

**Architecture:** Keep prompt generation in `public/batch.mjs`, UI persistence and controls in `public/index.html`/`public/app.js`, and marker recognition in `public/dsp.mjs`. The current `test.mjs` suite remains the regression boundary; no new runtime dependency is needed.

**Tech Stack:** Browser JavaScript modules, Node.js test runner, Web Audio DSP, existing local Node server and ffmpeg export.

**Spec:** `docs/superpowers/specs/ai-batch-next-next.md`

## Global Constraints

- Preserve existing marker modes and saved batch compatibility.
- Preserve separate per-code clip saving and MP3 export behavior.
- Keep all processing local to the browser/server workspace.
- Do not overwrite existing approved clips without the current explicit save flow.

## Review Focus

- Existing `next`, `number`, and `pause` modes must produce their current prompts and splitter behavior; regression tests cover each.
- `Next. Next.` runs must be treated as one marker run and removed completely; tests cover repeated markers.
- The last item must still have a marker run without creating an extra saved item; tests cover the final marker.
- Batch sizes 3, 10, and 21 must remain valid while values outside the supported range are clamped; tests cover the new test size and existing bounds.
- The 3-second pause must persist in the UI and batch record without breaking old 1/1.5/2-second batches; tests cover prompt text and server validation.

### Task 1: Prompt and batch configuration

**Files:**
- Modify: `public/batch.mjs`
- Modify: `public/app.js`
- Modify: `public/index.html`
- Test: `test.mjs`

**Interfaces:**
- `buildPrompt(items, options)` accepts `marker: "next2"` and writes `Next. Next.` after each item.
- `BATCH` exposes a test size of 3 without changing the normal 10–21 range.
- `batchUi.pause` accepts 3 and the UI offers it.

- [ ] Write failing tests for the `next2` prompt, 3-second wording, and test-batch size behavior.
- [ ] Run the focused tests and confirm they fail for the missing behavior.
- [ ] Implement the new marker/pause/test-batch controls while retaining existing options.
- [ ] Run the focused tests and confirm they pass.

### Task 2: Repeated-marker splitting

**Files:**
- Modify: `public/dsp.mjs`
- Modify: `public/batch.mjs`
- Modify: `public/app.js`
- Test: `test.mjs`

**Interfaces:**
- `splitWithMarkers(audio, sampleRate, n, { mode: "next2" })` returns the same split result shape as existing marker modes.
- Marker reporting and review text identify the new marker mode without changing saved clip structure.

- [ ] Write failing splitter tests using synthetic audio with two marker sounds before/after each item and assert exactly `n` item pieces plus removed markers.
- [ ] Run the focused tests and confirm they fail because `next2` is unsupported.
- [ ] Implement repeated `Next` marker handling by reusing the existing `next` marker recognition and treating consecutive marker runs as one separator.
- [ ] Update batch review labels and expected-piece messaging for the new mode.
- [ ] Run the focused tests and confirm they pass.

### Task 3: Export and user guidance

**Files:**
- Modify: `public/index.html`
- Modify: `README.md`
- Test: `test.mjs` if any text/config helper is extracted

**Interfaces:**
- The AI Batch form explains that `Next. Next.` is a spoken separator and that the separate MP3 output is produced through Export after review.
- The guide documents the three-item test batch and the Claude Mac/PC sound fallback.

- [ ] Add the new controls and concise instructions to the AI Batch UI.
- [ ] Update the README workflow with the exact recommended steps.
- [ ] Run the full test suite and inspect the final diff.

### Verification

- [ ] Run `node --test test.mjs`.
- [ ] Run `node --check public/batch.mjs`, `node --check public/dsp.mjs`, and `node --check public/app.js`.
- [ ] Start the local server and verify the page loads and the AI Batch controls show the new options.
