const httpStatus = require("http-status");
const mongoose = require("mongoose");
const ApiError = require("../../utils/ApiError");
const { Donor, FundingNeed, DONOR_TYPES, DONOR_STATUS, NEED_STATUS } = require("./model");
const { matchDonors } = require("./matching");

const MAX_TEXT = 200;
const MAX_LONG_TEXT = 5000;
const MAX_LIST = 30;

const bad = (message) => new ApiError(httpStatus.BAD_REQUEST, message);

// ─── Input cleaning ───────────────────────────────────────────────────────────
// Only the fields below are ever written, so a request cannot set workspaceId,
// createdBy or anything else on a record.

const text = (value, label, max = MAX_TEXT) => {
  const s = value === undefined || value === null ? "" : String(value).trim();
  if (s.length > max) throw bad(`${label} must be ${max} characters or fewer`);
  return s;
};

// Accepts an array or a comma-separated string; trims, drops blanks and repeats.
const list = (value, label) => {
  const raw = Array.isArray(value) ? value : String(value || "").split(",");
  const seen = new Set();
  const out = [];
  for (const item of raw) {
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

const email = (value) => {
  const s = text(value, "Contact email").toLowerCase();
  if (s && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) throw bad("Contact email is not a valid email address");
  return s;
};

const date = (value) => {
  if (value === undefined || value === null || value === "") return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw bad("Deadline is not a valid date");
  return d;
};

const DONOR_FIELDS = {
  name: (v) => text(v, "Name"),
  type: (v) => oneOf(v, DONOR_TYPES, "Type"),
  status: (v) => oneOf(v, DONOR_STATUS, "Status"),
  contactName: (v) => text(v, "Contact name"),
  contactEmail: email,
  contactPhone: (v) => text(v, "Contact phone", 40),
  website: (v) => text(v, "Website"),
  sectors: (v) => list(v, "sector"),
  regions: (v) => list(v, "region"),
  minAmount: (v) => amount(v, "Minimum amount"),
  maxAmount: (v) => amount(v, "Maximum amount"),
  currency,
  criteria: (v) => text(v, "Criteria", MAX_LONG_TEXT),
  notes: (v) => text(v, "Notes", MAX_LONG_TEXT),
};

const NEED_FIELDS = {
  title: (v) => text(v, "Title"),
  description: (v) => text(v, "Description", MAX_LONG_TEXT),
  sector: (v) => text(v, "Sector", 60),
  region: (v) => text(v, "Region", 60),
  amount: (v) => amount(v, "Amount"),
  currency,
  deadline: date,
  donorTypes: (v) => list(v, "donor type").map((t) => oneOf(t, DONOR_TYPES, "Donor type")),
  status: (v) => oneOf(v, NEED_STATUS, "Status"),
};

/** The allowed fields present in the payload, cleaned. */
const clean = (payload, fields) => {
  const out = {};
  for (const [key, fn] of Object.entries(fields)) {
    if (payload && Object.prototype.hasOwnProperty.call(payload, key)) out[key] = fn(payload[key]);
  }
  return out;
};

const checkRange = (min, max) => {
  if (min !== null && min !== undefined && max !== null && max !== undefined && min > max) {
    throw bad("Minimum amount cannot be more than the maximum amount");
  }
};

const checkId = (id, label) => {
  if (!mongoose.Types.ObjectId.isValid(id)) throw new ApiError(httpStatus.NOT_FOUND, `${label} not found`);
};

const requireWorkspace = (workspaceId) => {
  if (!workspaceId) throw new ApiError(httpStatus.FORBIDDEN, "No workspace for this account");
};

// ─── Donors ───────────────────────────────────────────────────────────────────
const listDonors = async ({ workspaceId }) => {
  requireWorkspace(workspaceId);
  return Donor.find({ workspaceId }).sort({ name: 1 }).lean();
};

const createDonor = async ({ workspaceId, payload, actor }) => {
  requireWorkspace(workspaceId);
  const fields = clean(payload, DONOR_FIELDS);
  if (!fields.name) throw bad("Donor name is required");
  checkRange(fields.minAmount, fields.maxAmount);
  return Donor.create({ ...fields, workspaceId, createdBy: actor?._id });
};

const updateDonor = async ({ workspaceId, donorId, payload }) => {
  requireWorkspace(workspaceId);
  checkId(donorId, "Donor");
  const donor = await Donor.findOne({ _id: donorId, workspaceId });
  if (!donor) throw new ApiError(httpStatus.NOT_FOUND, "Donor not found");
  const fields = clean(payload, DONOR_FIELDS);
  if ("name" in fields && !fields.name) throw bad("Donor name is required");
  checkRange(
    "minAmount" in fields ? fields.minAmount : donor.minAmount,
    "maxAmount" in fields ? fields.maxAmount : donor.maxAmount
  );
  donor.set(fields);
  await donor.save();
  return donor;
};

const deleteDonor = async ({ workspaceId, donorId }) => {
  requireWorkspace(workspaceId);
  checkId(donorId, "Donor");
  const result = await Donor.deleteOne({ _id: donorId, workspaceId });
  if (!result.deletedCount) throw new ApiError(httpStatus.NOT_FOUND, "Donor not found");
  return { deleted: true };
};

// ─── Funding needs ────────────────────────────────────────────────────────────
const listNeeds = async ({ workspaceId }) => {
  requireWorkspace(workspaceId);
  return FundingNeed.find({ workspaceId }).sort({ createdAt: -1 }).lean();
};

const createNeed = async ({ workspaceId, payload, actor }) => {
  requireWorkspace(workspaceId);
  const fields = clean(payload, NEED_FIELDS);
  if (!fields.title) throw bad("Title is required");
  return FundingNeed.create({ ...fields, workspaceId, createdBy: actor?._id });
};

const updateNeed = async ({ workspaceId, needId, payload }) => {
  requireWorkspace(workspaceId);
  checkId(needId, "Funding need");
  const need = await FundingNeed.findOne({ _id: needId, workspaceId });
  if (!need) throw new ApiError(httpStatus.NOT_FOUND, "Funding need not found");
  const fields = clean(payload, NEED_FIELDS);
  if ("title" in fields && !fields.title) throw bad("Title is required");
  need.set(fields);
  await need.save();
  return need;
};

const deleteNeed = async ({ workspaceId, needId }) => {
  requireWorkspace(workspaceId);
  checkId(needId, "Funding need");
  const result = await FundingNeed.deleteOne({ _id: needId, workspaceId });
  if (!result.deletedCount) throw new ApiError(httpStatus.NOT_FOUND, "Funding need not found");
  return { deleted: true };
};

/** This workspace's donors that fit the need, best first, with the reasons. */
const matchesForNeed = async ({ workspaceId, needId }) => {
  requireWorkspace(workspaceId);
  checkId(needId, "Funding need");
  const need = await FundingNeed.findOne({ _id: needId, workspaceId }).lean();
  if (!need) throw new ApiError(httpStatus.NOT_FOUND, "Funding need not found");
  const donors = await Donor.find({ workspaceId }).lean();
  return matchDonors(need, donors);
};

module.exports = {
  listDonors,
  createDonor,
  updateDonor,
  deleteDonor,
  listNeeds,
  createNeed,
  updateNeed,
  deleteNeed,
  matchesForNeed,
};
