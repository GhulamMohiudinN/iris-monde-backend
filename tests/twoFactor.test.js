/**
 * Two-step sign-in (optional email code).
 *
 * What matters: with it on, the right password alone never yields a session;
 * the code works once, only with its own challenge, and only for 10 minutes;
 * five wrong codes end the attempt; turning it on or off needs the password;
 * and people who never turn it on sign in exactly as before.
 *
 * Run with: npm run test:isolation
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

process.env.JWT_SECRET = process.env.JWT_SECRET || "two-factor-secret";

// Stub mail before anything captures the transport.
const emailService = require("../src/services/email.service");
const codes = [];
const notices = [];
emailService.sendSignInCode = async (to, code) => { codes.push({ to, code }); };
emailService.sendTwoFactorChanged = async (to, enabled) => { notices.push({ to, enabled }); };

const { User } = require("../src/models");

let mongod, server, base;
const PASSWORD = "CorrectPass123";

const post = async (path, body, token) => {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

let n = 0;
const freshUser = async (extra = {}) => {
  n += 1;
  const email = `person${n}@example.com`;
  await User.create({
    name: "Awa", email, username: `awa-${n}-${Date.now()}`,
    password: PASSWORD, userType: "owner", isEmailVerified: true, ...extra,
  });
  return email;
};

const signIn = (email, password = PASSWORD) => post("/api/v1/users/signin", { email, password });
const lastCode = () => codes[codes.length - 1].code;
const wrongCode = (code) => String((Number(code) + 1) % 1000000).padStart(6, "0");

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  const app = require("../app");
  server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  server.close();
  await mongoose.disconnect();
  await mongod.stop();
});

test("without two-step sign-in, the password alone signs in as before", async () => {
  const email = await freshUser();
  const res = await signIn(email);
  assert.equal(res.status, 200);
  assert.ok(res.body.token);
  assert.equal(res.body.twoFactorRequired, undefined);
  assert.equal(res.body.user.twoFactorEnabled, false);
});

test("with it on, the password only sends a code; the code gives the session once", async () => {
  const email = await freshUser({ twoFactorEnabled: true });
  codes.length = 0;

  const first = await signIn(email);
  assert.equal(first.status, 200);
  assert.equal(first.body.twoFactorRequired, true);
  assert.equal(first.body.token, undefined, "no session before the code");
  assert.equal(first.body.refreshToken, undefined);
  assert.match(first.body.sentTo, /^p\*+@example\.com$/);
  assert.equal(codes.length, 1);
  assert.equal(codes[0].to, email);
  assert.match(codes[0].code, /^\d{6}$/);

  // The code is never stored in the clear, and the challenge isn't either.
  const stored = await User.findOne({ email }).select("+twoFactorCode +twoFactorChallenge").lean();
  assert.ok(!JSON.stringify(stored).includes(codes[0].code));
  assert.ok(!JSON.stringify(stored).includes(first.body.challenge));

  const ok = await post("/api/v1/users/signin/verify-code", { challenge: first.body.challenge, code: codes[0].code });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.token);
  assert.equal(ok.body.user.email, email);
  assert.equal(ok.body.user.twoFactorEnabled, true);

  const profile = await fetch(`${base}/api/v1/users/profile`, { headers: { Authorization: `Bearer ${ok.body.token}` } });
  assert.equal(profile.status, 200);

  const replay = await post("/api/v1/users/signin/verify-code", { challenge: first.body.challenge, code: codes[0].code });
  assert.equal(replay.status, 400, "a code works once");
});

test("a code only works with its own challenge, and a new sign-in replaces the old code", async () => {
  const a = await freshUser({ twoFactorEnabled: true });
  const b = await freshUser({ twoFactorEnabled: true });
  const ca = await signIn(a); const codeA = lastCode();
  const cb = await signIn(b); const codeB = lastCode();

  const crossed = await post("/api/v1/users/signin/verify-code", { challenge: cb.body.challenge, code: codeA });
  assert.equal(crossed.status, 400);

  // A second sign-in for A makes the first challenge dead.
  const again = await signIn(a);
  const stale = await post("/api/v1/users/signin/verify-code", { challenge: ca.body.challenge, code: codeA });
  assert.equal(stale.status, 400);
  const fresh = await post("/api/v1/users/signin/verify-code", { challenge: again.body.challenge, code: lastCode() });
  assert.equal(fresh.status, 200);

  const okB = await post("/api/v1/users/signin/verify-code", { challenge: cb.body.challenge, code: codeB });
  assert.equal(okB.status, 200);
});

test("five wrong codes end the attempt, even with the right code after", async () => {
  const email = await freshUser({ twoFactorEnabled: true });
  const start = await signIn(email);
  const code = lastCode();

  for (let i = 1; i <= 4; i += 1) {
    const r = await post("/api/v1/users/signin/verify-code", { challenge: start.body.challenge, code: wrongCode(code) });
    assert.equal(r.status, 400);
    assert.match(r.body.message, /not right/);
  }
  const fifth = await post("/api/v1/users/signin/verify-code", { challenge: start.body.challenge, code: wrongCode(code) });
  assert.equal(fifth.status, 429);
  const right = await post("/api/v1/users/signin/verify-code", { challenge: start.body.challenge, code });
  assert.notEqual(right.status, 200, "the right code no longer helps once the tries are used up");
});

test("an expired code is refused", async () => {
  const email = await freshUser({ twoFactorEnabled: true });
  const start = await signIn(email);
  await User.updateOne({ email }, { $set: { twoFactorExpires: new Date(Date.now() - 1000) } });
  const r = await post("/api/v1/users/signin/verify-code", { challenge: start.body.challenge, code: lastCode() });
  assert.equal(r.status, 400);
  assert.match(r.body.message, /expired/);
});

test("a wrong password never sends a code; junk input is refused", async () => {
  const email = await freshUser({ twoFactorEnabled: true });
  codes.length = 0;
  const bad = await signIn(email, "WrongPass123");
  assert.equal(bad.status, 400);
  assert.equal(codes.length, 0);

  for (const body of [{}, { challenge: "x", code: "123456" }, { challenge: "a".repeat(64), code: "12ab56" }, { challenge: { $ne: null }, code: "123456" }]) {
    const r = await post("/api/v1/users/signin/verify-code", body);
    assert.equal(r.status, 400, JSON.stringify(body));
  }
});

test("turning it on or off needs the current password, and mails a notice", async () => {
  const email = await freshUser();
  const session = (await signIn(email)).body.token;
  notices.length = 0;

  const noPass = await post("/api/v1/users/two-factor", { enabled: true, password: "WrongPass123" }, session);
  assert.equal(noPass.status, 400, "400 so the app does not sign the person out");
  assert.equal((await User.findOne({ email })).twoFactorEnabled, false);

  const on = await post("/api/v1/users/two-factor", { enabled: true, password: PASSWORD }, session);
  assert.equal(on.status, 200);
  assert.equal(on.body.twoFactorEnabled, true);
  assert.deepEqual(notices, [{ to: email, enabled: true }]);

  const nowCode = await signIn(email);
  assert.equal(nowCode.body.twoFactorRequired, true);

  const off = await post("/api/v1/users/two-factor", { enabled: false, password: PASSWORD }, session);
  assert.equal(off.status, 200);
  assert.equal(off.body.twoFactorEnabled, false);
  const plain = await signIn(email);
  assert.ok(plain.body.token);

  const anon = await post("/api/v1/users/two-factor", { enabled: true, password: PASSWORD });
  assert.equal(anon.status, 401);
});

test("the stored code fields never appear in API responses", async () => {
  const email = await freshUser({ twoFactorEnabled: true });
  await signIn(email);
  const doc = await User.findOne({ email }).lean();
  assert.equal(doc.twoFactorCode, undefined);
  assert.equal(doc.twoFactorChallenge, undefined);
});
