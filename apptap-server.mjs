// Server side of "Claude app (Mac)": builds the Swift helper once, runs it, and streams its sound to the page.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { encodeFrame, FRAME_AUDIO, FRAME_STATUS, APP_TARGETS } from "./public/apptap.mjs";

const isMac = () => process.platform === "darwin";

/** macOS 14.2 = Darwin 23.2. Process taps don't exist before that. */
export function macVersionOk(release = os.release()) {
  const [maj, min] = release.split(".").map(Number);
  return maj > 23 || (maj === 23 && min >= 2);
}

export function appTapInfo(root) {
  const out = path.join(root, "mac", "build", "apptap");
  return { mac: isMac(), versionOk: isMac() && macVersionOk(), built: fs.existsSync(out) };
}

let building = null;

/** Compile mac/apptap.swift into mac/build/apptap if it is missing or older than the source. */
export function ensureHelper(root, onStatus = () => {}) {
  const src = path.join(root, "mac", "apptap.swift");
  const plist = path.join(root, "mac", "Info.plist");
  const out = path.join(root, "mac", "build", "apptap");
  if (fs.existsSync(out) && fs.statSync(out).mtimeMs >= Math.max(fs.statSync(src).mtimeMs, fs.statSync(plist).mtimeMs)) return Promise.resolve([out]);
  if (building) return building;
  const find = spawnSync("xcrun", ["--find", "swiftc"], { encoding: "utf8" });
  if (find.status !== 0) {
    return Promise.reject(new Error("The Mac helper needs Apple's command line tools. Open Terminal, run:  xcode-select --install  then press Start again."));
  }
  onStatus({ event: "building" });
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const arch = process.arch === "arm64" ? "arm64" : "x86_64";
  const args = ["swiftc", "-O", "-swift-version", "5", "-target", `${arch}-apple-macos14.2`, "-o", out, src, "-Xlinker", "-sectcreate", "-Xlinker", "__TEXT", "-Xlinker", "__info_plist", "-Xlinker", plist];
  building = new Promise((resolve, reject) => {
    const p = spawn("xcrun", args, { stdio: ["ignore", "pipe", "pipe"] });
    let log = "";
    p.stdout.on("data", (d) => (log += d));
    p.stderr.on("data", (d) => (log += d));
    p.on("error", (e) => reject(new Error("Could not run the Swift compiler: " + e.message)));
    p.on("close", (code) => {
      if (code === 0 && fs.existsSync(out)) return resolve([out]);
      try {
        fs.rmSync(out, { force: true });
      } catch {}
      reject(new Error(`Building the Mac helper failed (code ${code}). Send this to your developer:\n${log.slice(-1500)}`));
    });
  }).finally(() => (building = null));
  return building;
}

let current = null; // one recording at a time

/**
 * POST /api/apptap/stream {target}. The response is a stream of frames (see public/apptap.mjs).
 * cmd: [program, ...args] to run instead of the built helper (tests use a fake helper).
 */
export async function streamAppTap(req, res, body, { root, cmd } = {}) {
  const target = APP_TARGETS.includes(body.target) ? body.target : "claude";
  res.writeHead(200, { "Content-Type": "application/octet-stream", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  let closed = false;
  const sendStatus = (obj) => !closed && res.write(encodeFrame(FRAME_STATUS, obj));
  const finish = () => {
    if (closed) return;
    sendStatus({ event: "ended" });
    closed = true;
    res.end();
  };
  res.on("close", () => {
    closed = true;
    if (child) child.kill("SIGTERM");
  });
  let child = null;

  let program = cmd;
  if (!program) {
    if (!isMac()) {
      sendStatus({ event: "error", message: "Recording an app directly works only on a Mac. On Windows, use PC sound." });
      return finish();
    }
    if (!macVersionOk()) {
      sendStatus({ event: "error", message: "Recording an app directly needs macOS 14.2 (Sonoma) or newer. Update macOS, or use PC sound with a Chrome tab." });
      return finish();
    }
    try {
      program = await ensureHelper(root, sendStatus);
    } catch (err) {
      sendStatus({ event: "error", message: err.message });
      return finish();
    }
  }
  if (closed) return;
  if (current) current.kill("SIGTERM");

  const args = [...program.slice(1), "record", ...(target === "all" ? ["--all"] : ["--match", target])];
  child = spawn(program[0], args, { stdio: ["ignore", "pipe", "pipe"] });
  current = child;
  let sentError = false;
  let rest = Buffer.alloc(0);
  child.stdout.on("data", (d) => {
    const all = rest.length ? Buffer.concat([rest, d]) : d;
    const whole = all.length - (all.length % 4);
    rest = all.subarray(whole);
    if (whole > 0 && !closed) res.write(encodeFrame(FRAME_AUDIO, all.subarray(0, whole)));
  });
  let line = "";
  child.stderr.on("data", (d) => {
    line += d.toString("utf8");
    let i;
    while ((i = line.indexOf("\n")) >= 0) {
      const one = line.slice(0, i).trim();
      line = line.slice(i + 1);
      if (!one) continue;
      try {
        const obj = JSON.parse(one);
        if (obj.event === "error") sentError = true;
        sendStatus(obj);
      } catch {
        console.warn("apptap:", one);
      }
    }
  });
  child.on("error", (e) => {
    sentError = true;
    sendStatus({ event: "error", message: "Could not start the Mac helper: " + e.message });
  });
  child.on("close", (code, signal) => {
    if (current === child) current = null;
    if (!sentError && code && !signal) sendStatus({ event: "error", message: `The Mac helper stopped (code ${code}).` });
    finish();
  });
}
