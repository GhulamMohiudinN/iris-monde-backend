/**
 * scripts/changeAccountName.js — renaming an account (e.g. the platform
 * administrator to the company name). Sign-in must keep working.
 *
 * Run with: npm run test:isolation
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

process.env.JWT_SECRET = process.env.JWT_SECRET || "change-name-secret";

const { User } = require("../src/models");
const authService = require("../src/services/auth.service");
const { changeAccountName } = require("../scripts/changeAccountName");

let mongod;
const PASSWORD = "SamePassword123";

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await User.create({ name: "A Person", email: "info@business.com", username: "op", password: PASSWORD,
    userType: "owner", isEmailVerified: true, invitationStatus: "accepted", workspaceId: null });
});

test.after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

test("the preview changes nothing", async () => {
  const r = await changeAccountName("info@business.com", "Reseaux Access");
  assert.match(r.actions[0], /"A Person" to "Reseaux Access"/);
  assert.equal((await User.findOne({ email: "info@business.com" })).name, "A Person");
});

test("--confirm renames the account and the password still works", async () => {
  await changeAccountName("INFO@business.com", "  Reseaux   Access ", { confirm: true });
  const user = await User.findOne({ email: "info@business.com" });
  assert.equal(user.name, "Reseaux Access");
  assert.equal(user.userType, "owner");
  await authService.loginUserWithEmailAndPassword("info@business.com", PASSWORD);
});

test("refuses an unknown account or an empty name", async () => {
  await assert.rejects(changeAccountName("nobody@x.com", "X Y"), /no account/);
  await assert.rejects(changeAccountName("info@business.com", " "), /required/);
});
