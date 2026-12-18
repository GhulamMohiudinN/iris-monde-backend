/**
 * Budget management (formerly "Fundraising")
 * ------------------------------------------
 * Three parties, one broker:
 *
 *   Company   — its responsible admin picks potential donors and sends a
 *               funding request. Sees donors only as short anonymous profiles.
 *   Donor     — a bank, microfinance institution, investor, NGO... with its own
 *               account. Onboarded only after passing KYC. Sees only requests
 *               the platform admin has approved.
 *   Admin     — the platform operator. Verifies both sides, approves every
 *               request before it reaches a donor, and releases every donor
 *               reply before it reaches the company. Can let rules do the
 *               routine approvals automatically.
 */

const mongoose = require("mongoose");

const DONOR_TYPES = ["bank", "microfinance", "investor", "private", "ngo", "foundation", "government", "other"];
const KYC_STATUS = ["not_submitted", "pending", "approved", "rejected"];
const REQUEST_STATUS = ["submitted", "approved", "rejected"];
const REPLY_TYPES = ["interested", "more_info", "declined"];
const REPLY_STATUS = ["pending", "released", "withheld"];

const { ObjectId } = mongoose.Schema.Types;
const amount = { type: Number, default: null, min: 0 };

const documentSchema = new mongoose.Schema(
  {
    fileName: { type: String, default: "" },
    fileType: { type: String, default: "" },
    fileSize: { type: Number, default: 0 },
    url: { type: String, default: "" },
    publicId: { type: String, default: "" },
    sha256: { type: String, default: "" },
    uploadedAt: { type: Date, default: Date.now },
  },
  { _id: true }
);

const kycSchema = new mongoose.Schema(
  {
    status: { type: String, enum: KYC_STATUS, default: "not_submitted" },
    documents: { type: [documentSchema], default: [] },
    note: { type: String, default: "" }, // the admin's reason, shown to the applicant
    submittedAt: { type: Date, default: null },
    reviewedAt: { type: Date, default: null },
    reviewedBy: { type: ObjectId, ref: "User", default: null },
  },
  { _id: false }
);

/** A donor or investor organisation, one per donor account. */
const donorProfileSchema = new mongoose.Schema(
  {
    userId: { type: ObjectId, ref: "User", required: true, unique: true },
    organisationName: { type: String, required: true, trim: true },
    type: { type: String, enum: DONOR_TYPES, default: "other" },
    country: { type: String, default: "", trim: true },
    website: { type: String, default: "", trim: true },
    phone: { type: String, default: "", trim: true },
    contactName: { type: String, default: "", trim: true },
    // Shown to companies in place of the name and contact details.
    about: { type: String, default: "", trim: true },
    sectors: { type: [String], default: [] },
    regions: { type: [String], default: [] },
    minAmount: amount,
    maxAmount: amount,
    currency: { type: String, default: "AUD", trim: true, uppercase: true },
    kyc: { type: kycSchema, default: () => ({}) },
    suspended: { type: Boolean, default: false },
    // Set when the admin added this donor directly instead of the donor applying.
    invitedBy: { type: ObjectId, ref: "User", default: null },
    invitedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

/** A company's own verification, one per workspace. */
const companyVerificationSchema = new mongoose.Schema(
  {
    workspaceId: { type: ObjectId, ref: "Workspace", required: true, unique: true },
    kyc: { type: kycSchema, default: () => ({}) },
  },
  { timestamps: true }
);

const replySchema = new mongoose.Schema(
  {
    type: { type: String, enum: REPLY_TYPES, required: true },
    message: { type: String, default: "", trim: true },
    at: { type: Date, default: Date.now },
    status: { type: String, enum: REPLY_STATUS, default: "pending" },
    adminNote: { type: String, default: "" },
    decidedAt: { type: Date, default: null },
  },
  { _id: false }
);

const requestDonorSchema = new mongoose.Schema(
  {
    donorId: { type: ObjectId, ref: "DonorProfile", required: true },
    score: { type: Number, default: 0 },
    // Has it reached the donor yet? Only once the admin approved the request.
    sentAt: { type: Date, default: null },
    // Every reply the donor sends; each one reaches the company only once released.
    replies: { type: [replySchema], default: [] },
  },
  { _id: false }
);

const eventSchema = new mongoose.Schema(
  {
    at: { type: Date, default: Date.now },
    text: { type: String, required: true },
    // Admin-only notes (why automation held a request, who released what).
    companyCanSee: { type: Boolean, default: true },
    // So each screen can word the entry in the reader's language; text stays
    // as the English record and for entries made before codes existed.
    code: { type: String },
    params: { type: mongoose.Schema.Types.Mixed, default: undefined },
  },
  { _id: false }
);

const fundingRequestSchema = new mongoose.Schema(
  {
    workspaceId: { type: ObjectId, ref: "Workspace", required: true, index: true },
    createdBy: { type: ObjectId, ref: "User" },
    title: { type: String, required: true, trim: true },
    description: { type: String, default: "", trim: true },
    sector: { type: String, default: "", trim: true },
    region: { type: String, default: "", trim: true },
    amount,
    currency: { type: String, default: "AUD", trim: true, uppercase: true },
    deadline: { type: Date, default: null },
    documents: { type: [documentSchema], default: [] },
    donors: { type: [requestDonorSchema], default: [] },
    status: { type: String, enum: REQUEST_STATUS, default: "submitted", index: true },
    decisionNote: { type: String, default: "" }, // the admin's message to the company
    decidedAt: { type: Date, default: null },
    decidedAutomatically: { type: Boolean, default: false },
    decidedBy: { type: ObjectId, ref: "User", default: null },
    automationHeldFor: { type: [String], default: [] }, // why the rules did not approve it
    automationHeld: { type: [mongoose.Schema.Types.Mixed], default: [] }, // the same, as { code, params }
    events: { type: [eventSchema], default: [] },
  },
  { timestamps: true }
);

/** Platform-wide automation rules, a single document. */
const budgetSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, default: "budget", unique: true },
    autoApproveRequests: { type: Boolean, default: false },
    minMatchScore: { type: Number, default: 70, min: 0, max: 100 },
    autoReleaseReplies: { type: Boolean, default: false },
  },
  { timestamps: true }
);

const DonorProfile = mongoose.model("DonorProfile", donorProfileSchema);
const CompanyVerification = mongoose.model("CompanyVerification", companyVerificationSchema);
const FundingRequest = mongoose.model("FundingRequest", fundingRequestSchema);
const BudgetSettings = mongoose.model("BudgetSettings", budgetSettingsSchema);

module.exports = {
  DonorProfile,
  CompanyVerification,
  FundingRequest,
  BudgetSettings,
  DONOR_TYPES,
  KYC_STATUS,
  REQUEST_STATUS,
  REPLY_TYPES,
};
