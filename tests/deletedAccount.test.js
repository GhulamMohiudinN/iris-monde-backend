/**
 * A deleted account must stop working everywhere.
 *
 * Reported from live: an account was deleted, yet its owner could still use
 * the app. Two causes. A browser that was already signed in was answered
 * "User not found" with 400, and the app only signs out on 401, so it carried
 * on looking signed in. And an account whose workspace was removed by any
 * route other than deleteWorkspaceAndData was left behind, pointing at a
 * workspace that no longer exists, and could still sign in.
 *
 * Run with: npm run test:isolation
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const { MongoMemoryServer } = require("mongodb-memory-server");

process.env.JWT_SECRET = process.env.JWT_SECRET || "deleted-account-secret";

const Workspace = require("../src/modules/workspace/model");
const { User } = require("../src/models");
const auth = require("../src/middlewares/auth");
const authService = require("../src/services/auth.service");
const workspaceService = require("../src/modules/workspace/service");
const config = require("../src/config/config");

let mongod;
const PASSWORD = "CorrectPass123";

const tokenFor = (user) => jwt.sign({ userId: String(user._id) }, config.secrets.jwtSecretKey);

/** Runs the auth middleware for a token and reports the outcome. */
const authenticate = (token) =>
  new Promise((resolve) => {
    const req = { headers: { authorization: `Bearer ${token}` } };
    auth()(req, {}, (err) => resolve(err ? { ok: false, status: err.statusCode, message: err.message } : { ok: true }));
  });

const signIn = async (email) => {
  try {
    await authService.loginUserWithEmailAndPassword(email, PASSWORD);
    return { ok: true };
  } catch (err) {
    return { ok: false, status: err.statusCode, message: err.message };
  }
};

/** An owner with a workspace, as created in the app. */
const companyWithOwner = async (label) => {
  const owner = await User.create({
    name: `${label} Owner`, email: `owner@${label}.com`, username: `${label}-owner`,
    password: PASSWORD, userType: "admin", isEmailVerified: true,
  });
  const ws = await Workspace.create({
    adminId: owner._id, adminEmail: owner.email,
    companyEmail: `co@${label}.com`, companyName: `${label} Pty Ltd`, userName: `${label}-pty`,
  });
  owner.workspaceId = ws._id;
  await owner.save();
  return { owner, ws };
};

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});

test.after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

test("a signed-in browser is told 401 once its account is deleted, so the app signs it out", async () => {
  const { owner } = await companyWithOwner("gone");
  const token = tokenFor(owner);
  assert.equal((await authenticate(token)).ok, true, "the session works before deletion");

  await User.deleteOne({ _id: owner._id });

  const after = await authenticate(token);
  assert.equal(after.ok, false);
  assert.equal(after.status, 401, "anything but 401 leaves the app looking signed in");
});

test("deleting a workspace in the app ends its owner's session and sign-in", async () => {
  const { owner, ws } = await companyWithOwner("deleted");
  const token = tokenFor(owner);

  await workspaceService.deleteWorkspaceAndData(ws._id);

  assert.equal((await authenticate(token)).status, 401);
  assert.equal((await signIn(owner.email)).ok, false);
});

test("an account left behind by a workspace removed some other way cannot sign in", async () => {
  // e.g. the workspace record was deleted directly in the database.
  const { owner, ws } = await companyWithOwner("orphan");
  const token = tokenFor(owner);
  await Workspace.deleteOne({ _id: ws._id });

  const session = await authenticate(token);
  assert.equal(session.ok, false);
  assert.equal(session.status, 401);

  const login = await signIn(owner.email);
  assert.equal(login.ok, false);
  assert.match(login.message, /has been deleted/);
});

test("accounts with a live workspace, and operators with none, are unaffected", async () => {
  const { owner } = await companyWithOwner("alive");
  assert.equal((await authenticate(tokenFor(owner))).ok, true);
  assert.equal((await signIn(owner.email)).ok, true);

  const operator = await User.create({
    name: "Operator", email: "op@platform.com", username: "op",
    password: PASSWORD, userType: "owner", isEmailVerified: true, workspaceId: null,
  });
  assert.equal((await authenticate(tokenFor(operator))).ok, true);
  assert.equal((await signIn(operator.email)).ok, true);
});
