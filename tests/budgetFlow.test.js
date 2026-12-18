/**
 * Budget management, end to end.
 *
 * The rules Khadym set:
 *   - donors sign up and are onboarded only after passing KYC;
 *   - companies are verified before anything is processed;
 *   - companies see donors only as short profiles: never a name, phone or email;
 *   - nothing reaches a donor until the admin approves the request;
 *   - nothing a donor says reaches the company until the admin releases it;
 *   - routine approvals can be automated, under rules the admin controls.
 *
 * Run with: npm run test:isolation
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

process.env.JWT_SECRET = process.env.JWT_SECRET || "budget-secret";

const { User, Workspace } = require("../src/models");
const emailService = require("../src/services/email.service");
const files = require("../src/modules/budget/files");
const svc = require("../src/modules/budget/service");
const { DonorProfile } = require("../src/modules/budget/model");
const { isSuperAdmin, isPlatformOwner } = require("../src/middlewares/auth");

// No mail and no cloud storage in tests.
const sentEmails = [];
emailService.sendDonorVerificationEmail = async (to, token) => { sentEmails.push({ to, token }); };
const notices = [];
emailService.sendDonorNotice = async (mail) => { notices.push(mail); };
const invitations = [];
emailService.sendDonorInvitation = async (mail) => { invitations.push(mail); };
files.storeFiles = async (list = []) => list.map((f) => ({ fileName: f.originalname, fileType: f.mimetype, fileSize: f.size, url: "data:text/plain;base64,eA==", publicId: "" }));
const doc = (name = "kyc.pdf") => ({ originalname: name, mimetype: "application/pdf", size: 10, buffer: Buffer.from("x") });

let mongod;
let seq = 0;
const operator = { _id: new mongoose.Types.ObjectId() };

async function company(name) {
  const wsId = new mongoose.Types.ObjectId();
  const admin = await User.create({
    name: `${name} admin`, username: `c${(seq += 1)}`, password: "Password123", email: `admin${seq}@${name}.com`,
    isEmailVerified: true, userType: "admin", role: "admin", workspaceId: wsId,
  });
  await Workspace.create({ _id: wsId, adminId: admin._id, companyEmail: admin.email, companyName: name, userName: `${name}${seq}` });
  return { wsId, admin };
}

async function donor(overrides = {}) {
  seq += 1;
  const email = `donor${seq}@example.com`;
  await svc.signupDonor({
    email, password: "Password123", organisationName: `Donor Org ${seq}`, contactName: "Awa Diop",
    type: "microfinance", phone: "+221 77 000 0000", sectors: "Small business", regions: "Senegal",
    minAmount: 1000, maxAmount: 50000, about: "Supports women-led small businesses", ...overrides,
  });
  const user = await User.findOne({ email });
  const profile = await DonorProfile.findOne({ userId: user._id });
  return { user, profile, email };
}

async function verifiedDonor(overrides) {
  const d = await donor(overrides);
  await svc.submitDonorKyc(d.user._id, [doc()]);
  await svc.adminDecideDonorKyc(d.profile._id, operator, { decision: "approve" });
  return d;
}

async function verifiedCompany(name) {
  const c = await company(name);
  await svc.submitCompanyKyc(c.wsId, [doc("registration.pdf")]);
  await svc.adminDecideCompanyKyc(c.wsId, operator, { decision: "approve" });
  return c;
}

const REQUEST = { title: "Women micro-business training", sector: "Small business", region: "Senegal", amount: 25000 };

const runGuard = (guard, user) =>
  new Promise((resolve) => {
    const req = { user };
    const res = { status(code) { this.code = code; return this; }, send() { resolve(false); } };
    guard()(req, res, (err) => resolve(!err));
  });

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});

test.after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

test("a donor signs up unverified, gets a confirmation email, and cannot take another account's email", async () => {
  const d = await donor();
  assert.equal(d.user.userType, "donor");
  assert.equal(d.user.isEmailVerified, false);
  assert.ok(sentEmails.some((e) => e.to === d.email && e.token));
  assert.equal(d.profile.kyc.status, "not_submitted");

  const c = await company("acme");
  await assert.rejects(svc.signupDonor({ email: c.admin.email, password: "Password123", organisationName: "X", contactName: "Y" }), /already exists/);
});

test("an unfinished donor sign-up can be resumed with the same email", async () => {
  const d = await donor();
  await svc.signupDonor({ email: d.email, password: "Newpass123", organisationName: "Renamed Org", contactName: "Awa" });
  assert.equal((await DonorProfile.findOne({ userId: d.user._id })).organisationName, "Renamed Org");
  assert.equal(await User.countDocuments({ email: d.email }), 1);
});

test("donors are invisible to companies until their KYC is approved", async () => {
  const d = await donor({ organisationName: "Hidden Until Verified" });
  const before = await svc.companyMatches(REQUEST);
  assert.ok(!before.some((m) => String(m.id) === String(d.profile._id)));

  await svc.submitDonorKyc(d.user._id, [doc()]);
  assert.equal((await svc.getDonorMe(d.user._id)).kyc.status, "pending");
  await assert.rejects(svc.adminDecideDonorKyc(d.profile._id, operator, { decision: "reject" }), /what is missing/);
  await svc.adminDecideDonorKyc(d.profile._id, operator, { decision: "approve" });

  const after = await svc.companyMatches(REQUEST);
  assert.ok(after.some((m) => String(m.id) === String(d.profile._id)));
});

test("a company sees donors only as short profiles: no name, phone, website or email", async () => {
  await verifiedDonor({
    organisationName: "Secret Bank", website: "https://secret.example.com",
    about: "Secret Bank funds farms. Call Awa Diop on +221 77 123 4567 or write to grants@secret.example.com, www.secret.example.com",
  });
  const list = await svc.companyMatches(REQUEST);
  const text = JSON.stringify(list);
  assert.ok(list.length > 0);
  for (const secret of ["Secret Bank", "secret.example.com", "+221", "Awa Diop", "@example.com", "userId"]) {
    assert.ok(!text.includes(secret), `a company must not see ${secret}`);
  }
  assert.match(list[0].ref, /^DN-[0-9A-F]{6}$/);
});

test("nothing reaches a donor until the admin approves, and only after the company is verified", async () => {
  const d = await verifiedDonor();
  const other = await verifiedDonor();
  const c = await company("globex");

  const created = await svc.createRequest(c.wsId, c.admin, { ...REQUEST, donorIds: JSON.stringify([String(d.profile._id)]) }, [doc("plan.pdf")]);
  assert.equal(created.status, "submitted");
  assert.equal(created.statusLabel, "Waiting for company verification");
  assert.equal((await svc.listDonorRequests(d.user._id)).length, 0, "the donor must not see an unapproved request");

  await assert.rejects(svc.adminDecideRequest(created.id, operator, { decision: "approve" }), /Verify the company first/);

  await svc.submitCompanyKyc(c.wsId, [doc("registration.pdf")]);
  await svc.adminDecideCompanyKyc(c.wsId, operator, { decision: "approve" });
  await svc.adminDecideRequest(created.id, operator, { decision: "approve", note: "Good fit" });

  const inbox = await svc.listDonorRequests(d.user._id);
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].companyName, "globex");
  assert.equal((await svc.listDonorRequests(other.user._id)).length, 0, "a donor that was not selected sees nothing");
  await assert.rejects(svc.adminDecideRequest(created.id, operator, { decision: "reject" }), /already been decided/);
});

test("a donor's reply reaches the company only once the admin releases it", async () => {
  const d = await verifiedDonor();
  const c = await verifiedCompany("initech");
  const r = await svc.createRequest(c.wsId, c.admin, { ...REQUEST, donorIds: [String(d.profile._id)] });
  await svc.adminDecideRequest(r.id, operator, { decision: "approve" });

  await assert.rejects(svc.donorReply(d.user._id, r.id, { type: "declined" }), /short message/);
  await svc.donorReply(d.user._id, r.id, { type: "more_info", message: "Please send last year's accounts" });

  let mine = (await svc.listCompanyRequests(c.wsId)).find((x) => String(x.id) === String(r.id));
  assert.equal(mine.donors[0].replies.length, 0, "a pending reply must not reach the company");

  const inTodo = async () => (await svc.adminListRequests({ status: "todo" })).some((x) => String(x.id) === String(r.id));
  assert.ok(await inTodo(), "an approved request with a reply to check is in the admin's to-do list");

  await svc.adminDecideReply(r.id, d.profile._id, 0, { decision: "release" });
  assert.ok(!(await inTodo()), "once the reply is passed on, it leaves the to-do list");
  mine = (await svc.listCompanyRequests(c.wsId)).find((x) => String(x.id) === String(r.id));
  assert.equal(mine.donors[0].replies[0].message, "Please send last year's accounts");
  assert.ok(!JSON.stringify(mine).includes("Donor Org"), "the company still never sees the donor's name");
});

test("a withheld reply never reaches the company", async () => {
  const d = await verifiedDonor();
  const c = await verifiedCompany("umbrella");
  const r = await svc.createRequest(c.wsId, c.admin, { ...REQUEST, donorIds: [String(d.profile._id)] });
  await svc.adminDecideRequest(r.id, operator, { decision: "approve" });
  await svc.donorReply(d.user._id, r.id, { type: "interested", message: "Call me on +221 77 123" });
  await svc.adminDecideReply(r.id, d.profile._id, 0, { decision: "withhold", note: "contains a phone number" });
  const mine = (await svc.listCompanyRequests(c.wsId)).find((x) => String(x.id) === String(r.id));
  assert.equal(mine.donors[0].replies.length, 0);
});

test("automation approves requests that pass every rule and holds the rest with reasons", async () => {
  const strong = await verifiedDonor({ sectors: "Health", regions: "Mali", maxAmount: 90000 });
  const weak = await verifiedDonor({ sectors: "Housing", regions: "Kenya", maxAmount: 90000 });
  const c = await verifiedCompany("hooli");
  await svc.updateSettings({ autoApproveRequests: true, minMatchScore: 80 });
  try {
    const good = await svc.createRequest(c.wsId, c.admin, { title: "Clinic", sector: "Health", region: "Mali", amount: 20000, donorIds: [String(strong.profile._id)] });
    assert.equal(good.status, "approved");
    assert.equal((await svc.listDonorRequests(strong.user._id)).length, 1);

    const held = await svc.createRequest(c.wsId, c.admin, { title: "Clinic 2", sector: "Health", region: "Mali", amount: 20000, donorIds: [String(weak.profile._id)] });
    assert.equal(held.status, "submitted");
    const adminView = (await svc.adminListRequests({ status: "submitted" })).find((x) => String(x.id) === String(held.id));
    assert.match(adminView.automationHeldFor.join(" "), /below the 80% rule/);
    assert.equal(adminView.automationHeld[0].code, "low_fit");
    assert.equal(adminView.automationHeld[0].params.min, 80);
    const companyView = (await svc.listCompanyRequests(c.wsId)).find((x) => String(x.id) === String(held.id));
    assert.equal(companyView.statusCode, "under_review");
    assert.equal(companyView.events[0].code, "submitted");
    assert.equal(companyView.events[0].params.count, 1);
    assert.ok(!companyView.events.some((e) => e.code === "held"), "why automation held it stays with the admin");
  } finally {
    await svc.updateSettings({ autoApproveRequests: false });
  }
});

test("automatic release of replies follows the admin's setting", async () => {
  const d = await verifiedDonor();
  const c = await verifiedCompany("stark");
  const r = await svc.createRequest(c.wsId, c.admin, { ...REQUEST, donorIds: [String(d.profile._id)] });
  await svc.adminDecideRequest(r.id, operator, { decision: "approve" });
  await svc.updateSettings({ autoReleaseReplies: true });
  try {
    await svc.donorReply(d.user._id, r.id, { type: "interested" });
    const mine = (await svc.listCompanyRequests(c.wsId)).find((x) => String(x.id) === String(r.id));
    assert.equal(mine.donors[0].replies.length, 1);
  } finally {
    await svc.updateSettings({ autoReleaseReplies: false });
  }
});

test("one company cannot see another company's requests or documents", async () => {
  const d = await verifiedDonor();
  const a = await verifiedCompany("alpha");
  const b = await verifiedCompany("beta");
  const r = await svc.createRequest(a.wsId, a.admin, { ...REQUEST, donorIds: [String(d.profile._id)] }, [doc("private.pdf")]);
  assert.ok(!(await svc.listCompanyRequests(b.wsId)).some((x) => String(x.id) === String(r.id)));
  await assert.rejects(svc.companyDocumentLinks(b.wsId, r.id, r.documents[0].id), /not found/);
  assert.ok(await svc.companyDocumentLinks(a.wsId, r.id, r.documents[0].id));
});

test("a suspended donor drops out of the lists and cannot reply", async () => {
  const d = await verifiedDonor();
  const c = await verifiedCompany("wayne");
  const r = await svc.createRequest(c.wsId, c.admin, { ...REQUEST, donorIds: [String(d.profile._id)] });
  await svc.adminDecideRequest(r.id, operator, { decision: "approve" });
  await svc.adminSetDonorSuspended(d.profile._id, true);
  assert.ok(!(await svc.companyMatches(REQUEST)).some((m) => String(m.id) === String(d.profile._id)));
  await assert.rejects(svc.donorReply(d.user._id, r.id, { type: "interested" }), /must be verified/);
  await assert.rejects(svc.createRequest(c.wsId, c.admin, { ...REQUEST, donorIds: [String(d.profile._id)] }), /not available/);
});

test("each side's routes refuse the other sides", async () => {
  const d = await donor();
  const c = await company("guards");
  const owner = { userType: "owner" };
  // Company routes: workspace admins only.
  assert.equal(await runGuard(isSuperAdmin, c.admin.toObject()), true);
  assert.equal(await runGuard(isSuperAdmin, d.user.toObject()), false);
  // Admin routes: the platform operator only.
  assert.equal(await runGuard(isPlatformOwner, owner), true);
  assert.equal(await runGuard(isPlatformOwner, c.admin.toObject()), false);
  assert.equal(await runGuard(isPlatformOwner, d.user.toObject()), false);
});

test("the donor gets an email when the admin verifies them, sends them a request, or sends their KYC back", async () => {
  const d = await donor({ organisationName: "Emailed Org" });
  await svc.submitDonorKyc(d.user._id, [doc()]);
  await svc.adminDecideDonorKyc(d.profile._id, operator, { decision: "reject", note: "The registration certificate is missing." });
  assert.ok(notices.some((n) => n.to === d.email && /needs attention/.test(n.subject) && /registration certificate/.test(n.bodyText)));

  await svc.submitDonorKyc(d.user._id, [doc("certificate.pdf")]);
  await svc.adminDecideDonorKyc(d.profile._id, operator, { decision: "approve" });
  assert.ok(notices.some((n) => n.to === d.email && /verified/.test(n.subject)));

  const c = await verifiedCompany("mailco");
  const r = await svc.createRequest(c.wsId, c.admin, { ...REQUEST, title: "Fishing boats", donorIds: [String(d.profile._id)] });
  assert.ok(!notices.some((n) => /Fishing boats/.test(n.subject)), "nothing is emailed before the admin approves");
  await svc.adminDecideRequest(r.id, operator, { decision: "approve" });
  const mail = notices.find((n) => n.to === d.email && /Fishing boats/.test(n.subject));
  assert.ok(mail);
  assert.match(mail.bodyText, /AUD 25,000/);
});

test("the admin can invite a donor directly; the link sets their password and they then go through KYC", async () => {
  const usersService = require("../src/modules/users/service");
  const email = `invited${(seq += 1)}@example.com`;
  const result = await svc.adminInviteDonor(operator, {
    email, organisationName: "Invited Bank", contactName: "Moussa Ndiaye", type: "bank", sectors: "Agriculture",
  });
  assert.equal(result.emailSent, true);
  const invite = invitations.find((i) => i.to === email);
  assert.ok(invite?.token);
  assert.equal(invite.organisationName, "Invited Bank");

  const user = await User.findOne({ email });
  assert.equal(user.userType, "donor");
  assert.equal(user.isEmailVerified, false);
  const profile = await DonorProfile.findOne({ userId: user._id });
  assert.ok(profile.invitedAt);
  assert.equal(profile.kyc.status, "not_submitted");

  // Inviting again before they accept sends a fresh link; resend does too.
  await svc.adminInviteDonor(operator, { email, organisationName: "Invited Bank", contactName: "Moussa Ndiaye" });
  await svc.adminResendDonorInvite(profile._id);
  const latest = invitations.filter((i) => i.to === email).pop();
  assert.equal(await User.countDocuments({ email }), 1);

  await usersService.resetPasswordByToken({ token: latest.token, password: "Chosen123" });
  const joined = await User.findOne({ email });
  assert.equal(joined.isEmailVerified, true);
  assert.ok(await joined.isPasswordMatch("Chosen123"));
  await assert.rejects(svc.adminResendDonorInvite(profile._id), /already joined/);
  await assert.rejects(svc.adminInviteDonor(operator, { email, organisationName: "X", contactName: "Y" }), /already exists/);

  // Not visible to companies until KYC is approved, like any donor.
  const matches = await svc.companyMatches({ sector: "Agriculture" });
  assert.ok(!matches.some((m) => String(m.id) === String(profile._id)));
});

test("an invitation cannot take a company account's email", async () => {
  const c = await company("taken");
  await assert.rejects(svc.adminInviteDonor(operator, { email: c.admin.email, organisationName: "X", contactName: "Y" }), /already exists/);
  await assert.rejects(svc.adminInviteDonor(operator, { email: "not-an-email", organisationName: "X", contactName: "Y" }), /valid email/);
});
