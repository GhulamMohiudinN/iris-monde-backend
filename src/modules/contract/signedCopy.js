/**
 * The signed copy of a contract — the paperwork with the signature on it.
 *
 * Reported from live: a contract signed in Iris showed its signature only on
 * the Iris page. The document itself, the thing people file and forward, was
 * still the unsigned original, so the paperwork never showed it was signed.
 *
 * This builds one PDF that does:
 *   - an attached PDF keeps every original page, each stamped along the
 *     bottom edge with who signed and when, followed by a signature page;
 *   - typed contract terms are set out as pages, followed by the signature page;
 *   - an attached Word (.docx) file comes back whole, as Word, with the
 *     signature page added after its last page (see signedDocx.js);
 *   - an old .doc file (or an unreadable file) cannot be signed in place, so its signature page names
 *     it by file name and fingerprint, to be kept with it.
 *
 * The signature page carries the drawn signature, the typed name, the time
 * signed, the signer's IP address and the original file's SHA-256 fingerprint.
 */

const { PDFDocument, StandardFonts, rgb } = require("pdf-lib");
const { describeAsset, signedDownloadUrl } = require("../../utils/cloudinaryAsset");
const { signDocx, isDocx } = require("./signedDocx");

const A4 = [595.28, 841.89];
const MARGIN = 56;
const INK = rgb(0.09, 0.11, 0.16);
const MUTED = rgb(0.42, 0.45, 0.5);
const RULE = rgb(0.85, 0.87, 0.9);

/** Reads a stored file: a dev-fallback data URI, or a Cloudinary file via a short-lived link. */
const readStoredFile = async (url, publicId = "") => {
  if (!url) return null;
  if (url.startsWith("data:")) {
    return Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
  }
  const asset = describeAsset(url, publicId);
  // A signed link works however the storage account restricts delivery; the
  // plain URL is the fallback for anything not addressable that way.
  const href = (asset && signedDownloadUrl(asset, { attachment: false })) || url;
  const res = await fetch(href);
  if (!res.ok) throw new Error(`could not read the stored file (${res.status})`);
  return Buffer.from(await res.arrayBuffer());
};

const isPdf = (doc) =>
  /pdf/i.test(doc?.fileType || "") || /\.pdf$/i.test(doc?.fileName || "");

/** Standard PDF fonts cover Western European text only; anything else becomes "?". */
const printable = (font, text) => {
  const supported = new Set(font.getCharacterSet());
  return Array.from(String(text ?? ""))
    .map((ch) => {
      if (ch === "\t") return "    ";
      return supported.has(ch.codePointAt(0)) ? ch : "?";
    })
    .join("");
};

/** Splits text into lines that fit a width, keeping the author's line breaks. */
const wrap = (font, size, text, width) => {
  const lines = [];
  for (const paragraph of String(text).replace(/\r/g, "").split("\n")) {
    let line = "";
    for (const word of paragraph.split(" ")) {
      const next = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(next, size) <= width) {
        line = next;
        continue;
      }
      if (line) lines.push(line);
      // A single word wider than the line (a long URL) is broken by character.
      let rest = word;
      while (font.widthOfTextAtSize(rest, size) > width) {
        let cut = rest.length - 1;
        while (cut > 1 && font.widthOfTextAtSize(rest.slice(0, cut), size) > width) cut -= 1;
        lines.push(rest.slice(0, cut));
        rest = rest.slice(cut);
      }
      line = rest;
    }
    lines.push(line);
  }
  return lines;
};

/** Writes text onto as many new pages as it needs. */
const addTextPages = (pdf, fonts, title, body) => {
  const width = A4[0] - MARGIN * 2;
  let page = pdf.addPage(A4);
  let y = A4[1] - MARGIN;

  for (const line of wrap(fonts.bold, 16, printable(fonts.bold, title), width)) {
    page.drawText(line, { x: MARGIN, y: y - 16, size: 16, font: fonts.bold, color: INK });
    y -= 22;
  }
  y -= 10;

  for (const line of wrap(fonts.regular, 10.5, printable(fonts.regular, body), width)) {
    if (y < MARGIN + 30) {
      page = pdf.addPage(A4);
      y = A4[1] - MARGIN;
    }
    page.drawText(line, { x: MARGIN, y: y - 10.5, size: 10.5, font: fonts.regular, color: INK });
    y -= 15;
  }
};

const formatWhen = (date) => {
  const d = new Date(date);
  const sydney = d.toLocaleString("en-AU", {
    timeZone: "Australia/Sydney", day: "numeric", month: "long", year: "numeric",
    hour: "numeric", minute: "2-digit", timeZoneName: "short",
  });
  return `${sydney}  (${d.toISOString().replace("T", " ").slice(0, 19)} UTC)`;
};

/** A line of small print along the bottom of a page that came from the original. */
const stampPage = (page, fonts, text) => {
  const { width } = page.getSize();
  const line = printable(fonts.regular, text);
  // Shrunk to fit narrow pages rather than running off the edge.
  const size = Math.min(7, (7 * (width - 24)) / fonts.regular.widthOfTextAtSize(line, 7));
  const textWidth = fonts.regular.widthOfTextAtSize(line, size);
  page.drawText(line, {
    x: Math.max(12, (width - textWidth) / 2), y: 10, size, font: fonts.regular, color: MUTED,
  });
};

