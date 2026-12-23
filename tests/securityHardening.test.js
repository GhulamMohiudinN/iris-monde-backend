/**
 * Security pass, 2026-12-23: NoSQL operator stripping, escaped emails, safe
 * report previews.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

const { strip } = require("../src/middlewares/stripOperators");
const { safePreviewHtml } = require("../src/modules/reportTemplate/service");

test("MongoDB operators and prototype keys are removed from client input", () => {
  const body = {
    email: { $ne: null },
    password: "x",
    nested: { list: [{ $where: "1", ok: 1 }], keep: "yes" },
    ["__proto__"]: { admin: true },
  };
  strip(body);
  assert.deepEqual(body.email, {});
  assert.equal(body.password, "x");
  assert.deepEqual(body.nested, { list: [{ ok: 1 }], keep: "yes" });
  assert.equal({}.admin, undefined);
});

test("a login with an operator instead of an email is refused, not matched", async () => {
  const mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  // An account the injected query would match if operators got through.
  await mongoose.connection.collection("users").insertOne({ email: "victim@example.com", name: "V", password: "$2a$10$abcdefghijklmnopqrstuuJ3H3jF0lXq3m3Gk1e0s3QvJ4ZJm9X6" });
  const app = require("../app");
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/users/signin`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: { $ne: null }, password: { $ne: null } }),
    });
    const body = await res.json().catch(() => ({}));
    assert.notEqual(res.status, 200);
    assert.equal(body.token, undefined);
    assert.equal(body.accessToken, undefined);
  } finally {
    server.close();
    await mongoose.disconnect();
    await mongod.stop();
  }
});

test("report previews keep normal links but drop scripts and javascript: links", () => {
  const out = safePreviewHtml(
    '<p onclick="x()">A <a href="javascript:alert(1)">bad</a> <a href="https://ok.example">ok</a>' +
    '<script>alert(1)</script><img src="data:image/png;base64,AA"><img src="data:text/html,x"></p>'
  );
  assert.doesNotMatch(out, /javascript:|<script|onclick|data:text/i);
  assert.match(out, /href="https:\/\/ok\.example"/);
  assert.match(out, /data:image\/png/);
});

test("names typed by users are escaped in emails", async () => {
  const nodemailer = require("nodemailer");
  const sent = [];
  const original = nodemailer.createTransport;
  nodemailer.createTransport = () => ({ sendMail: async (m) => { sent.push(m); return {}; } });
  delete require.cache[require.resolve("../src/services/email.service")];
  const mail = require("../src/services/email.service");
  nodemailer.createTransport = original;

  await mail.sendContractSignedNotification({
    to: "o@example.com", ownerName: "Awa", title: '<a href="https://evil.example">x</a>',
    signerName: "<img src=x onerror=alert(1)>", contractsUrl: "https://app.example/c?a=1&b=2",
  });
  await mail.sendAddMemberInvitation({
    to: "m@example.com", adminName: "<b>Boss</b>", workspaceName: '<a href="https://evil.example">Co</a>', token: "t",
  });
  for (const m of sent) {
    assert.doesNotMatch(m.html, /<a href="https:\/\/evil|<img src=x|<b>Boss/);
  }
  assert.match(sent[0].html, /&lt;img src=x/);
});
