#!/usr/bin/env node
/**
 * Copy the whole database to a new MongoDB cluster
 * ------------------------------------------------
 * Used to move Iris Monde onto the product owner's own Atlas account. Copies
 * every collection, document for document with the same ids, plus each
 * collection's indexes, then checks every count matches.
 *
 * Reads the SOURCE from MONGODB_URL in .env and the TARGET from a separate
 * file, so neither connection string is typed on the command line or printed.
 * The target file holds one line: TARGET_MONGODB_URL=mongodb+srv://...
 *
 * Refuses to write into a target that already has data unless --replace is
 * given (then each copied collection is emptied first). Without --confirm it
 * only reports what it would copy.
 *
 * Usage:
 *   node scripts/copyDatabase.js --target-file .env.target              (preview)
 *   node scripts/copyDatabase.js --target-file .env.target --confirm    (copy)
 *   node scripts/copyDatabase.js --target-file .env.target --verify     (compare counts only)
 */

"use strict";

const path = require("path");
const fs = require("fs");
const { MongoClient } = require("mongodb");

const BATCH = 500;

const readTargetUrl = (file) => {
  const text = fs.readFileSync(path.resolve(file), "utf8");
  const line = text.split(/\r?\n/).find((l) => l.trim().startsWith("TARGET_MONGODB_URL="));
  if (!line) throw new Error(`${file} has no TARGET_MONGODB_URL= line`);
  return line.slice(line.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "");
};

// The host part only, for messages, never the credentials.
const hostOf = (url) => (url.match(/\/\/(?:[^@/]*@)?([^/?]+)/) || [, "?"])[1];

const listCollections = async (db) =>
  (await db.listCollections({}, { nameOnly: true }).toArray())
    .map((c) => c.name)
    .filter((n) => !n.startsWith("system."))
    .sort();

async function counts(db, names) {
  const out = {};
  for (const n of names) out[n] = await db.collection(n).estimatedDocumentCount();
  return out;
}

async function copyCollection(src, dst, name, replace) {
  const target = dst.collection(name);
  if (replace) await target.deleteMany({});

  // Indexes first (except the built-in _id one), so unique rules hold during the copy.
  const indexes = (await src.collection(name).indexes()).filter((i) => i.name !== "_id_");
  for (const idx of indexes) {
    const { key, v, ns, ...options } = idx;
    await target.createIndex(key, options);
  }

  let copied = 0;
  let batch = [];
  for await (const doc of src.collection(name).find({})) {
    batch.push(doc);
    if (batch.length >= BATCH) {
      await target.insertMany(batch, { ordered: false });
      copied += batch.length;
      batch = [];
    }
  }
  if (batch.length) {
    await target.insertMany(batch, { ordered: false });
    copied += batch.length;
  }
  return copied;
}

async function main() {
  require("dotenv").config({ path: path.resolve(__dirname, "../.env") });
  const args = process.argv.slice(2);
  const val = (flag) => { const i = args.indexOf(flag); return i === -1 ? "" : args[i + 1]; };
  const confirm = args.includes("--confirm");
  const verifyOnly = args.includes("--verify");
  const replace = args.includes("--replace");

  const sourceUrl = process.env.MONGODB_URL;
  if (!sourceUrl) throw new Error("MONGODB_URL not set in .env");
  const targetFile = val("--target-file");
  if (!targetFile) throw new Error("--target-file is required");
  const targetUrl = readTargetUrl(targetFile);
  if (hostOf(sourceUrl) === hostOf(targetUrl)) throw new Error("source and target are the same cluster");

  const source = await MongoClient.connect(sourceUrl);
  const target = await MongoClient.connect(targetUrl);
  try {
    const src = source.db();
    const dst = target.db();
    console.log(`\nSource: ${hostOf(sourceUrl)} / ${src.databaseName}`);
    console.log(`Target: ${hostOf(targetUrl)} / ${dst.databaseName}`);

    const names = await listCollections(src);
    const before = await counts(src, names);
    const targetNames = await listCollections(dst);
    const targetCounts = await counts(dst, targetNames);

    if (verifyOnly) {
      let ok = true;
      for (const n of names) {
        const t = targetCounts[n] ?? 0;
        const same = t === before[n];
        ok = ok && same;
        console.log(`  ${same ? "OK  " : "DIFF"} ${n}: source ${before[n]}, target ${t}`);
      }
      console.log(ok ? "\nEvery collection matches." : "\nSome collections differ.");
      process.exitCode = ok ? 0 : 2;
      return;
    }

    const occupied = targetNames.filter((n) => (targetCounts[n] || 0) > 0);
    console.log(`\n${names.length} collection(s), ${Object.values(before).reduce((a, b) => a + b, 0)} document(s):`);
    names.forEach((n) => console.log(`  - ${n}: ${before[n]}`));

    if (occupied.length && !replace) {
      throw new Error(`the target already has data in: ${occupied.join(", ")}. Re-run with --replace to overwrite those collections.`);
    }
    if (!confirm) {
      console.log("\nPREVIEW — nothing has been copied. Re-run with --confirm to copy.");
      return;
    }

    for (const n of names) {
      const copied = await copyCollection(src, dst, n, replace);
      console.log(`  copied ${n}: ${copied}`);
    }

    const after = await counts(dst, names);
    const bad = names.filter((n) => after[n] !== before[n]);
    if (bad.length) {
      console.log(`\nCOUNT MISMATCH in: ${bad.join(", ")}. Do not switch over yet.`);
      process.exitCode = 2;
    } else {
      console.log("\nDone. Every collection's count matches the source.");
    }
  } finally {
    await source.close();
    await target.close();
  }
}

main().catch((err) => {
  console.error("[ERROR]", err.message);
  process.exit(1);
});
