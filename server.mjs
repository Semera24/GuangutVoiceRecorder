#!/usr/bin/env node
// Weraje Ale name recorder - local server. Binds 127.0.0.1 only.
// Usage: node server.mjs   (PORT env var overrides 8890)
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store, loadItems, paths, safeJoin, exportSpeaker, findFfmpeg, httpError, ROOT } from "./lib.mjs";
import { importData } from "./import.mjs";
import { appTapInfo, streamAppTap } from "./apptap-server.mjs";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};
const MAX_UPLOAD = 8 * 1024 * 1024;

export async function createServer({ root = ROOT, appTapCmd = null } = {}) {
  const p = paths(root);
  let items = await loadItems(root);
  if (!items) {
    console.log("No data/items.json yet - importing from Downloads ...");
    await importData({ root });
    items = await loadItems(root);
  }
  const store = new Store(root, items);
  const exporting = new Set();

  const send = (res, status, body, type = "application/json; charset=utf-8") => {
    const data = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    res.end(data);
  };
  const readBody = (req, limit = MAX_UPLOAD) =>
    new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on("data", (c) => {
        size += c.length;
        if (size > limit) {
          reject(httpError(413, "upload too large"));
          req.destroy();
        } else chunks.push(c);
      });
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });
  const readJsonBody = async (req) => {
    const b = await readBody(req, 64 * 1024);
    try {
      return b.length ? JSON.parse(b.toString("utf8")) : {};
    } catch {
      throw httpError(400, "bad JSON");
    }
  };
  const sendFile = async (res, file, type) => {
    let data;
    try {
      data = await fsp.readFile(file);
    } catch {
      throw httpError(404, "not found");
    }
    send(res, 200, data, type || MIME[path.extname(file).toLowerCase()] || "application/octet-stream");
  };

  const handler = async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    // Only accept requests addressed to this machine (blocks DNS-rebinding style access).
    const host = (req.headers.host || "").replace(/:\d+$/, "");
    if (!["127.0.0.1", "localhost", "[::1]"].includes(host)) throw httpError(403, "forbidden host");
    if (req.method !== "GET" && req.method !== "HEAD") {
      const origin = req.headers.origin;
      if (origin && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) throw httpError(403, "forbidden origin");
    }
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);

    if (parts[0] === "api") {
      const [, a, speaker, b, code] = parts;
      if (a === "items" && req.method === "GET") return send(res, 200, { names: items.names, amounts: items.amounts });
      if (a === "info" && req.method === "GET") return send(res, 200, { ffmpeg: !!findFfmpeg(), importedAt: items.importedAt, appTap: appTapInfo(root) });
      if (a === "apptap" && speaker === "stream" && req.method === "POST") return streamAppTap(req, res, await readJsonBody(req), { root, cmd: appTapCmd });
      if (a === "speakers" && !speaker) {
        if (req.method === "GET") return send(res, 200, await store.listSpeakers());
        if (req.method === "POST") {
          const body = await readJsonBody(req);
          return send(res, 200, await store.createSpeaker(String(body.name || "").trim()));
        }
      }
      if (a === "speakers" && speaker) {
        if (b === "consent" && req.method === "GET") return send(res, 200, { consent: await store.getConsent(speaker) });
        if (b === "consent" && req.method === "POST") return send(res, 200, await store.setConsent(speaker, await readJsonBody(req)));
        if (b === "status" && !code && req.method === "GET") return send(res, 200, await store.getStatus(speaker));
        if (b === "status" && code && req.method === "POST") return send(res, 200, await store.setItemStatus(speaker, code, await readJsonBody(req)));
        if (b === "timed" && !code && req.method === "GET") return send(res, 200, await store.getTimed(speaker));
        if (b === "timed" && !code && req.method === "POST") return send(res, 200, await store.updateTimed(speaker, await readJsonBody(req)));
        if (b === "batches" && !code && req.method === "GET") return send(res, 200, await store.listBatches(speaker));
        if (b === "batches" && !code && req.method === "POST") return send(res, 200, await store.createBatch(speaker, await readJsonBody(req)));
        if (b === "batches" && code && req.method === "POST") return send(res, 200, await store.updateBatch(speaker, code, await readJsonBody(req)));
        if (b === "recordings" && code && req.method === "GET") return sendFile(res, store.recordingPath(speaker, code), "audio/wav");
        if (b === "recordings" && code && req.method === "PUT") {
          store.checkCode(code);
          const wav = await readBody(req);
          let meta = {};
          try {
            meta = JSON.parse(req.headers["x-take-meta"] || "{}");
          } catch {
            throw httpError(400, "bad X-Take-Meta header");
          }
          const entry = await store.saveRecording(speaker, code, wav, meta);
          return send(res, 200, { code, ...entry });
        }
        if (b === "export" && req.method === "POST") {
          const body = await readJsonBody(req);
          if (exporting.has(speaker)) throw httpError(409, "export already running for this speaker");
          exporting.add(speaker);
          try {
            const result = await exportSpeaker({
              root,
              items,
              speaker,
              preset: body.preset || undefined,
              semitones: body.semitones === "" || body.semitones == null ? undefined : Number(body.semitones),
              speed: body.speed == null ? 1 : Number(body.speed),
              keepDuration: body.keepDuration !== false,
            });
            return send(res, 200, result);
          } finally {
            exporting.delete(speaker);
          }
        }
      }
      throw httpError(404, "unknown API route");
    }

    if (parts[0] === "clips" && parts.length === 2 && req.method === "GET") {
      const code = parts[1].replace(/\.mp3$/, "");
      store.checkCode(code);
      return sendFile(res, safeJoin(p.clips, `${code}.mp3`), "audio/mpeg");
    }

    if (req.method === "GET" || req.method === "HEAD") {
      const rel = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
      if (rel.includes("..") || rel.includes("\\")) throw httpError(400, "bad path");
      return sendFile(res, safeJoin(p.public, decodeURIComponent(rel)));
    }
    throw httpError(405, "method not allowed");
  };

  return http.createServer((req, res) => {
    handler(req, res).catch((err) => {
      const status = err.status || 500;
      if (status === 500) console.error(err);
      if (!res.headersSent) send(res, status, { error: err.message });
      else res.end();
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 8890;
  const server = await createServer();
  server.on("error", (e) => {
    if (e.code === "EADDRINUSE") console.error(`Port ${port} is already in use - is the recorder already running? Open http://localhost:${port}`);
    else console.error(e);
    process.exit(1);
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`Name recorder running: http://localhost:${port}  (PID ${process.pid}, Ctrl+C to stop)`);
  });
  if (!fs.existsSync(paths().items)) console.warn("warning: items.json missing");
}
