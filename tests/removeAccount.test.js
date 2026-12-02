/**
 * scripts/removeAccount.js — freeing an address so it can be invited again.
 *
 * Covers the live case: an address with an old account on it has to be
 * cleared before a new company can invite it, because company creation
 * refuses an address that already has an account.
 *
 * Run with: npm run test:isolation
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

process.env.JWT_SECRET = process.env.JWT_SECRET || "remove-account-secret";

const Workspace = require("../src/modules/workspace/model");
const { User } = require("../src/models");
const { IrisReportingRequirement } = require("../src/modules/irisReporting/model");
const platformService = require("../src/modules/platform/service");
const emailService = require("../src/services/email.service");
const { removeAccountsByEmail } = require("../scripts/removeAccount");

let mongod;
const sent = [];

const make = (fields) =>
  User.create({ password: "Password123", isEmailVerified: true, invitationStatus: "accepted", ...fields });

const companyFor = async (owner, name) => {
  const ws = await Workspace.create({
    adminId: owner._id, adminEmail: owner.email,
    companyEmail: owner.email, companyName: name, userName: name.toLowerCase().replace(/\W+/g, "-"),
  });
  owner.workspaceId = ws._id;
  await owner.save();
  return ws;
};

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  // No real email in tests: record what would have been sent.
  emailService.sendAddMemberInvitation = async ({ to }) => { sent.push(to); };
});

test.after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

test("the preview changes nothing", async () => {
  const owner = await make({ name: "K", email: "client@gmail.com", username: "k1", userType: "admin" });
  const ws = await companyFor(owner, "Old Workspace");
  await IrisReportingRequirement.create({ workspaceId: ws._id, title: "Old obligation", status: "planned" });

  const preview = await removeAccountsByEmail("Client@Gmail.com");
  assert.equal(preview.found, 1);
  assert.match(preview.actions.join("\n"), /Delete workspace "Old Workspace"/);
  assert.equal(await User.countDocuments({ email: "client@gmail.com" }), 1);
  assert.equal(await Workspace.countDocuments({ _id: ws._id }), 1);
});

test("confirming removes the account and the workspace it owned, and nobody else's", async () => {
  const bystander = await make({ name: "B", email: "b@other.com", username: "b1", userType: "admin" });
  const otherWs = await companyFor(bystander, "Other Co");

  await removeAccountsByEmail("client@gmail.com", { confirm: true });

  assert.equal(await User.countDocuments({ email: "client@gmail.com" }), 0);
  assert.equal(await Workspace.countDocuments({ companyName: "Old Workspace" }), 0);
  assert.equal(await IrisReportingRequirement.countDocuments({ title: "Old obligation" }), 0);
  assert.equal(await Workspace.countDocuments({ _id: otherWs._id }), 1);
  assert.equal(await User.countDocuments({ email: "b@other.com" }), 1);
});

test("a member elsewhere is removed without touching that company", async () => {
  const host = await make({ name: "H", email: "h@host.com", username: "h1", userType: "admin" });
  const hostWs = await companyFor(host, "Host Co");
  await make({ name: "K", email: "client@gmail.com", username: "k2", userType: "member", role: "admin", workspaceId: hostWs._id });

  const { actions } = await removeAccountsByEmail("client@gmail.com", { confirm: true });
  assert.match(actions.join("\n"), /as a member of "Host Co"/);
  assert.equal(await User.countDocuments({ email: "client@gmail.com" }), 0);
  assert.equal(await Workspace.countDocuments({ _id: hostWs._id }), 1);
  assert.equal(await User.countDocuments({ email: "h@host.com" }), 1);
});

test("a leftover account pointing at a deleted workspace is removed", async () => {
  await make({ name: "K", email: "client@gmail.com", username: "k3", userType: "admin", workspaceId: new mongoose.Types.ObjectId() });
  const { actions } = await removeAccountsByEmail("client@gmail.com", { confirm: true });
  assert.match(actions.join("\n"), /leftover/);
  assert.equal(await User.countDocuments({ email: "client@gmail.com" }), 0);
});

test("afterwards the address can be invited as a new company's administrator", async () => {
  await make({ name: "K", email: "client@gmail.com", username: "k4", userType: "admin" });

  // Before removal, company creation refuses the address.
  await assert.rejects(
    platformService.createClientCompany({
      owner: { _id: new mongoose.Types.ObjectId() },
      payload: { companyName: "New Co", adminName: "Khadym", adminEmail: "client@gmail.com" },
    }),
    /already belongs to an account/
  );

  await removeAccountsByEmail("client@gmail.com", { confirm: true });

  const result = await platformService.createClientCompany({
    owner: { _id: new mongoose.Types.ObjectId() },
    payload: { companyName: "New Co", adminName: "Khadym", adminEmail: "client@gmail.com" },
  });
  assert.ok(result);
  const admin = await User.findOne({ email: "client@gmail.com" });
  assert.equal(admin.invitationStatus, "pending");
  assert.equal(admin.userType, "admin");
  assert.ok(await Workspace.findOne({ companyName: "New Co", adminId: admin._id }));
  assert.ok(sent.includes("client@gmail.com"), "the invitation email goes to the address");
});

test("an address with no account reports that and does nothing", async () => {
  const r = await removeAccountsByEmail("nobody@gmail.com", { confirm: true });
  assert.equal(r.found, 0);
  assert.deepEqual(r.actions, []);
});
