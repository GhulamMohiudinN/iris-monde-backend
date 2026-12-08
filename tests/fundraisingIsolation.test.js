/**
 * Fundraising records belong to one workspace.
 *
 * Donor lists hold contacts and amounts a company would not share, so every
 * read, edit, delete and match is scoped to the caller's workspace, and the
 * request body can never move a record into another one.
 *
 * Run with: npm run test:isolation
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

const svc = require("../src/modules/fundraising/service");

let mongod;
const ACME = new mongoose.Types.ObjectId();
const GLOBEX = new mongoose.Types.ObjectId();
const actor = { _id: new mongoose.Types.ObjectId() };

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});

test.after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

test("a donor is saved to the caller's workspace, whatever the body says", async () => {
  const d = await svc.createDonor({ workspaceId: ACME, actor, payload: { name: "Bank A", workspaceId: GLOBEX, sectors: "Health, Education, health" } });
  assert.equal(String(d.workspaceId), String(ACME));
  assert.deepEqual([...d.sectors], ["Health", "Education"]);
});

test("one company cannot list, edit or delete another company's donors", async () => {
  const d = await svc.createDonor({ workspaceId: ACME, actor, payload: { name: "Private funder" } });
  const globexList = await svc.listDonors({ workspaceId: GLOBEX });
  assert.equal(globexList.length, 0);
  await assert.rejects(svc.updateDonor({ workspaceId: GLOBEX, donorId: d._id, payload: { name: "x" } }), /not found/);
  await assert.rejects(svc.deleteDonor({ workspaceId: GLOBEX, donorId: d._id }), /not found/);
});

test("matches only come from the need's own workspace", async () => {
  await svc.createDonor({ workspaceId: GLOBEX, actor, payload: { name: "Globex donor", status: "active" } });
  const n = await svc.createNeed({ workspaceId: ACME, actor, payload: { title: "Clinic", sector: "Health", amount: "12,000" } });
  assert.equal(n.amount, 12000);
  const matches = await svc.matchesForNeed({ workspaceId: ACME, needId: n._id });
  assert.ok(matches.length > 0);
  assert.ok(matches.every((m) => String(m.donor.workspaceId) === String(ACME)));
  await assert.rejects(svc.matchesForNeed({ workspaceId: GLOBEX, needId: n._id }), /not found/);
});

test("bad input is refused with a clear message", async () => {
  await assert.rejects(svc.createDonor({ workspaceId: ACME, actor, payload: { name: "" } }), /name is required/);
  await assert.rejects(svc.createDonor({ workspaceId: ACME, actor, payload: { name: "X", type: "casino" } }), /Type must be one of/);
  await assert.rejects(svc.createDonor({ workspaceId: ACME, actor, payload: { name: "X", minAmount: 500, maxAmount: 100 } }), /Minimum amount/);
  await assert.rejects(svc.createDonor({ workspaceId: ACME, actor, payload: { name: "X", contactEmail: "nope" } }), /valid email/);
  await assert.rejects(svc.createNeed({ workspaceId: ACME, actor, payload: { title: "Y", amount: -5 } }), /positive number/);
  await assert.rejects(svc.updateDonor({ workspaceId: ACME, donorId: "not-an-id", payload: {} }), /not found/);
});

test("a partial update keeps the other fields and still checks the range", async () => {
  const d = await svc.createDonor({ workspaceId: ACME, actor, payload: { name: "MFI", type: "microfinance", minAmount: 1000, maxAmount: 9000 } });
  const u = await svc.updateDonor({ workspaceId: ACME, donorId: d._id, payload: { status: "active" } });
  assert.equal(u.type, "microfinance");
  assert.equal(u.maxAmount, 9000);
  await assert.rejects(svc.updateDonor({ workspaceId: ACME, donorId: d._id, payload: { minAmount: 10000 } }), /Minimum amount/);
});
