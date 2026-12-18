const crypto = require("crypto");
const httpStatus = require("http-status");
const mongoose = require("mongoose");
const ApiError = require("../../utils/ApiError");
const { User, Workspace } = require("../../models");
const {
  DonorProfile, CompanyVerification, FundingRequest, BudgetSettings,
  DONOR_TYPES, REPLY_TYPES,
} = require("./model");
const { scoreDonor, matchDonors } = require("./matching");
const files = require("./files");

const MAX_TEXT = 200;
const MAX_LONG_TEXT = 5000;
const MAX_LIST = 30;
const MAX_DONORS_PER_REQUEST = 20;
const VERIFY_WINDOW_MS = 24 * 60 * 60 * 1000;
const INVITE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const bad = (message) => new ApiError(httpStatus.BAD_REQUEST, message);
const notFound = (what) => new ApiError(httpStatus.NOT_FOUND, `${what} not found`);

// ─── Input cleaning ───────────────────────────────────────────────────────────
// Only the fields listed here are ever written from a request body.

const text = (value, label, max = MAX_TEXT) => {
  const s = value === undefined || value === null ? "" : String(value).trim();
  if (s.length > max) throw bad(`${label} must be ${max} characters or fewer`);
  return s;
};

// An array, a JSON array string (multipart forms) or a comma-separated string.
const rawList = (value) => {
  if (Array.isArray(value)) return value;
  const s = String(value || "").trim();
  if (s.startsWith("[")) {
    try { const parsed = JSON.parse(s); if (Array.isArray(parsed)) return parsed; } catch (_) { /* fall through */ }
  }
  return s.split(",");
};

const list = (value, label) => {
  const seen = new Set();
  const out = [];
  for (const item of rawList(value)) {
    const s = String(item || "").trim();
    if (!s || seen.has(s.toLowerCase())) continue;
    if (s.length > 60) throw bad(`Each ${label} must be 60 characters or fewer`);
    seen.add(s.toLowerCase());
    out.push(s);
  }
  if (out.length > MAX_LIST) throw bad(`List no more than ${MAX_LIST} ${label}s`);
  return out;
};

const amount = (value, label) => {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(String(value).replace(/[,\s]/g, ""));
  if (!Number.isFinite(n) || n < 0) throw bad(`${label} must be a positive number`);
  return n;
};

const oneOf = (value, allowed, label) => {
  const s = String(value || "").trim().toLowerCase();
  if (!allowed.includes(s)) throw bad(`${label} must be one of: ${allowed.join(", ")}`);
  return s;
};

const currency = (value) => {
  const s = String(value || "AUD").trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(s)) throw bad("Currency must be a 3-letter code such as AUD, USD, EUR or XOF");
  return s;
};

const date = (value) => {
  if (value === undefined || value === null || value === "") return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw bad("Deadline is not a valid date");
  return d;
};

const clean = (payload, fields) => {
  const out = {};
  for (const [key, fn] of Object.entries(fields)) {
    if (payload && Object.prototype.hasOwnProperty.call(payload, key)) out[key] = fn(payload[key]);
  }
  return out;
};

const checkRange = (min, max) => {
  if (min != null && max != null && min > max) throw bad("Minimum amount cannot be more than the maximum amount");
};

const isId = (id) => mongoose.Types.ObjectId.isValid(id);

const DONOR_PROFILE_FIELDS = {
  organisationName: (v) => text(v, "Organisation name"),
  type: (v) => oneOf(v, DONOR_TYPES, "Type"),
  country: (v) => text(v, "Country", 60),
  website: (v) => text(v, "Website"),
  phone: (v) => text(v, "Phone", 40),
  contactName: (v) => text(v, "Contact name"),
  about: (v) => text(v, "About", 1000),
  sectors: (v) => list(v, "sector"),
  regions: (v) => list(v, "region"),
  minAmount: (v) => amount(v, "Minimum amount"),
  maxAmount: (v) => amount(v, "Maximum amount"),
  currency,
};

const REQUEST_FIELDS = {
  title: (v) => text(v, "Title"),
  description: (v) => text(v, "Description", MAX_LONG_TEXT),
  sector: (v) => text(v, "Sector", 60),
  region: (v) => text(v, "Region", 60),
  amount: (v) => amount(v, "Amount"),
  currency,
  deadline: date,
};

// ─── Shared helpers ───────────────────────────────────────────────────────────
const donorRef = (id) => `DN-${String(id).slice(-6).toUpperCase()}`;
const isEligible = (p) => p?.kyc?.status === "approved" && !p.suspended;

// The matching rules read a donor's "status"; anyone not eligible is inactive.
const forMatching = (p) => ({ ...p, name: p.organisationName, status: isEligible(p) ? "active" : "inactive" });

const fitLabel = (score) => (score >= 80 ? "Strong fit" : score >= 50 ? "Good fit" : "Possible fit");

