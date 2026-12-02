#!/usr/bin/env node
/**
 * Check signed copies — read-only
 * -------------------------------
 * For every signed contract: whether its signature can be read from storage,
 * whether a signed copy has been built, and whether that copy's signature page
 * actually carries the signature image. Changes nothing.
 *
 * Prints titles, dates and yes/no answers only — no names, emails or links.
 *
 * Usage:
 *   node scripts/checkSignedCopies.js
 */

"use strict";

require("dotenv").config({ path: require("path").resolve(__dirname, "../.env") });

const mongoose = require("mongoose");
const { PDFDocument, PDFName } = require("pdf-lib");
const cloudinary = require("cloudinary").v2;

if (process.env.CLOUDINARY_URL) {
  cloudinary.config({ url: process.env.CLOUDINARY_URL });
} else if (process.env.CLOUDINARY_CLOUD_NAME) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
  });
}

const { Contract } = require("../src/modules/contract/model");
const { readStoredFile } = require("../src/modules/contract/signedCopy");

const lastPageHasImage = (pdf) => {
  const pages = pdf.getPages();
  const xobjects = pages[pages.length - 1].node.Resources()?.lookup(PDFName.of("XObject"));
  return !!xobjects && xobjects.keys().length > 0;
};

async function main() {
  if (!process.env.MONGODB_URL) throw new Error("MONGODB_URL not set in .env");
  await mongoose.connect(process.env.MONGODB_URL);

  const contracts = await Contract.find({ status: "signed" })
    .select("title signedAt signature document.fileType document.fileName signedCopy")
    .sort({ signedAt: -1 })
    .lean();
  console.log(`\n${contracts.length} signed contract(s)\n`);

  for (const c of contracts) {
    const kind = !c.document?.fileName ? "typed text" : /pdf/i.test(c.document.fileType || c.document.fileName) ? "PDF" : "Word";
    let signature = "no signature stored";
    if (c.signature) {
      try {
        const bytes = await readStoredFile(c.signature);
        signature = `readable (${bytes.length} bytes, ${c.signature.startsWith("data:") ? "inline" : "in storage"})`;
      } catch (err) {
        signature = `NOT READABLE: ${err.message}`;
      }
    }

    let copy = "not built yet";
    if (c.signedCopy?.url) {
      try {
        const pdf = await PDFDocument.load(await readStoredFile(c.signedCopy.url, c.signedCopy.publicId));
        copy = `built ${c.signedCopy.builtAt?.toISOString?.() || "?"}, ${pdf.getPageCount()} page(s), ` +
          `signature image on last page: ${lastPageHasImage(pdf) ? "YES" : "NO"}`;
      } catch (err) {
        copy = `built but NOT READABLE: ${err.message}`;
      }
    }

    console.log(`- "${c.title}" (${kind}), signed ${c.signedAt?.toISOString?.().slice(0, 10)}`);
    console.log(`    signature:   ${signature}`);
    console.log(`    signed copy: ${copy}`);
  }

  await mongoose.disconnect();
}

main().catch((err) => {
  console.error("[FATAL]", err.message);
  process.exit(1);
});
