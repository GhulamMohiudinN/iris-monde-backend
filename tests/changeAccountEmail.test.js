/**
 * scripts/changeAccountEmail.js — moving an account to a new sign-in email.
 * Used to hand the platform administrator account to a business address,
 * keeping its password and role.
 *
 * Run with: npm run test:isolation
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

process.env.JWT_SECRET = process.env.JWT_SECRET || "change-email-secret";

const { User } = require("../src/models");
const authService = require("../src/services/auth.service");
const { changeAccountEmail } = require("../scripts/changeAccountEmail");

let mongod;
const PASSWORD = "SamePassword123";
const signIn = (email) => authService.loginUserWithEmailAndPassword(email, PASSWORD).then(() => true, () => false);

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await User.create({ name: "Operator", email: "me@gmail.com", username: "op", password: PASSWORD,
    userType: "owner", isEmailVerified: true, invitationStatus: "accepted", workspaceId: null });
});

test.after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

test("the preview changes nothing", async () => {
  const r = await changeAccountEmail("me@gmail.com", "info@business.com");
  assert.match(r.actions[0], /me@gmail.com → info@business.com/);
  assert.equal(await User.countDocuments({ email: "me@gmail.com" }), 1);
  assert.equal(await signIn("me@gmail.com"), true);
});

test("confirming moves the account: same password and role, the old email stops working", async () => {
  await changeAccountEmail("Me@Gmail.com", "Info@Business.com", { confirm: true });
  assert.equal(await signIn("info@business.com"), true, "the same password works on the new email");
  assert.equal(await signIn("me@gmail.com"), false, "the old email no longer signs in");
  const moved = await User.findOne({ email: "info@business.com" }).lean();
  assert.equal(moved.userType, "owner");
});

test("an address that already has an account is refused", async () => {
  await User.create({ name: "Other", email: "taken@x.com", username: "t", password: PASSWORD, userType: "admin", isEmailVerified: true });
  await assert.rejects(changeAccountEmail("info@business.com", "TAKEN@x.com", { confirm: true }), /already belongs/);
  assert.equal(await User.countDocuments({ email: "info@business.com" }), 1);
});

test("unknown, invalid or identical addresses are refused", async () => {
  await assert.rejects(changeAccountEmail("nobody@x.com", "a@b.com"), /no account/);
  await assert.rejects(changeAccountEmail("info@business.com", "not-an-email"), /not a valid/);
  await assert.rejects(changeAccountEmail("info@business.com", "info@business.com"), /same/);
});