const kycView = (kyc = {}) => ({
  status: kyc.status || "not_submitted",
  note: kyc.note || "",
  submittedAt: kyc.submittedAt || null,
  reviewedAt: kyc.reviewedAt || null,
  documents: (kyc.documents || []).map(files.summary),
});

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The donor's description as a company may read it. Donors are asked not to
 * name themselves there, but some will; the name, the website, and any email,
 * web address or phone number are taken out regardless.
 */
const publicAbout = (p) => {
  let s = String(p.about || "");
  const names = [p.organisationName, p.contactName].filter((n) => n && n.trim().length >= 3);
  for (const n of names) s = s.replace(new RegExp(escapeRegExp(n.trim()), "gi"), "This organisation");
  if (p.website) {
    const host = String(p.website).replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
    if (host) s = s.replace(new RegExp(escapeRegExp(host), "gi"), "[website removed]");
  }
  return s
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, "[email removed]")
    .replace(/(?:https?:\/\/|www\.)\S+/gi, "[website removed]")
    .replace(/\+?\d[\d\s().-]{6,}\d/g, "[phone removed]");
};

/** What a company is allowed to know about a donor: no name, no contact. */
const briefDonor = (p, score = null) => ({
  id: p._id,
  ref: donorRef(p._id),
  type: p.type,
  country: p.country,
  about: publicAbout(p),
  sectors: p.sectors,
  regions: p.regions,
  minAmount: p.minAmount,
  maxAmount: p.maxAmount,
  currency: p.currency,
  ...(score === null ? {} : { score, fit: fitLabel(score) }),
});

