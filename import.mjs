#!/usr/bin/env node
// Copy names.csv, amounts.csv and the Meron clips into ./data so the app no longer needs Downloads.
// Usage: node import.mjs [--from <folder with names.csv, amounts.csv, clips/>]
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildItems, paths, ROOT } from "./lib.mjs";

const DEFAULT_FROM = path.join(os.homedir(), "Downloads", "WerajeAle-voice-data-2026-12-25");

export async function importData({ from = DEFAULT_FROM, root = ROOT, log = console.log } = {}) {
  const p = paths(root);
  const namesFile = path.join(from, "names.csv");
  const amountsFile = path.join(from, "amounts.csv");
  for (const f of [namesFile, amountsFile]) if (!fs.existsSync(f)) throw new Error(`missing ${f}`);
  const namesCsv = await fsp.readFile(namesFile, "utf8");
  const amountsCsv = await fsp.readFile(amountsFile, "utf8");
  const prioFile = path.join(p.data, "priority.txt");
  const priority = fs.existsSync(prioFile)
    ? (await fsp.readFile(prioFile, "utf8")).split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))
    : [];
  const items = buildItems(namesCsv, amountsCsv, priority);
  await fsp.mkdir(path.join(p.data, "source"), { recursive: true });
  await fsp.copyFile(namesFile, path.join(p.data, "source", "names.csv"));
  await fsp.copyFile(amountsFile, path.join(p.data, "source", "amounts.csv"));
  await fsp.mkdir(p.clips, { recursive: true });
  let copied = 0;
  let missing = 0;
  for (const it of [...items.names, ...items.amounts]) {
    const src = path.join(from, "clips", `${it.code}.mp3`);
    if (fs.existsSync(src)) {
      await fsp.copyFile(src, path.join(p.clips, `${it.code}.mp3`));
      copied++;
    } else missing++;
  }
  const out = { importedAt: new Date().toISOString(), source: from, priorityCodes: priority.length, ...items };
  await fsp.writeFile(p.items, JSON.stringify(out) + "\n");
  log(`Imported ${items.names.length} names and ${items.amounts.length} amounts; copied ${copied} Meron clips (${missing} missing).`);
  return { names: items.names.length, amounts: items.amounts.length, copied, missing };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf("--from");
  const from = i > 0 ? process.argv[i + 1] : DEFAULT_FROM;
  importData({ from }).catch((e) => {
    console.error("Import failed:", e.message);
    process.exit(1);
  });
}
