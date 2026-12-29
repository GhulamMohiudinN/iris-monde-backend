/**
 * Editing a contract before it is signed.
 *
 * What matters: only a pending contract can change; every edit issues a new
 * link and mails it, so the old link can no longer open or sign anything; a
 * replaced document gets a new fingerprint and the old file is removed; and a
 * signature that races an edit never signs a version that no longer exists.
 *
 * Run with: npm run test:isolation
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

process.env.JWT_SECRET = process.env.JWT_SECRET || "contract-edit-secret";

// Stubbed before the service is required: it destructures these at load time.
const emailService = require("../src/services/email.service");
const sent = [];
emailService.sendContractSignRequest = async (args) => { sent.push(args); };
emailService.sendContractSignedNotification = async () => {};

const cloudinary = require("cloudinary").v2;
cloudinary.config({ cloud_name: "testcloud", api_key: "111", api_secret: "secret" });
const destroyed = [];
cloudinary.uploader.upload = async (_dataUri, opts) => {
  const resource = opts.resource_type || "image";
  return {
    secure_url: `https://res.cloudinary.com/testcloud/${resource}/upload/v1/${opts.folder}/${opts.public_id || "sig"}`,
    public_id: `${opts.folder}/${opts.public_id || "sig"}`,
  };
};
cloudinary.uploader.destroy = async (id) => { destroyed.push(id); return { result: "ok" }; };

const svc = require("../src/modules/contract/service");
const { Contract } = require("../src/modules/contract/model");

let mongod;
const workspaceId = new mongoose.Types.ObjectId();
const actor = { _id: new mongoose.Types.ObjectId(), name: "Awa", email: "awa@example.com" };
const SIGNATURE = "data:image/png;base64,iVBORw0KGgo=";
const pdf = (text) => {
  const buffer = Buffer.from(`%PDF-1.4 ${text}`);
  return { buffer, originalname: `${text}.pdf`, mimetype: "application/pdf", size: buffer.length };
};

const newContract = (extra = {}) =>
  svc.createContract({
    workspaceId,
    actor,
    payload: { title: "Partnership", content: "Terms v1", recipientName: "Amed", recipientEmail: "amed@example.com", ...extra },
  });

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});

test.after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

test("editing a pending contract issues a new link and the old one stops working", async () => {
  const created = await newContract();
  const oldToken = (await Contract.findById(created._id)).signToken;
  sent.length = 0;

  const updated = await svc.updateContract({
    workspaceId, actor, contractId: created._id,
    payload: { title: "Partnership v2", content: "Terms v2" },
  });

  assert.equal(updated.title, "Partnership v2");
  assert.equal(updated.content, "Terms v2");
  const newToken = (await Contract.findById(created._id)).signToken;
  assert.notEqual(newToken, oldToken);

  assert.equal(sent.length, 1);
  assert.equal(sent[0].updated, true);
  assert.equal(sent[0].to, "amed@example.com");
  assert.ok(sent[0].signUrl.endsWith(newToken));

  await assert.rejects(svc.getPublicContract({ token: oldToken }), /invalid or has expired/);
  const fresh = await svc.getPublicContract({ token: newToken });
  assert.equal(fresh.title, "Partnership v2");
});

test("the old link cannot sign after an edit; the new one can", async () => {
  const created = await newContract();
  const oldToken = (await Contract.findById(created._id)).signToken;
  await svc.updateContract({ workspaceId, actor, contractId: created._id, payload: { content: "Corrected terms" } });
  const newToken = (await Contract.findById(created._id)).signToken;

  await assert.rejects(
    svc.signContract({ token: oldToken, signatureDataUri: SIGNATURE, signerName: "Amed" }),
    /invalid or has expired/
  );
  const signed = await svc.signContract({ token: newToken, signatureDataUri: SIGNATURE, signerName: "Amed" });
  assert.equal(signed.status, "signed");
  assert.equal(signed.content, "Corrected terms");
});

test("a signed contract cannot be edited", async () => {
  const created = await newContract();
  const token = (await Contract.findById(created._id)).signToken;
  await svc.signContract({ token, signatureDataUri: SIGNATURE, signerName: "Amed" });

  await assert.rejects(
    svc.updateContract({ workspaceId, actor, contractId: created._id, payload: { title: "Sneaky change" } }),
    /cannot be edited/
  );
  assert.equal((await Contract.findById(created._id)).title, "Partnership");
});

test("replacing the document gives it a new fingerprint and removes the old file", async () => {
  const created = await svc.createContract({
    workspaceId, actor, file: pdf("first"),
    payload: { title: "With file", content: "", recipientName: "Amed", recipientEmail: "amed@example.com" },
  });
  const before = await Contract.findById(created._id);
  destroyed.length = 0;

  const second = pdf("second");
  const updated = await svc.updateContract({ workspaceId, actor, contractId: created._id, payload: {}, file: second });

  assert.equal(updated.document.fileName, "second.pdf");
  assert.equal(updated.document.sha256, crypto.createHash("sha256").update(second.buffer).digest("hex"));
  assert.notEqual(updated.document.sha256, before.document.sha256);
  assert.deepEqual(destroyed, [before.document.publicId]);
});

test("a contract can't be left with no terms and no document", async () => {
  const created = await svc.createContract({
    workspaceId, actor, file: pdf("only-file"),
    payload: { title: "File only", content: "", recipientName: "Amed", recipientEmail: "amed@example.com" },
  });
  await assert.rejects(
    svc.updateContract({ workspaceId, actor, contractId: created._id, payload: { removeDocument: "true" } }),
    /Add the contract terms, attach a document, or both/
  );

  // With terms written in, the document can go.
  const updated = await svc.updateContract({
    workspaceId, actor, contractId: created._id,
    payload: { removeDocument: "true", content: "Typed terms instead" },
  });
  assert.equal(updated.document, null);
});

test("no change is refused, and a bad email is refused", async () => {
  const created = await newContract();
  await assert.rejects(
    svc.updateContract({ workspaceId, actor, contractId: created._id, payload: { title: "Partnership" } }),
    /Nothing was changed/
  );
  await assert.rejects(
    svc.updateContract({ workspaceId, actor, contractId: created._id, payload: { recipientEmail: "not-an-email" } }),
    /valid recipient email/
  );
});

test("another workspace can't edit the contract", async () => {
  const created = await newContract();
  await assert.rejects(
    svc.updateContract({ workspaceId: new mongoose.Types.ObjectId(), actor, contractId: created._id, payload: { title: "Hijack" } }),
    /Contract not found/
  );
});

test("a signature racing an edit does not sign the edited version", async () => {
  const created = await newContract();
  const contract = await Contract.findById(created._id);
  const oldToken = contract.signToken;

  // The signer's request has loaded the contract; the edit lands before it saves.
  const realFindOne = Contract.findOne.bind(Contract);
  Contract.findOne = async (...args) => {
    Contract.findOne = realFindOne;
    const loaded = await realFindOne(...args);
    await svc.updateContract({ workspaceId, actor, contractId: created._id, payload: { content: "Changed mid-signature" } });
    return loaded;
  };

  await assert.rejects(
    svc.signContract({ token: oldToken, signatureDataUri: SIGNATURE, signerName: "Amed" }),
    /just updated or signed/
  );
  const after = await Contract.findById(created._id);
  assert.equal(after.status, "pending");
  assert.equal(after.content, "Changed mid-signature");
});
