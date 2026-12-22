/**
 * IRIS obligations by location.
 *
 * A company outside Victoria must not be shown, counted against, or reminded
 * about Victorian rules; a company that hasn't set a location sees everything
 * as before; and a user can include or exclude any single obligation.
 *
 * Run with: npm run test:isolation
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

// No real email: patched before the IRIS service picks sendEmail up.
const emailService = require("../src/services/email.service");
const emails = [];
emailService.sendEmail = async (to, subject) => { emails.push({ to, subject }); return {}; };

const svc = require("../src/modules/irisReporting/service");
const j = require("../src/modules/irisReporting/jurisdiction");
const { IrisReportingRequirement } = require("../src/modules/irisReporting/model");
const { Workspace } = require("../src/models");

let mongod;
const actor = { _id: new mongoose.Types.ObjectId(), name: "Awa", email: "awa@example.com" };
let n = 0;
const newWorkspace = () => {
  n += 1;
  return Workspace.create({
    adminId: new mongoose.Types.ObjectId(),
    companyEmail: `co${n}@example.com`,
    userName: `CO${n}${Date.now()}`,
  });
};

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});

test.after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

test("each obligation's jurisdiction is read from its source", () => {
  assert.equal(j.jurisdictionOf({ source: "Financial Management Act 1994 (Vic)" }), "AU-VIC");
  assert.equal(j.jurisdictionOf({ source: "Standing Directions 2018 (Vic)" }), "AU-VIC");
  assert.equal(j.jurisdictionOf({ source: "Treasurer's Directions" }), "AU-VIC");
  assert.equal(j.jurisdictionOf({ source: "Audit Act 1994 (Vic)" }), "AU-VIC");
  assert.equal(j.jurisdictionOf({ source: "AASB 16 / IFRS 16" }), "AU");
  assert.equal(j.jurisdictionOf({ source: "Privacy Act 1988 (Cth)" }), "AU");
  assert.equal(j.jurisdictionOf({ source: "GDPR" }), "EU");
  assert.equal(j.jurisdictionOf({ source: "Department Policy" }), "ALL");
  assert.equal(j.jurisdictionOf({ source: "Client requirement" }), "ALL");
});

test("whether an obligation applies depends on the company's countries and states", () => {
  const vic = [{ country: "AU", states: ["VIC"] }];
  const nsw = [{ country: "AU", states: ["NSW"] }];
  const auSn = [{ country: "AU", states: [] }, { country: "SN", states: [] }];
  assert.equal(j.appliesTo("AU-VIC", []), true, "no location set: everything shows");
  assert.equal(j.appliesTo("AU-VIC", vic), true);
  assert.equal(j.appliesTo("AU-VIC", nsw), false);
  assert.equal(j.appliesTo("AU", nsw), true);
  assert.equal(j.appliesTo("AU-VIC", auSn), false, "Australia with no state chosen: national rules only");
  assert.equal(j.appliesTo("AU", [{ country: "SN", states: [] }]), false);
  assert.equal(j.appliesTo("EU", [{ country: "FR", states: [] }]), true);
  assert.equal(j.appliesTo("EU", vic), false);
  assert.equal(j.appliesTo("ALL", [{ country: "SN", states: [] }]), true);
});

test("bad locations are refused with a readable message", () => {
  assert.throws(() => j.normalizeLocations("AU"), /must be a list/);
  assert.throws(() => j.normalizeLocations([{ country: "XX" }]), /country from the list/);
  assert.throws(() => j.normalizeLocations([{ country: "AU" }, { country: "au" }]), /only be added once/);
  assert.throws(() => j.normalizeLocations([{ country: "AU", states: ["ZZ"] }]), /states from the list/);
  assert.deepEqual(
    j.normalizeLocations([{ country: "au", states: ["vic", "NSW", "VIC"] }, { country: "SN", states: ["VIC"] }].slice(0, 1)),
    [{ country: "AU", states: ["NSW", "VIC"] }]
  );
  assert.deepEqual(j.normalizeLocations([{ country: "SN", states: [] }]), [{ country: "SN", states: [] }]);
});

test("a company that hasn't set a location sees every obligation, as before", async () => {
  const ws = await newWorkspace();
  const o = await svc.getOverview({ workspaceId: ws._id });
  assert.ok(o.requirements.length >= 9);
  assert.equal(o.hidden.length, 0);
  assert.equal(o.location.configured, false);
  assert.equal(o.summary.total, o.requirements.length);
});

test("a company in Senegal is not shown, counted or asked to approve Victorian or Australian rules", async () => {
  const ws = await newWorkspace();
  const all = (await svc.getOverview({ workspaceId: ws._id })).requirements;
  await svc.setLocation({ workspaceId: ws._id, locations: [{ country: "SN" }], actor });

  const o = await svc.getOverview({ workspaceId: ws._id });
  assert.equal(o.location.configured, true);
  assert.ok(o.requirements.length > 0, "company-policy items still apply");
  assert.ok(o.requirements.every((r) => r.jurisdiction === "ALL"));
  assert.equal(o.requirements.length + o.hidden.length, all.length, "nothing is deleted, only hidden");
  assert.ok(o.hidden.every((h) => h.hiddenReason === "location"));
  assert.ok(o.hidden.some((h) => /\(Vic\)/.test(h.source)));
  assert.equal(o.summary.total, o.requirements.length, "summary counts only what applies");
  const pack = await svc.getReportPack({ workspaceId: ws._id });
  assert.equal(pack.requirements.length, o.requirements.length, "report pack follows the location");
});

test("Australia shows national rules, and Victorian ones only once Victoria is chosen", async () => {
  const ws = await newWorkspace();
  const total = (await svc.getOverview({ workspaceId: ws._id })).requirements.length;

  await svc.setLocation({ workspaceId: ws._id, locations: [{ country: "AU", states: ["NSW"] }], actor });
  const nsw = await svc.getOverview({ workspaceId: ws._id });
  assert.ok(nsw.requirements.some((r) => r.jurisdiction === "AU"));
  assert.ok(nsw.requirements.every((r) => r.jurisdiction !== "AU-VIC"));

  await svc.setLocation({ workspaceId: ws._id, locations: [{ country: "AU", states: ["NSW", "VIC"] }], actor });
  const vic = await svc.getOverview({ workspaceId: ws._id });
  assert.equal(vic.requirements.length, total);

  // Clearing the location goes back to showing everything.
  await svc.setLocation({ workspaceId: ws._id, locations: [], actor });
  const cleared = await svc.getOverview({ workspaceId: ws._id });
  assert.equal(cleared.location.configured, false);
  assert.equal(cleared.requirements.length, total);
});

test("a user can mark one obligation not applicable, or include one the location would hide", async () => {
  const ws = await newWorkspace();
  await svc.getOverview({ workspaceId: ws._id });
  await svc.setLocation({ workspaceId: ws._id, locations: [{ country: "SN" }], actor });
  let o = await svc.getOverview({ workspaceId: ws._id });
  const shownOne = o.requirements[0];
  const hiddenOne = o.hidden.find((h) => /\(Vic\)/.test(h.source));

  await svc.updateRequirement({ workspaceId: ws._id, requirementId: shownOne._id, payload: { applicability: "exclude" }, actor });
  await svc.updateRequirement({ workspaceId: ws._id, requirementId: hiddenOne._id, payload: { applicability: "include" }, actor });
  o = await svc.getOverview({ workspaceId: ws._id });
  assert.equal(o.hidden.find((h) => String(h._id) === String(shownOne._id))?.hiddenReason, "manual");
  assert.ok(o.requirements.some((r) => String(r._id) === String(hiddenOne._id)));

  // Back to following the location.
  await svc.updateRequirement({ workspaceId: ws._id, requirementId: hiddenOne._id, payload: { applicability: "auto" }, actor });
  o = await svc.getOverview({ workspaceId: ws._id });
  assert.equal(o.hidden.find((h) => String(h._id) === String(hiddenOne._id))?.hiddenReason, "location");

  await assert.rejects(
    svc.updateRequirement({ workspaceId: ws._id, requirementId: shownOne._id, payload: { applicability: "maybe" }, actor }),
    /auto, include or exclude/
  );
});

test("one company's location never changes what another company sees", async () => {
  const a = await newWorkspace();
  const b = await newWorkspace();
  await svc.getOverview({ workspaceId: b._id });
  await svc.setLocation({ workspaceId: a._id, locations: [{ country: "SN" }], actor });
  const ob = await svc.getOverview({ workspaceId: b._id });
  assert.equal(ob.location.configured, false);
  assert.equal(ob.hidden.length, 0);
});

test("importing the whole library brings in only what applies to the location", async () => {
  const ws = await newWorkspace();
  await svc.setLocation({ workspaceId: ws._id, locations: [{ country: "AU", states: ["NSW"] }], actor });
  const lib = await svc.getLegislationLibraryFor({ workspaceId: ws._id });
  assert.ok(lib.some((i) => i.jurisdiction === "AU-VIC" && i.applies === false));
  assert.ok(lib.some((i) => i.jurisdiction === "AU" && i.applies === true));

  const res = await svc.bulkImportFromLibrary({ workspaceId: ws._id, refs: null, actor });
  assert.equal(res.total, lib.filter((i) => i.applies).length);
  const saved = await IrisReportingRequirement.find({ workspaceId: ws._id }).lean();
  assert.ok(saved.length > 0);
  assert.ok(saved.every((r) => j.jurisdictionOf(r) !== "AU-VIC"));
});

test("nobody is emailed a reminder for an obligation that doesn't apply to their company", async () => {
  await IrisReportingRequirement.deleteMany({});
  const sn = await newWorkspace();
  const vic = await newWorkspace();
  await svc.setLocation({ workspaceId: sn._id, locations: [{ country: "SN" }], actor });
  await svc.setLocation({ workspaceId: vic._id, locations: [{ country: "AU", states: ["VIC"] }], actor });
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const base = { title: "Annual statements", source: "Financial Management Act 1994 (Vic)", dueDate: tomorrow, status: "planned" };
  await IrisReportingRequirement.create({ ...base, workspaceId: sn._id, ownerEmail: "sn@example.com" });
  await IrisReportingRequirement.create({ ...base, workspaceId: vic._id, ownerEmail: "vic@example.com" });

  emails.length = 0;
  const r = await svc.sendDueDateReminders();
  assert.equal(r.sent, 1);
  assert.equal(r.skipped, 1);
  assert.deepEqual(emails.map((e) => e.to), ["vic@example.com"]);
});
