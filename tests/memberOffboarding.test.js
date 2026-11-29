/**
 * Removing a team member.
 *
 * Once someone has left, nothing in the system should keep reaching them:
 * the daily job emails each obligation's ownerEmail, so a departed owner would
 * otherwise keep receiving reminders, with obligation titles, at their own
 * address. And the clean-up must stay inside the remover's workspace.
 *
 * Run with: npm run test:isolation
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

process.env.JWT_SECRET = process.env.JWT_SECRET || "offboarding-test-secret";

const Workspace = require("../src/modules/workspace/model");
const { User } = require("../src/models");
const { IrisReportingRequirement } = require("../src/modules/irisReporting/model");
const { Process } = require("../src/modules/process/model");
const { Step } = require("../src/modules/step/model");
const { Notification } = require("../src/modules/notification/model");
const userService = require("../src/modules/users/service");

let mongod;
let admin, leaver, stayer, otherWs, otherSameEmailOwner;

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());

  admin = await User.create({
    name: "Admin", email: "admin@acme.com", username: "acme-admin",
    password: "Password123", userType: "admin",
  });
  const ws = await Workspace.create({
    adminId: admin._id, adminEmail: admin.email,
    companyEmail: "co@acme.com", companyName: "Acme Pty Ltd", userName: "acme-pty",
  });
  admin.workspaceId = ws._id;
  await admin.save();

  leaver = await User.create({
    workspaceId: ws._id, name: "Lee Leaver", email: "lee@acme.com",
    username: "lee", password: "Password123", userType: "member", role: "editor",
  });
  stayer = await User.create({
    workspaceId: ws._id, name: "Sam Stayer", email: "sam@acme.com",
    username: "sam", password: "Password123", userType: "member", role: "editor",
  });

  await IrisReportingRequirement.create([
    { workspaceId: ws._id, title: "Lee's obligation", owner: "Lee Leaver", ownerEmail: "lee@acme.com", status: "planned" },
    { workspaceId: ws._id, title: "Sam's obligation", owner: "Sam Stayer", ownerEmail: "sam@acme.com", status: "planned" },
  ]);
  const proc = await Process.create({ workspaceId: ws._id, name: "Onboarding", assignees: [leaver._id, stayer._id] });
  await Step.create([
    { workspaceId: ws._id, processId: proc._id, title: "Lee's step", sequenceNo: 1, assignee: leaver._id },
    { workspaceId: ws._id, processId: proc._id, title: "Sam's step", sequenceNo: 2, assignee: stayer._id },
  ]);
  await Notification.create([
    { workspaceId: ws._id, userId: leaver._id, type: "step_assigned", title: "For Lee" },
    { workspaceId: ws._id, userId: stayer._id, type: "step_assigned", title: "For Sam" },
  ]);

  // Another tenant that happens to use the same address as an owner name.
  // Removing Lee from Acme must not touch it.
  otherWs = await Workspace.create({
    adminId: new mongoose.Types.ObjectId(), adminEmail: "a@other.com",
    companyEmail: "co@other.com", companyName: "Other Pty Ltd", userName: "other-pty",
  });
  otherSameEmailOwner = await IrisReportingRequirement.create({
    workspaceId: otherWs._id, title: "Other tenant obligation", owner: "Lee", ownerEmail: "lee@acme.com", status: "planned",
  });

  admin = await User.findById(admin._id);
  await userService.deleteUserById(leaver._id, admin);
});

test.after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

test("the member's account is gone", async () => {
  assert.equal(await User.countDocuments({ _id: leaver._id }), 0);
});

test("reminders stop going to the departed owner, but their name stays visible", async () => {
  const ob = await IrisReportingRequirement.findOne({ title: "Lee's obligation" });
  assert.equal(ob.ownerEmail, "", "the daily job must no longer email them");
  assert.equal(ob.owner, "Lee Leaver", "admins still need to see whose work to reassign");
});

test("their steps and process assignments are released", async () => {
  assert.equal((await Step.findOne({ title: "Lee's step" })).assignee, null);
  const proc = await Process.findOne({ name: "Onboarding" });
  assert.deepEqual(proc.assignees.map(String), [String(stayer._id)]);
});

test("their notifications are removed", async () => {
  assert.equal(await Notification.countDocuments({ userId: leaver._id }), 0);
});

test("everyone else's work is untouched", async () => {
  assert.equal((await IrisReportingRequirement.findOne({ title: "Sam's obligation" })).ownerEmail, "sam@acme.com");
  assert.equal(String((await Step.findOne({ title: "Sam's step" })).assignee), String(stayer._id));
  assert.equal(await Notification.countDocuments({ userId: stayer._id }), 1);
});

test("another workspace is never touched", async () => {
  const other = await IrisReportingRequirement.findById(otherSameEmailOwner._id);
  assert.equal(other.ownerEmail, "lee@acme.com");
});
