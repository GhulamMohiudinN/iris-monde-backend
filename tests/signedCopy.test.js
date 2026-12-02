/**
 * The signed copy — the paperwork with the signature on it.
 *
 * Reported from live: a form signed in Iris did not show the signature on the
 * paperwork. The signature appeared only on the Iris page; the document stayed
 * the unsigned original. The signed copy is one PDF that carries it.
 *
 * Run with: npm run test:isolation
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const { PDFDocument, StandardFonts } = require("pdf-lib");

process.env.JWT_SECRET = process.env.JWT_SECRET || "signed-copy-secret";

// Stubbed before the service is required: it destructures these at load time.
const emailService = require("../src/services/email.service");
emailService.sendContractSignRequest = async () => {};
emailService.sendContractSignedNotification = async () => {};

// Storage left unconfigured: files are kept as data URIs, the development path.
const cloudinary = require("cloudinary").v2;
cloudinary.config({ cloud_name: "", api_key: "", api_secret: "" });

const { Contract } = require("../src/modules/contract/model");
const contractService = require("../src/modules/contract/service");

let mongod;
const WORKSPACE = new mongoose.Types.ObjectId();
const actor = { _id: new mongoose.Types.ObjectId(), name: "Khadym", email: "owner@acme.com" };

// A 2x2 red PNG, as the signature pad would send.
const SIGNATURE =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==";

const realPdf = async (pages = 2) => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pages; i += 1) {
    doc.addPage([595.28, 841.89]).drawText(`Onboarding form page ${i}`, { x: 50, y: 780, size: 14, font });
  }
  const buffer = Buffer.from(await doc.save());
  return { originalname: "Onboarding Form.pdf", mimetype: "application/pdf", size: buffer.length, buffer };
};

const word = () => {
  const buffer = Buffer.from("PK fake docx bytes");
  return {
    originalname: "Agreement.docx",
    mimetype: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    size: buffer.length,
    buffer,
  };
};

const send = (file, overrides = {}) =>
  contractService.createContract({
    workspaceId: WORKSPACE,
    actor,
    file,
    payload: { title: "Onboarding form", recipientName: "Jane", recipientEmail: "jane@client.com", ...overrides },
  });

const signAs = async (created, signerName = "Jane Citizen") => {
  const { signToken } = await Contract.findById(created._id).lean();
  await contractService.signContract({ token: signToken, signatureDataUri: SIGNATURE, signerName, signerIp: "203.0.113.7" });
  return signToken;
};

const openCopy = async (links) => {
  assert.ok(links.dataUrl, "development storage hands back the file itself");
  assert.match(links.fileName, /signed\.pdf$/);
  const bytes = Buffer.from(links.dataUrl.split(",")[1], "base64");
  return { bytes, pdf: await PDFDocument.load(bytes) };
};

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});

test.after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

test("there is no signed copy before the contract is signed", async () => {
  const created = await send(await realPdf());
  await assert.rejects(
    contractService.getSignedCopyLinks({ workspaceId: WORKSPACE, contractId: created._id }),
    /not been signed/
  );
});

test("a signed PDF keeps every original page and gains a signature page", async () => {
  const created = await send(await realPdf(2));
  await signAs(created);

  const links = await contractService.getSignedCopyLinks({ workspaceId: WORKSPACE, contractId: created._id });
  const { pdf } = await openCopy(links);
  assert.equal(pdf.getPageCount(), 3, "2 original pages + the signature page");
  assert.match(pdf.getTitle(), /\(signed\)/);

  // The signature image is on the last page.
  const last = pdf.getPages()[2];
  const xobjects = last.node.Resources().lookup(require("pdf-lib").PDFName.of("XObject"));
  assert.ok(xobjects && xobjects.keys().length >= 1, "the drawn signature is embedded");
});

test("the signed copy is built once and the same file is handed out after", async () => {
  const created = await send(await realPdf(1));
  await signAs(created);

  const first = await contractService.getSignedCopyLinks({ workspaceId: WORKSPACE, contractId: created._id });
  const second = await contractService.getSignedCopyLinks({ workspaceId: WORKSPACE, contractId: created._id });
  assert.equal(first.dataUrl, second.dataUrl);

  const stored = await Contract.findById(created._id).lean();
  const bytes = Buffer.from(first.dataUrl.split(",")[1], "base64");
  assert.equal(stored.signedCopy.sha256, crypto.createHash("sha256").update(bytes).digest("hex"));
});

test("typed terms become pages, followed by the signature page", async () => {
  const terms = Array.from({ length: 120 }, (_, i) => `Clause ${i + 1}. The parties agree to the onboarding terms.`).join("\n");
  const created = await send(null, { content: terms });
  await signAs(created);

  const { pdf } = await openCopy(await contractService.getSignedCopyLinks({ workspaceId: WORKSPACE, contractId: created._id }));
  assert.ok(pdf.getPageCount() >= 3, "long terms run over several pages, then the signature page");
});

// A minimal but real .docx, as Word saves one: body text then section settings.
const realDocx = () => {
  const PizZip = require("pizzip");
  const zip = new PizZip();
  zip.file("[Content_Types].xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file("_rels/.rels",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file("word/_rels/document.xml.rels",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>');
  zip.file("word/document.xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<w:body><w:p><w:r><w:t>Service agreement between the parties</w:t></w:r></w:p>' +
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>');
  const buffer = zip.generate({ type: "nodebuffer" });
  return {
    originalname: "Soda Malick service.docx",
    mimetype: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    size: buffer.length,
    buffer,
  };
};

test("a Word document comes back whole, as Word, with the signature page added at the end", async () => {
  const PizZip = require("pizzip");
  const created = await send(realDocx());
  await signAs(created, "Gug Guy & Co <test>");

  const links = await contractService.getSignedCopyLinks({ workspaceId: WORKSPACE, contractId: created._id });
  assert.match(links.fileName, /signed\.docx$/);
  const zip = new PizZip(Buffer.from(links.dataUrl.split(",")[1], "base64"));
  const xml = zip.file("word/document.xml").asText();

  assert.match(xml, /Service agreement between the parties/, "the original text is all still there");
  assert.ok(xml.indexOf("Service agreement") < xml.indexOf("Signature Page"), "the signature page comes after it");
  assert.match(xml, /w:br w:type="page"/);
  assert.match(xml, /Gug Guy &amp; Co &lt;test&gt;/, "names are escaped, not able to break the file");
  assert.match(xml, /<\/w:sectPr><\/w:body>/, "the section settings stay last");
  assert.match(xml, /r:embed="rIdIrisSig1"/);
  assert.ok(zip.file("word/media/iris_signature1.png"), "the drawn signature is inside the file");
  assert.match(zip.file("word/_rels/document.xml.rels").asText(), /Id="rIdIrisSig1"[^>]*Target="media\/iris_signature1\.png"/);
  assert.match(zip.file("[Content_Types].xml").asText(), /Extension="png"/);
});

test("a file named .docx that is not really Word falls back to a signature page", async () => {
  const created = await send(word());
  await signAs(created);

  const { pdf } = await openCopy(await contractService.getSignedCopyLinks({ workspaceId: WORKSPACE, contractId: created._id }));
  assert.equal(pdf.getPageCount(), 1);
});

test("a PDF that cannot be opened still gets a signature page instead of an error", async () => {
  const broken = Buffer.from("%PDF-1.4 not really a pdf");
  const created = await send({ originalname: "Broken.pdf", mimetype: "application/pdf", size: broken.length, buffer: broken });
  await signAs(created);

  const { pdf } = await openCopy(await contractService.getSignedCopyLinks({ workspaceId: WORKSPACE, contractId: created._id }));
  assert.equal(pdf.getPageCount(), 1);
});

test("names outside the standard font, and long titles, do not break it", async () => {
  const created = await send(await realPdf(1), { title: "Contrat d’intégration — Réseaux Access 李 ✓ ".repeat(4) });
  await signAs(created, "Khadym Guèye 李");

  const { pdf } = await openCopy(await contractService.getSignedCopyLinks({ workspaceId: WORKSPACE, contractId: created._id }));
  assert.equal(pdf.getPageCount(), 2);
});

test("the signer can download the signed copy from their link", async () => {
  const created = await send(await realPdf(1));
  const { signToken } = await Contract.findById(created._id).lean();
  await assert.rejects(contractService.getPublicSignedCopyLinks({ token: signToken }), /not been signed/);

  await signAs(created);
  const { pdf } = await openCopy(await contractService.getPublicSignedCopyLinks({ token: signToken }));
  assert.equal(pdf.getPageCount(), 2);
});

test("another workspace cannot fetch it, and listings never include the stored file", async () => {
  const created = await send(await realPdf(1));
  await signAs(created);
  await contractService.getSignedCopyLinks({ workspaceId: WORKSPACE, contractId: created._id });

  await assert.rejects(
    contractService.getSignedCopyLinks({ workspaceId: new mongoose.Types.ObjectId(), contractId: created._id }),
    /not found/i
  );
  const listed = await contractService.listContracts({ workspaceId: WORKSPACE });
  assert.ok(listed.every((c) => c.signedCopy === undefined));
});

test("with storage configured, files are read through signed links and the copy is uploaded once", async () => {
  // Made while storage is off, so the original and signature are data URIs;
  // then rewritten to look like stored Cloudinary files, as on live.
  const created = await send(await realPdf(1));
  await signAs(created);
  const original = await Contract.findById(created._id).lean();
  const pdfBytes = Buffer.from(original.document.url.split(",")[1], "base64");
  const sigBytes = Buffer.from(SIGNATURE.split(",")[1], "base64");
  await Contract.updateOne({ _id: created._id }, { $set: {
    "document.url": "https://res.cloudinary.com/testcloud/raw/upload/v1/contracts/form_ab12.pdf",
    "document.publicId": "contracts/form_ab12.pdf",
    signature: "https://res.cloudinary.com/testcloud/image/upload/v1/contract_signatures/sig.png",
  } });

  cloudinary.config({ cloud_name: "testcloud", api_key: "111", api_secret: "secret" });
  const uploads = [];
  const realUpload = cloudinary.uploader.upload;
  const realFetch = global.fetch;
  cloudinary.uploader.upload = async (dataUri, opts) => {
    uploads.push({ opts, bytes: Buffer.from(dataUri.split(",")[1], "base64") });
    return {
      secure_url: `https://res.cloudinary.com/testcloud/raw/upload/v1/${opts.folder}/${opts.public_id}`,
      public_id: `${opts.folder}/${opts.public_id}`,
    };
  };
  const fetched = [];
  global.fetch = async (href) => {
    fetched.push(String(href));
    const body = /form_ab12/.test(href) ? pdfBytes : sigBytes;
    return { ok: true, status: 200, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length) };
  };

  try {
    const links = await contractService.getSignedCopyLinks({ workspaceId: WORKSPACE, contractId: created._id });
    assert.ok(fetched.every((u) => u.startsWith("https://api.cloudinary.com/")), "stored files are read through signed links");
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].opts.resource_type, "raw");
    assert.match(uploads[0].opts.public_id, /signed.*\.pdf$/);
    assert.equal((await PDFDocument.load(uploads[0].bytes)).getPageCount(), 2);
    assert.ok(links.downloadUrl && links.viewUrl && !links.dataUrl);

    await contractService.getSignedCopyLinks({ workspaceId: WORKSPACE, contractId: created._id });
    assert.equal(uploads.length, 1, "built once, then reused");
  } finally {
    cloudinary.uploader.upload = realUpload;
    global.fetch = realFetch;
    cloudinary.config({ cloud_name: "", api_key: "", api_secret: "" });
  }
});

test("a signature that cannot be read is an error, never a copy with an empty signature box", async () => {
  const created = await send(await realPdf(1));
  await signAs(created);
  await Contract.updateOne({ _id: created._id }, { $set: { signature: "data:image/png;base64,bm90IGFuIGltYWdl" } });

  await assert.rejects(
    contractService.getSignedCopyLinks({ workspaceId: WORKSPACE, contractId: created._id }),
    /could not be prepared/
  );
  const stored = await Contract.findById(created._id).lean();
  assert.equal(stored.signedCopy?.url || "", "", "nothing is kept, so a later try can succeed");
});

test("a copy built by an earlier version is rebuilt on its next download", async () => {
  const created = await send(await realPdf(1));
  await signAs(created);
  const stale = { fileName: "old.pdf", url: "data:application/pdf;base64,b2xk", publicId: "", sha256: "old", builtAt: new Date(0), version: 1 };
  await Contract.updateOne({ _id: created._id }, { $set: { signedCopy: stale } });

  const links = await contractService.getSignedCopyLinks({ workspaceId: WORKSPACE, contractId: created._id });
  assert.notEqual(links.dataUrl, stale.url);
  const { pdf } = await openCopy(links);
  assert.equal(pdf.getPageCount(), 2);
  const stored = await Contract.findById(created._id).lean();
  assert.equal(stored.signedCopy.version, require("../src/modules/contract/signedCopy").SIGNED_COPY_VERSION);
});
