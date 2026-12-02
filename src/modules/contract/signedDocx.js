/**
 * Signs a Word (.docx) document in place.
 *
 * Asked for from live: a Word contract came back as a signature page on its
 * own, and the client wanted the whole uploaded paper with the signature on
 * it. A .docx is a zip of XML, so the original document is kept exactly as it
 * was and a signature page — the drawn signature, name, date and time — is
 * added after its last page. Nothing before that page is touched.
 *
 * Old binary .doc files cannot be edited this way; they keep the standalone
 * signature page.
 */

const PizZip = require("pizzip");
const { PDFDocument } = require("pdf-lib");

const EMU_PER_PX = 9525;
const MAX_W = 2.6 * 914400; // 2.6 inches
const MAX_H = 1.1 * 914400;

const isDocx = (doc) =>
  /wordprocessingml/i.test(doc?.fileType || "") || /\.docx$/i.test(doc?.fileName || "");

// Text that is safe inside a Word XML text node.
const xmlText = (value) =>
  String(value ?? "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const run = (text, { bold = false, size = 21, color = "1A1F29" } = {}) =>
  `<w:r><w:rPr>${bold ? "<w:b/>" : ""}<w:color w:val="${color}"/><w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr>` +
  `<w:t xml:space="preserve">${xmlText(text)}</w:t></w:r>`;

const para = (runs, { after = 80 } = {}) =>
  `<w:p><w:pPr><w:spacing w:before="0" w:after="${after}"/></w:pPr>${runs}</w:p>`;

const field = (label, value) =>
  para(run(label.toUpperCase(), { bold: true, size: 15, color: "6B7280" }), { after: 0 }) +
  para(run(value), { after: 160 });

/** Works out the image's size and type from its bytes. */
const describeImage = async (bytes) => {
  const probe = await PDFDocument.create();
  try {
    const img = await probe.embedPng(bytes);
    return { ext: "png", mime: "image/png", width: img.width, height: img.height };
  } catch {
    const img = await probe.embedJpg(bytes); // throws if it is neither
    return { ext: "jpeg", mime: "image/jpeg", width: img.width, height: img.height };
  }
};

const drawing = (relId, cx, cy) =>
  `<w:r><w:drawing>` +
  `<wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" distT="0" distB="0" distL="0" distR="0">` +
  `<wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="90210" name="Iris signature" descr="Signature"/>` +
  `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
  `<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
  `<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
  `<pic:nvPicPr><pic:cNvPr id="0" name="iris_signature"/><pic:cNvPicPr/></pic:nvPicPr>` +
  `<pic:blipFill><a:blip xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="${relId}"/>` +
  `<a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
  `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>` +
  `</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;

/**
 * Returns the .docx with a signature page added after its last page.
 * Throws if the file is not a readable Word document, so the caller can fall
 * back to a standalone signature page.
 */
const signDocx = async (originalBytes, contract, signatureBytes, whenText) => {
  const zip = new PizZip(originalBytes);
  const docFile = zip.file("word/document.xml");
  const relsFile = zip.file("word/_rels/document.xml.rels");
  const typesFile = zip.file("[Content_Types].xml");
  if (!docFile || !relsFile || !typesFile) throw new Error("not a Word document");

  let xml = docFile.asText();
  let rels = relsFile.asText();
  let types = typesFile.asText();

  // The image goes in as a new part, under a name and id nothing else uses.
  const image = await describeImage(signatureBytes);
  let n = 1;
  while (zip.file(`word/media/iris_signature${n}.${image.ext}`) || rels.includes(`"rIdIrisSig${n}"`)) n += 1;
  const relId = `rIdIrisSig${n}`;
  zip.file(`word/media/iris_signature${n}.${image.ext}`, signatureBytes);
  rels = rels.replace(
    "</Relationships>",
    `<Relationship Id="${relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" ` +
      `Target="media/iris_signature${n}.${image.ext}"/></Relationships>`
  );
  if (!new RegExp(`Extension="${image.ext}"`, "i").test(types)) {
    types = types.replace("</Types>", `<Default Extension="${image.ext}" ContentType="${image.mime}"/></Types>`);
  }

  const scale = Math.min(MAX_W / (image.width * EMU_PER_PX), MAX_H / (image.height * EMU_PER_PX), 1);
  const cx = Math.round(image.width * EMU_PER_PX * scale);
  const cy = Math.round(image.height * EMU_PER_PX * scale);

  const page =
    `<w:p><w:r><w:br w:type="page"/></w:r></w:p>` +
    para(run("Signature Page", { bold: true, size: 36 }), { after: 40 }) +
    para(run("Signed electronically through Iris Monde Workspace", { size: 18, color: "6B7280" }), { after: 320 }) +
    field("Agreement", contract.title) +
    (contract.document?.fileName ? field("Document", contract.document.fileName) : "") +
    (contract.ownerName ? field("Sent by", contract.ownerName) : "") +
    para(run("SIGNATURE", { bold: true, size: 15, color: "6B7280" }), { after: 40 }) +
    `<w:p><w:pPr><w:pBdr>` +
    `<w:top w:val="single" w:sz="4" w:space="6" w:color="D9DCE1"/><w:left w:val="single" w:sz="4" w:space="6" w:color="D9DCE1"/>` +
    `<w:bottom w:val="single" w:sz="4" w:space="6" w:color="D9DCE1"/><w:right w:val="single" w:sz="4" w:space="6" w:color="D9DCE1"/>` +
    `</w:pBdr><w:spacing w:before="120" w:after="280"/><w:ind w:right="4800"/></w:pPr>${drawing(relId, cx, cy)}</w:p>` +
    field("Signed by", contract.signerName) +
    field("Email", contract.recipientEmail) +
    field("Date and time", whenText) +
    (contract.signerIp ? field("IP address", contract.signerIp) : "") +
    (contract.document?.sha256 ? field("Original document fingerprint (SHA-256)", contract.document.sha256) : "") +
    field("Reference", String(contract._id));

  // Placed before the body's own section settings, which must stay last, so
  // the page uses the document's paper size and margins.
  const bodyEnd = xml.lastIndexOf("</w:body>");
  if (bodyEnd === -1) throw new Error("the document has no body");
  const lastSect = xml.lastIndexOf("<w:sectPr", bodyEnd);
  const tail = lastSect === -1 ? "" : xml.slice(lastSect, bodyEnd);
  const bodySect = lastSect !== -1 && /<\/w:sectPr>\s*$/.test(tail) && (tail.match(/<\/w:sectPr>/g) || []).length === 1
    && !/<\/w:pPr>|<\/w:p>/.test(tail);
  const at = bodySect ? lastSect : bodyEnd;
  xml = xml.slice(0, at) + page + xml.slice(at);

  zip.file("word/document.xml", xml);
  zip.file("word/_rels/document.xml.rels", rels);
  zip.file("[Content_Types].xml", types);
  return zip.generate({ type: "nodebuffer", compression: "DEFLATE" });
};

module.exports = { signDocx, isDocx };
