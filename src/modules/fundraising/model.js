const mongoose = require("mongoose");

const DONOR_TYPES = ["bank", "microfinance", "private", "ngo", "foundation", "government", "other"];
const DONOR_STATUS = ["prospect", "active", "inactive"];
const NEED_STATUS = ["open", "funded", "closed"];

const amount = { type: Number, default: null, min: 0 };

/** A bank, microfinance institution, private funder, NGO and so on. */
const donorSchema = new mongoose.Schema(
  {
    workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: "Workspace", required: true, index: true },
    name: { type: String, required: true, trim: true },
    type: { type: String, enum: DONOR_TYPES, default: "other" },
    status: { type: String, enum: DONOR_STATUS, default: "prospect" },

    contactName: { type: String, default: "", trim: true },
    contactEmail: { type: String, default: "", trim: true, lowercase: true },
    contactPhone: { type: String, default: "", trim: true },
    website: { type: String, default: "", trim: true },

    // What they fund: used to match them to funding needs.
    sectors: { type: [String], default: [] },
    regions: { type: [String], default: [] },
    minAmount: amount,
    maxAmount: amount,
    currency: { type: String, default: "AUD", trim: true, uppercase: true },
    criteria: { type: String, default: "", trim: true }, // eligibility rules in their own words

    notes: { type: String, default: "", trim: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true }
);

/** Something the organisation is raising money for. */
const fundingNeedSchema = new mongoose.Schema(
  {
    workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: "Workspace", required: true, index: true },
    title: { type: String, required: true, trim: true },
    description: { type: String, default: "", trim: true },
    sector: { type: String, default: "", trim: true },
    region: { type: String, default: "", trim: true },
    amount,
    currency: { type: String, default: "AUD", trim: true, uppercase: true },
    deadline: { type: Date, default: null },
    // Empty means any kind of donor.
    donorTypes: { type: [{ type: String, enum: DONOR_TYPES }], default: [] },
    status: { type: String, enum: NEED_STATUS, default: "open" },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true }
);

const Donor = mongoose.model("Donor", donorSchema);
const FundingNeed = mongoose.model("FundingNeed", fundingNeedSchema);

module.exports = { Donor, FundingNeed, DONOR_TYPES, DONOR_STATUS, NEED_STATUS };