async function getSettings() {
  return BudgetSettings.findOneAndUpdate(
    { key: "budget" },
    { $setOnInsert: { key: "budget" } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  ).lean();
}

async function companyKyc(workspaceId) {
  const v = await CompanyVerification.findOne({ workspaceId }).lean();
  return v?.kyc || { status: "not_submitted", documents: [] };
}

// Notifications are in-app only, as agreed; a failure never blocks the action.
async function tellCompany(workspaceId, title, message) {
  try {
    const { notifyWorkspaceAdmins } = require("../notification/service");
    await notifyWorkspaceAdmins({ workspaceId, type: "budget_update", title, message, link: "/budget-management" });
  } catch (err) {
    console.error(`[budget] could not notify company: ${err.message}`);
  }
}

/**
 * Emails donors about something the admin did. Each one is sent on its own and a
 * failure is only logged: the decision is already saved and shows in the donor area.
 */
async function emailDonors(profiles, build) {
  const emailService = require("../../services/email.service");
  const users = await User.find({ _id: { $in: profiles.map((p) => p.userId) } }).select("email").lean();
  const emailOf = new Map(users.map((u) => [String(u._id), u.email]));
  await Promise.all(profiles.map(async (p) => {
    const to = emailOf.get(String(p.userId));
    if (!to) return;
    try {
      await emailService.sendDonorNotice({ to, ...build(p) });
    } catch (err) {
      console.error(`[budget] could not email donor ${donorRef(p._id)}: ${err.message}`);
    }
  }));
}

const money = (value, cur) => (value == null ? "" : `${cur || ""} ${Number(value).toLocaleString("en-AU")}`.trim());

const addEvent = (request, text, companyCanSee = true, code = undefined, params = undefined) => {
  request.events.push({ at: new Date(), text, companyCanSee, code, params });
};

// ─── Automation ───────────────────────────────────────────────────────────────
/**
 * Approves a request on its own when every rule passes and the admin has
 * switched automatic approval on. Otherwise records why it was held, so the
 * admin sees exactly what is left to check. Saves the request either way.
 */
async function runAutomation(request) {
  const settings = await getSettings();
  if (request.status !== "submitted") return request;
  if (!settings.autoApproveRequests) {
    request.automationHeldFor = [];
    request.automationHeld = [];
    await request.save();
    return request;
  }

  const reasons = [];
  const held = [];
  const hold = (text, code, params = {}) => { reasons.push(text); held.push({ code, params }); };
  const kyc = await companyKyc(request.workspaceId);
  if (kyc.status !== "approved") hold("The company is not verified yet", "company_not_verified");
  if (!request.donors.length) hold("No donors selected", "no_donors");

  const profiles = await DonorProfile.find({ _id: { $in: request.donors.map((d) => d.donorId) } }).lean();
  const byId = new Map(profiles.map((p) => [String(p._id), p]));
  for (const d of request.donors) {
    const p = byId.get(String(d.donorId));
    const ref = donorRef(d.donorId);
    if (!p || !isEligible(p)) hold(`${ref} is no longer eligible`, "donor_not_eligible", { ref });
    else if (d.score < settings.minMatchScore) {
      hold(`${ref} fits ${d.score}%, below the ${settings.minMatchScore}% rule`, "low_fit", { ref, score: d.score, min: settings.minMatchScore });
    }
  }

  if (reasons.length) {
    request.automationHeldFor = reasons;
    request.automationHeld = held;
    addEvent(request, `Held for manual review: ${reasons.join("; ")}`, false, "held", { reasons: held });
    await request.save();
    return request;
  }

  return approveRequest(request, { note: "", automatic: true });
}

async function approveRequest(request, { note, automatic, actorId = null }) {
  const now = new Date();
  request.status = "approved";
  request.decisionNote = note || "";
  request.decidedAt = now;
  request.decidedAutomatically = !!automatic;
  request.automationHeldFor = [];
  request.automationHeld = [];
  request.donors.forEach((d) => { d.sentAt = now; });
  addEvent(request, automatic
    ? `Approved automatically and sent to ${request.donors.length} donor(s)`
    : `Approved by the admin and sent to ${request.donors.length} donor(s)`,
  true, automatic ? "approved_auto" : "approved", { count: request.donors.length });
  if (actorId) request.decidedBy = actorId;
  await request.save();
  await tellCompany(request.workspaceId, "Funding request approved", `"${request.title}" was approved and sent to the selected donors.`);

  const profiles = await DonorProfile.find({ _id: { $in: request.donors.map((d) => d.donorId) } }).lean();
  const amountText = money(request.amount, request.currency);
  await emailDonors(profiles, (p) => ({
    subject: `New funding request: ${request.title} — Iris Monde`,
    title: "You have a new funding request",
    bodyText: `Hello ${p.contactName || p.organisationName}, a verified company has sent ${p.organisationName} a funding request through Iris Monde: "${request.title}"${amountText ? ` (${amountText})` : ""}. Sign in to your donor area to read it, open the documents and reply.`,
  }));
  return request;
}

// ─── Settings (admin) ─────────────────────────────────────────────────────────
async function updateSettings(payload = {}) {
  const set = {};
  if ("autoApproveRequests" in payload) set.autoApproveRequests = payload.autoApproveRequests === true || payload.autoApproveRequests === "true";
  if ("autoReleaseReplies" in payload) set.autoReleaseReplies = payload.autoReleaseReplies === true || payload.autoReleaseReplies === "true";
  if ("minMatchScore" in payload) {
    const n = Number(payload.minMatchScore);
    if (!Number.isFinite(n) || n < 0 || n > 100) throw bad("The minimum fit must be between 0 and 100");
    set.minMatchScore = Math.round(n);
  }
  const settings = await BudgetSettings.findOneAndUpdate({ key: "budget" }, { $set: set }, { upsert: true, new: true, setDefaultsOnInsert: true }).lean();

  // Switching automatic approval on applies the rules to what is already waiting.
  if (set.autoApproveRequests) {
    const waiting = await FundingRequest.find({ status: "submitted" });
    for (const r of waiting) await runAutomation(r);
  }
  return settings;
}

// ─── Donor side ───────────────────────────────────────────────────────────────
async function signupDonor(payload = {}) {
  const { generateUniqueUsername } = require("../users/service");
  const emailService = require("../../services/email.service");

  const email = text(payload.email, "Email").toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad("Enter a valid email address");
  const password = String(payload.password || "");
  if (password.length < 8 || !/\d/.test(password) || !/[a-zA-Z]/.test(password)) {
    throw bad("Password must be at least 8 characters and include a letter and a number");
  }
  const profile = clean(payload, DONOR_PROFILE_FIELDS);
  if (!profile.organisationName) throw bad("Organisation name is required");
  if (!profile.contactName) throw bad("Contact name is required");
  checkRange(profile.minAmount, profile.maxAmount);

  const token = crypto.randomBytes(32).toString("hex");
  const expiry = new Date(Date.now() + VERIFY_WINDOW_MS);

  let user = await User.findOne({ email });
  if (user) {
    // Only an unfinished donor sign-up may be resumed; any other account keeps its email.
    if (user.userType !== "donor" || user.isEmailVerified) {
      throw bad("An account with this email already exists. Please sign in instead.");
    }
    user.name = profile.contactName;
    user.password = password;
    user.resetToken = token;
    user.resetTokenExpiry = expiry;
    await user.save();
    await DonorProfile.updateOne({ userId: user._id }, { $set: profile }, { upsert: true });
  } else {
    user = await User.create({
      name: profile.contactName,
      email,
      username: await generateUniqueUsername(profile.contactName),
      password,
      userType: "donor",
      role: "viewer",
      isEmailVerified: false,
      resetToken: token,
      resetTokenExpiry: expiry,
    });
    await DonorProfile.create({ ...profile, userId: user._id });
  }

  let emailSent = true;
  try {
    await emailService.sendDonorVerificationEmail(email, token);
  } catch (err) {
    emailSent = false;
    console.error(`[budget] donor verification email failed: ${err.message}`);
  }
  return { email, emailSent };
}

async function donorProfileFor(userId) {
  const p = await DonorProfile.findOne({ userId });
  if (!p) throw notFound("Donor profile");
  return p;
}

const donorSelfView = (p) => {
  const o = p.toObject ? p.toObject() : p;
  return {
    ...o,
    ref: donorRef(o._id),
    eligible: isEligible(o),
    kyc: kycView(o.kyc),
  };
};

async function getDonorMe(userId) {
  return donorSelfView(await donorProfileFor(userId));
}

async function updateDonorMe(userId, payload) {
  const p = await donorProfileFor(userId);
  const fields = clean(payload, DONOR_PROFILE_FIELDS);
  if ("organisationName" in fields && !fields.organisationName) throw bad("Organisation name is required");
  checkRange("minAmount" in fields ? fields.minAmount : p.minAmount, "maxAmount" in fields ? fields.maxAmount : p.maxAmount);
  p.set(fields);
  await p.save();
  return donorSelfView(p);
}

async function submitKyc(kyc, uploaded) {
  if (!uploaded?.length) throw bad("Attach at least one document");
  if (kyc.status === "approved") throw bad("Already verified");
  kyc.documents.push(...(await files.storeFiles(uploaded)));
  kyc.status = "pending";
  kyc.submittedAt = new Date();
  kyc.note = "";
}

async function submitDonorKyc(userId, uploaded) {
  const p = await donorProfileFor(userId);
  await submitKyc(p.kyc, uploaded);
  await p.save();
  return donorSelfView(p);
}

const donorRequestView = (r, donorId, companyName) => {
  const mine = r.donors.find((d) => String(d.donorId) === String(donorId));
  return {
    id: r._id,
    companyName,
    title: r.title,
    description: r.description,
    sector: r.sector,
    region: r.region,
    amount: r.amount,
    currency: r.currency,
    deadline: r.deadline,
    documents: r.documents.map(files.summary),
    sentAt: mine?.sentAt,
    replies: (mine?.replies || []).map((x) => ({ type: x.type, message: x.message, at: x.at, status: x.status })),
  };
};

async function eligibleDonorFor(userId) {
  const p = await donorProfileFor(userId);
  if (!isEligible(p)) throw new ApiError(httpStatus.FORBIDDEN, "Your organisation must be verified before it can see requests");
  return p;
}

async function listDonorRequests(userId) {
  const p = await donorProfileFor(userId);
  if (!isEligible(p)) return [];
  const requests = await FundingRequest.find({
    status: "approved",
    donors: { $elemMatch: { donorId: p._id, sentAt: { $ne: null } } },
  }).sort({ decidedAt: -1 }).lean();
  const names = await companyNames(requests.map((r) => r.workspaceId));
  return requests.map((r) => donorRequestView(r, p._id, names.get(String(r.workspaceId))));
}

async function requestSentTo(p, requestId) {
  if (!isId(requestId)) throw notFound("Request");
  const r = await FundingRequest.findOne({
    _id: requestId,
    status: "approved",
    donors: { $elemMatch: { donorId: p._id, sentAt: { $ne: null } } },
  });
  if (!r) throw notFound("Request");
  return r;
}

async function donorReply(userId, requestId, payload = {}) {
  const p = await eligibleDonorFor(userId);
  const r = await requestSentTo(p, requestId);
  const type = oneOf(payload.type, REPLY_TYPES, "Reply");
  const message = text(payload.message, "Message", MAX_LONG_TEXT);
  if (type !== "interested" && !message) throw bad("Add a short message with your reply");

  const entry = r.donors.find((d) => String(d.donorId) === String(p._id));
  entry.replies = entry.replies || [];
  entry.replies.push({ type, message, at: new Date(), status: "pending" });
  addEvent(r, `${donorRef(p._id)} replied (${type.replace("_", " ")}), waiting for the admin`, false, "donor_replied_pending", { ref: donorRef(p._id), type });

  const settings = await getSettings();
  if (settings.autoReleaseReplies) {
    const reply = entry.replies[entry.replies.length - 1];
    reply.status = "released";
    reply.decidedAt = new Date();
    addEvent(r, `A donor replied: ${replyLabel(type)}`, true, "donor_replied", { type });
  }
  await r.save();
  if (settings.autoReleaseReplies) {
    await tellCompany(r.workspaceId, "A donor replied", `A donor replied to "${r.title}": ${replyLabel(type)}.`);
  }
  return donorRequestView(r.toObject(), p._id, (await companyNames([r.workspaceId])).get(String(r.workspaceId)));
}

const replyLabel = (type) => ({ interested: "Interested", more_info: "Needs more information", declined: "Declined" }[type] || type);

async function donorDocumentLinks(userId, requestId, docId) {
  const p = await eligibleDonorFor(userId);
  const r = await requestSentTo(p, requestId);
  const d = r.documents.id(docId);
  if (!d) throw notFound("Document");
  return files.links(d);
}

// ─── Company side ─────────────────────────────────────────────────────────────
async function companyNames(workspaceIds) {
  const ws = await Workspace.find({ _id: { $in: workspaceIds } }).select("companyName userName").lean();
  return new Map(ws.map((w) => [String(w._id), w.companyName || w.userName || "Company"]));
}

async function getCompanyVerification(workspaceId) {
  return kycView(await companyKyc(workspaceId));
}

async function submitCompanyKyc(workspaceId, uploaded) {
  let v = await CompanyVerification.findOne({ workspaceId });
  if (!v) v = new CompanyVerification({ workspaceId });
  await submitKyc(v.kyc, uploaded);
  await v.save();
  return kycView(v.kyc);
}

async function eligibleDonors() {
  return DonorProfile.find({ "kyc.status": "approved", suspended: false }).lean();
}

/** Potential donors for the company to choose from, as anonymous profiles. */
async function companyMatches(criteria = {}) {
  const need = {
    sector: text(criteria.sector, "Sector", 60),
    region: text(criteria.region, "Region", 60),
    amount: amount(criteria.amount, "Amount"),
    currency: currency(criteria.currency),
    donorTypes: list(criteria.donorTypes, "donor type").map((t) => oneOf(t, DONOR_TYPES, "Donor type")),
  };
  const donors = await eligibleDonors();
  return matchDonors(need, donors.map(forMatching)).map((m) => briefDonor(m.donor, m.score));
}

const companyStatusCode = (r, kycStatus) => {
  if (r.status === "approved") return "sent";
  if (r.status === "rejected") return "not_approved";
  if (kycStatus !== "approved") return "waiting_company_kyc";
  return "under_review";
};
const COMPANY_STATUS = {
  sent: "Sent to donors", not_approved: "Not approved",
  waiting_company_kyc: "Waiting for company verification", under_review: "Under review",
};
const companyStatus = (r, kycStatus) => COMPANY_STATUS[companyStatusCode(r, kycStatus)];

const companyRequestView = (r, profiles, kycStatus) => ({
  id: r._id,
  title: r.title,
  description: r.description,
  sector: r.sector,
  region: r.region,
  amount: r.amount,
  currency: r.currency,
  deadline: r.deadline,
  status: r.status,
  statusLabel: companyStatus(r, kycStatus),
  statusCode: companyStatusCode(r, kycStatus),
  decisionNote: r.decisionNote,
  decidedAt: r.decidedAt,
  createdAt: r.createdAt,
  documents: (r.documents || []).map(files.summary),
  donors: r.donors.map((d) => {
    const p = profiles.get(String(d.donorId));
    return {
      ref: donorRef(d.donorId),
      type: p?.type || "",
      sent: !!d.sentAt,
      // Only what the admin has released ever reaches the company.
      replies: (d.replies || []).filter((x) => x.status === "released").map((x) => ({ type: x.type, message: x.message, at: x.at })),
    };
  }),
  events: (r.events || []).filter((e) => e.companyCanSee).map((e) => ({ at: e.at, text: e.text, code: e.code, params: e.params })),
});

async function profilesById(requests) {
  const ids = [...new Set(requests.flatMap((r) => r.donors.map((d) => String(d.donorId))))];
  const ps = await DonorProfile.find({ _id: { $in: ids } }).lean();
  return new Map(ps.map((p) => [String(p._id), p]));
}

async function listCompanyRequests(workspaceId) {
  const requests = await FundingRequest.find({ workspaceId }).sort({ createdAt: -1 }).lean();
  const profiles = await profilesById(requests);
  const kyc = await companyKyc(workspaceId);
  return requests.map((r) => companyRequestView(r, profiles, kyc.status));
}

async function createRequest(workspaceId, actor, payload = {}, uploaded = []) {
  if (!workspaceId) throw new ApiError(httpStatus.FORBIDDEN, "No workspace for this account");
  const fields = clean(payload, REQUEST_FIELDS);
  if (!fields.title) throw bad("Title is required");

  const donorIds = [...new Set(rawList(payload.donorIds).map((x) => String(x).trim()).filter(Boolean))];
  if (!donorIds.length) throw bad("Select at least one potential donor");
  if (donorIds.length > MAX_DONORS_PER_REQUEST) throw bad(`Select no more than ${MAX_DONORS_PER_REQUEST} donors`);
  if (!donorIds.every(isId)) throw bad("One of the selected donors is not available");

  const profiles = await DonorProfile.find({ _id: { $in: donorIds } }).lean();
  if (profiles.length !== donorIds.length || !profiles.every(isEligible)) {
    throw bad("One of the selected donors is not available any more. Refresh the list and try again.");
  }

  const need = { ...fields };
  const request = new FundingRequest({
    ...fields,
    workspaceId,
    createdBy: actor?._id,
    documents: await files.storeFiles(uploaded),
    donors: profiles.map((p) => ({ donorId: p._id, score: scoreDonor(need, forMatching(p))?.score || 0 })),
  });
  addEvent(request, `Request submitted to the admin for review (${profiles.length} donor(s) selected)`, true, "submitted", { count: profiles.length });
  const kyc = await companyKyc(workspaceId);
  if (kyc.status !== "approved") addEvent(request, "Your company must be verified before the admin can approve this request", true, "needs_company_kyc");
  return runAutomation(request).then((r) => companyRequestView(r.toObject(), new Map(profiles.map((p) => [String(p._id), p])), kyc.status));
}

async function companyDocumentLinks(workspaceId, requestId, docId) {
  if (!isId(requestId)) throw notFound("Request");
  const r = await FundingRequest.findOne({ _id: requestId, workspaceId });
  if (!r) throw notFound("Request");
  const d = r.documents.id(docId);
  if (!d) throw notFound("Document");
  return files.links(d);
}

async function companyKycDocumentLinks(workspaceId, docId) {
  const v = await CompanyVerification.findOne({ workspaceId });
  const d = v?.kyc?.documents?.id(docId);
  if (!d) throw notFound("Document");
  return files.links(d);
}

async function donorKycDocumentLinks(userId, docId) {
  const p = await donorProfileFor(userId);
  const d = p.kyc.documents.id(docId);
  if (!d) throw notFound("Document");
  return files.links(d);
}

// ─── Admin side ───────────────────────────────────────────────────────────────
async function adminOverview() {
  const [requests, donorKyc, companyKycCount, replies, settings] = await Promise.all([
    FundingRequest.countDocuments({ status: "submitted" }),
    DonorProfile.countDocuments({ "kyc.status": "pending" }),
    CompanyVerification.countDocuments({ "kyc.status": "pending" }),
    FundingRequest.countDocuments({ "donors.replies.status": "pending" }),
    getSettings(),
  ]);
  return { requestsToReview: requests, donorsToVerify: donorKyc, companiesToVerify: companyKycCount, repliesToCheck: replies, settings };
}

const adminDonorView = (p, email) => ({
  ...p,
  ref: donorRef(p._id),
  email,
  eligible: isEligible(p),
  kyc: kycView(p.kyc),
});

async function adminListRequests({ status } = {}) {
  // "todo": everything the admin still has to act on, a new request or a donor reply to pass on.
  const filter = status === "todo"
    ? { $or: [{ status: "submitted" }, { "donors.replies.status": "pending" }] }
    : status && ["submitted", "approved", "rejected"].includes(status) ? { status } : {};
  const requests = await FundingRequest.find(filter).sort({ createdAt: -1 }).limit(200).lean();
  const profiles = await profilesById(requests);
  const names = await companyNames(requests.map((r) => r.workspaceId));
  const verifications = await CompanyVerification.find({ workspaceId: { $in: requests.map((r) => r.workspaceId) } }).lean();
  const kycBy = new Map(verifications.map((v) => [String(v.workspaceId), v.kyc?.status || "not_submitted"]));

  return requests.map((r) => ({
    ...r,
    id: r._id,
    companyName: names.get(String(r.workspaceId)) || "Company",
    companyKyc: kycBy.get(String(r.workspaceId)) || "not_submitted",
    documents: (r.documents || []).map(files.summary),
    donors: r.donors.map((d) => {
      const p = profiles.get(String(d.donorId));
      return {
        donorId: d.donorId,
        ref: donorRef(d.donorId),
        name: p?.organisationName || "(removed)",
        type: p?.type || "",
        eligible: p ? isEligible(p) : false,
        score: d.score,
        sentAt: d.sentAt,
        replies: (d.replies || []).map((x, index) => ({ ...x, index })),
      };
    }),
  }));
}

async function requestById(id) {
  if (!isId(id)) throw notFound("Request");
  const r = await FundingRequest.findById(id);
  if (!r) throw notFound("Request");
  return r;
}

/** Every eligible donor scored against the request, names included (admin only). */
async function adminRequestMatches(id) {
  const r = await requestById(id);
  const donors = await eligibleDonors();
  return matchDonors(r.toObject(), donors.map(forMatching)).map((m) => ({
    donorId: m.donor._id,
    ref: donorRef(m.donor._id),
    name: m.donor.organisationName,
    type: m.donor.type,
    score: m.score,
    reasons: m.reasons,
  }));
}

async function adminDecideRequest(id, actor, payload = {}) {
  const r = await requestById(id);
  if (r.status !== "submitted") throw bad("This request has already been decided");
  const decision = oneOf(payload.decision, ["approve", "reject"], "Decision");
  const note = text(payload.note, "Note", MAX_LONG_TEXT);

  if (decision === "reject") {
    r.status = "rejected";
    r.decisionNote = note;
    r.decidedAt = new Date();
    r.automationHeldFor = [];
    r.automationHeld = [];
    addEvent(r, note ? `Not approved by the admin: ${note}` : "Not approved by the admin", true, "rejected", { note: note || "" });
    await r.save();
    await tellCompany(r.workspaceId, "Funding request not approved", `"${r.title}" was not approved.${note ? ` ${note}` : ""}`);
    return r;
  }

  const kyc = await companyKyc(r.workspaceId);
  if (kyc.status !== "approved") throw bad("Verify the company first: its KYC is not approved yet");

  // The admin may change which donors receive it.
  if (payload.donorIds !== undefined) {
    const ids = [...new Set(rawList(payload.donorIds).map(String).filter(Boolean))];
    if (!ids.length) throw bad("Select at least one donor");
    if (!ids.every(isId)) throw bad("One of the donors is not available");
    const profiles = await DonorProfile.find({ _id: { $in: ids } }).lean();
    if (profiles.length !== ids.length || !profiles.every(isEligible)) throw bad("One of the donors is not eligible");
    r.donors = profiles.map((p) => ({ donorId: p._id, score: scoreDonor(r.toObject(), forMatching(p))?.score || 0 }));
  } else {
    const profiles = await DonorProfile.find({ _id: { $in: r.donors.map((d) => d.donorId) } }).lean();
    if (profiles.length !== r.donors.length || !profiles.every(isEligible)) {
      throw bad("One of the selected donors is no longer eligible. Change the donors before approving.");
    }
  }
  return approveRequest(r, { note, automatic: false, actorId: actor?._id });
}

async function adminDecideReply(id, donorId, index, payload = {}) {
  const r = await requestById(id);
  const entry = r.donors.find((d) => String(d.donorId) === String(donorId));
  const reply = entry?.replies?.[Number(index)];
  if (!reply) throw notFound("Reply");
  if (reply.status !== "pending") throw bad("This reply has already been handled");
  const decision = oneOf(payload.decision, ["release", "withhold"], "Decision");

  reply.status = decision === "release" ? "released" : "withheld";
  reply.adminNote = text(payload.note, "Note", MAX_LONG_TEXT);
  reply.decidedAt = new Date();
  if (decision === "release") addEvent(r, `A donor replied: ${replyLabel(reply.type)}`, true, "donor_replied", { type: reply.type });
  else addEvent(r, `Reply from ${donorRef(donorId)} withheld by the admin`, false, "reply_withheld", { ref: donorRef(donorId) });
  await r.save();
  if (decision === "release") {
    await tellCompany(r.workspaceId, "A donor replied", `A donor replied to "${r.title}": ${replyLabel(reply.type)}.`);
  }
  return r;
}

async function adminListDonors() {
  const ps = await DonorProfile.find({}).sort({ createdAt: -1 }).lean();
  const users = await User.find({ _id: { $in: ps.map((p) => p.userId) } }).select("email isEmailVerified").lean();
  const byId = new Map(users.map((u) => [String(u._id), u]));
  return ps.map((p) => ({ ...adminDonorView(p, byId.get(String(p.userId))?.email || ""), emailVerified: !!byId.get(String(p.userId))?.isEmailVerified }));
}

async function donorById(id) {
  if (!isId(id)) throw notFound("Donor");
  const p = await DonorProfile.findById(id);
  if (!p) throw notFound("Donor");
  return p;
}

const decideKyc = (kyc, actor, payload) => {
  const decision = oneOf(payload.decision, ["approve", "reject"], "Decision");
  const note = text(payload.note, "Note", 1000);
  if (decision === "reject" && !note) throw bad("Say what is missing, so they can fix it");
  if (kyc.status === "not_submitted") throw bad("Nothing has been submitted yet");
  kyc.status = decision === "approve" ? "approved" : "rejected";
  kyc.note = note;
  kyc.reviewedAt = new Date();
  kyc.reviewedBy = actor?._id || null;
  return decision;
};

async function adminDecideDonorKyc(id, actor, payload = {}) {
  const p = await donorById(id);
  const decision = decideKyc(p.kyc, actor, payload);
  await p.save();
  await emailDonors([p], () => (decision === "approve"
    ? {
      subject: "Your organisation is verified — Iris Monde",
      title: "Your organisation is verified",
      bodyText: `Good news: ${p.organisationName} has been verified on Iris Monde. Companies can now select you, and every funding request the admin approves for you will arrive in your donor area. We will email you each time.`,
    }
    : {
      subject: "Your verification needs attention — Iris Monde",
      title: "Your verification needs attention",
      bodyText: `The verification of ${p.organisationName} was not approved yet. What is needed: ${p.kyc.note} Sign in to your donor area to upload the missing documents.`,
    }));
  return p;
}

/**
 * The admin adds a donor or investor directly, without them applying first.
 * They get an email to set their password, then upload their KYC like anyone else.
 * Inviting again someone who has not accepted yet sends a fresh link.
 */
async function adminInviteDonor(actor, payload = {}) {
  const { generateUniqueUsername } = require("../users/service");

  const email = text(payload.email, "Email").toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad("Enter a valid email address");
  const profile = clean(payload, DONOR_PROFILE_FIELDS);
  if (!profile.organisationName) throw bad("Organisation name is required");
  if (!profile.contactName) throw bad("Contact name is required");
  checkRange(profile.minAmount, profile.maxAmount);

  let user = await User.findOne({ email });
  if (user && (user.userType !== "donor" || user.isEmailVerified)) {
    throw bad("An account with this email already exists.");
  }
  if (!user) {
    user = await User.create({
      name: profile.contactName,
      email,
      username: await generateUniqueUsername(profile.contactName),
      // Nobody knows this one; the donor chooses their own from the email link.
      password: `${crypto.randomBytes(24).toString("hex")}A1`,
      userType: "donor",
      role: "viewer",
      isEmailVerified: false,
    });
  } else {
    user.name = profile.contactName;
  }
  const p = await DonorProfile.findOneAndUpdate(
    { userId: user._id },
    { $set: { ...profile, invitedBy: actor?._id || null } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  return sendDonorInvite(user, p);
}

async function sendDonorInvite(user, p) {
  const emailService = require("../../services/email.service");
  const token = crypto.randomBytes(32).toString("hex");
  user.resetToken = token;
  user.resetTokenExpiry = new Date(Date.now() + INVITE_WINDOW_MS);
  await user.save();
  try {
    await emailService.sendDonorInvitation({ to: user.email, contactName: p.contactName, organisationName: p.organisationName, token });
  } catch (err) {
    console.error(`[budget] donor invitation email failed: ${err.message}`);
    return { email: user.email, organisationName: p.organisationName, emailSent: false };
  }
  p.invitedAt = new Date();
  await p.save();
  return { email: user.email, organisationName: p.organisationName, emailSent: true };
}

async function adminResendDonorInvite(id) {
  const p = await donorById(id);
  const user = await User.findById(p.userId);
  if (!user) throw notFound("Donor");
  if (user.isEmailVerified) throw bad(`${p.organisationName} has already joined.`);
  return sendDonorInvite(user, p);
}

async function adminSetDonorSuspended(id, suspended) {
  const p = await donorById(id);
  p.suspended = !!suspended;
  await p.save();
  return p;
}

async function adminListCompanies() {
  const ws = await Workspace.find({}).select("companyName userName createdAt").sort({ createdAt: -1 }).lean();
  const vs = await CompanyVerification.find({ workspaceId: { $in: ws.map((w) => w._id) } }).lean();
  const byWs = new Map(vs.map((v) => [String(v.workspaceId), v]));
  return ws.map((w) => ({
    workspaceId: w._id,
    companyName: w.companyName || w.userName,
    kyc: kycView(byWs.get(String(w._id))?.kyc),
  }));
}

async function adminDecideCompanyKyc(workspaceId, actor, payload = {}) {
  if (!isId(workspaceId)) throw notFound("Company");
  const v = await CompanyVerification.findOne({ workspaceId });
  if (!v) throw bad("Nothing has been submitted yet");
  const decision = decideKyc(v.kyc, actor, payload);
  await v.save();
  await tellCompany(workspaceId,
    decision === "approve" ? "Company verified" : "Company verification needs attention",
    decision === "approve" ? "Your company is verified for Budget management." : `Your verification was not approved: ${v.kyc.note}`);

  // Requests that were only waiting for this can now go through the rules.
  if (decision === "approve") {
    const waiting = await FundingRequest.find({ workspaceId, status: "submitted" });
    for (const r of waiting) await runAutomation(r);
  }
  return kycView(v.kyc);
}

async function adminDocumentLinks(kind, id, docId) {
  if (!isId(id)) throw notFound("Document");
  let d = null;
  if (kind === "request") d = (await FundingRequest.findById(id))?.documents?.id(docId);
  else if (kind === "donor") d = (await DonorProfile.findById(id))?.kyc?.documents?.id(docId);
  else if (kind === "company") d = (await CompanyVerification.findOne({ workspaceId: id }))?.kyc?.documents?.id(docId);
  if (!d) throw notFound("Document");
  return files.links(d);
}

module.exports = {
  // settings / automation
  getSettings, updateSettings, runAutomation,
  // donor
  signupDonor, getDonorMe, updateDonorMe, submitDonorKyc, listDonorRequests, donorReply,
  donorDocumentLinks, donorKycDocumentLinks,
  // company
  getCompanyVerification, submitCompanyKyc, companyMatches, listCompanyRequests, createRequest,
  companyDocumentLinks, companyKycDocumentLinks,
  // admin
  adminOverview, adminListRequests, adminRequestMatches, adminDecideRequest, adminDecideReply,
  adminListDonors, adminDecideDonorKyc, adminInviteDonor, adminResendDonorInvite, adminSetDonorSuspended, adminListCompanies, adminDecideCompanyKyc,
  adminDocumentLinks,
  // for tests
  donorRef, publicAbout,
};