const addSignaturePage = async (pdf, fonts, contract, { signatureBytes, kind }) => {
  const page = pdf.addPage(A4);
  const width = A4[0] - MARGIN * 2;
  let y = A4[1] - MARGIN;

  const text = (value, { size = 10.5, font = fonts.regular, color = INK, gap = 6 } = {}) => {
    for (const line of wrap(font, size, printable(font, value), width)) {
      page.drawText(line, { x: MARGIN, y: y - size, size, font, color });
      y -= size + 4;
    }
    y -= gap;
  };
  const field = (label, value) => {
    text(label.toUpperCase(), { size: 7.5, font: fonts.bold, color: MUTED, gap: 0 });
    text(value, { gap: 10 });
  };

  text("Signature Page", { size: 20, font: fonts.bold, gap: 4 });
  text(`Signed electronically through Iris Monde Workspace`, { size: 9.5, color: MUTED, gap: 14 });
  page.drawLine({ start: { x: MARGIN, y }, end: { x: A4[0] - MARGIN, y }, thickness: 0.75, color: RULE });
  y -= 18;

  field("Agreement", contract.title);
  if (contract.document?.fileName) {
    field("Document", contract.document.fileName);
  }
  if (kind === "separate") {
    text(
      "This page is the signature record for the document named above, which could not be signed in place. Keep it with that document. " +
      "The fingerprint below identifies the exact file that was signed.",
      { size: 9.5, color: MUTED, gap: 12 }
    );
  }
  if (contract.ownerName) field("Sent by", contract.ownerName);

  // The signature itself.
  text("SIGNATURE", { size: 7.5, font: fonts.bold, color: MUTED, gap: 4 });
  const box = { w: 260, h: 100 };
  page.drawRectangle({
    x: MARGIN, y: y - box.h, width: box.w, height: box.h, borderColor: RULE, borderWidth: 0.75,
  });
  if (signatureBytes) {
    let image = null;
    try {
      image = await pdf.embedPng(signatureBytes);
    } catch {
      try { image = await pdf.embedJpg(signatureBytes); } catch { image = null; }
    }
    if (!image) throw new Error("the stored signature is not a PNG or JPEG image");
    {
      const scale = Math.min((box.w - 16) / image.width, (box.h - 16) / image.height, 1);
      const w = image.width * scale;
      const h = image.height * scale;
      page.drawImage(image, { x: MARGIN + (box.w - w) / 2, y: y - box.h + (box.h - h) / 2, width: w, height: h });
    }
  }
  y -= box.h + 16;

  field("Signed by", contract.signerName);
  field("Email", contract.recipientEmail);
  field("Date and time", formatWhen(contract.signedAt));
  if (contract.signerIp) field("IP address", contract.signerIp);
  if (contract.document?.sha256) {
    field("Original document fingerprint (SHA-256)", contract.document.sha256);
  }
  field("Reference", String(contract._id));
};

/**
 * Builds the signed copy. Returns { bytes, fileName }.
 * `contract` is the stored record (lean or document) and must be signed.
 */
const fileBase = (title) =>
  String(title || "Contract")
    .replace(/[^a-zA-Z0-9 _-]+/g, "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 80) || "Contract";

const buildSignedCopy = async (contract) => {
  const doc = contract.document?.url ? contract.document : null;

  // A signed copy without the signature is exactly the complaint this fixes,
  // so failing to read it is an error, never a copy with an empty box.
  if (!contract.signature) throw new Error("the contract has no stored signature");
  const signatureBytes = await readStoredFile(contract.signature);

  // A Word document comes back whole, as Word, with the signature page added.
  if (doc && isDocx(doc)) {
    try {
      const bytes = await signDocx(
        await readStoredFile(doc.url, doc.publicId), contract, signatureBytes, formatWhen(contract.signedAt)
      );
      return {
        bytes,
        fileName: `${fileBase(contract.title)} - signed.docx`,
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      };
    } catch (err) {
      // Damaged or not really .docx: fall back to a standalone signature page.
      console.warn("[Contract] could not sign the attached Word document in place:", err.message);
    }
  }

  let original = null;
  if (doc && isPdf(doc)) {
    const bytes = await readStoredFile(doc.url, doc.publicId);
    try {
      const loaded = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
      // A damaged file can load without complaint and fail only when touched.
      if (loaded.getPageCount() < 1) throw new Error("the file has no pages");
      original = loaded;
    } catch (err) {
      // Unreadable or password-protected: fall back to a standalone signature page.
      console.warn("[Contract] could not open the attached PDF for signing:", err.message);
    }
  }

  const pdf = original || (await PDFDocument.create());
  const fonts = {
    regular: await pdf.embedFont(StandardFonts.Helvetica),
    bold: await pdf.embedFont(StandardFonts.HelveticaBold),
  };

  if (original) {
    const stamp = `Electronically signed by ${contract.signerName} on ${formatWhen(contract.signedAt)} · ` +
      `Iris Monde ref ${contract._id} · signature on the final page`;
    for (const page of pdf.getPages()) stampPage(page, fonts, stamp);
  } else if (contract.content) {
    // Typed terms (or a Word document's covering note) are part of what was signed.
    addTextPages(pdf, fonts, contract.title, contract.content);
  }

  const kind = original ? "pdf" : doc ? "separate" : "text";
  await addSignaturePage(pdf, fonts, contract, { signatureBytes, kind });

  pdf.setTitle(`${contract.title} (signed)`);
  pdf.setProducer("Iris Monde Workspace");
  pdf.setModificationDate(new Date());

  return {
    bytes: Buffer.from(await pdf.save()),
    fileName: `${fileBase(contract.title)} - signed.pdf`,
    mimeType: "application/pdf",
  };
};

// Raised whenever the layout or content of the signed copy changes, so copies
// built by an earlier version are rebuilt on their next download.
const SIGNED_COPY_VERSION = 3; // 3: Word documents signed in place

module.exports = { buildSignedCopy, readStoredFile, SIGNED_COPY_VERSION };
