const mongoose = require("mongoose");

const INVOICE_STATUS = ["sent", "paid"];

/**
 * A record of every invoice a workspace has emailed, so it can be reported on
 * and marked paid. The email itself is still built from the full form; this
 * keeps only what a report needs (no bank details).
 */
const invoiceSchema = new mongoose.Schema(
  {
    workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: "Workspace", required: true, index: true },
    invoiceNumber: { type: String, required: true, trim: true },
    clientName: { type: String, default: "", trim: true },
    sentTo: { type: String, default: "", trim: true, lowercase: true },
    issueDate: { type: String, default: "" },
    servicePeriod: { type: String, default: "" },
    paymentTerms: { type: String, default: "" },
    currency: { type: String, default: "", trim: true, uppercase: true },
    totalAmount: { type: Number, default: 0, min: 0 },
    items: {
      type: [{ description: String, period: String, amount: Number, _id: false }],
      default: [],
    },
    status: { type: String, enum: INVOICE_STATUS, default: "sent", index: true },
    paidAt: { type: Date, default: null },
    sentBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    sentByName: { type: String, default: "" },
  },
  { timestamps: true }
);

const Invoice = mongoose.model("Invoice", invoiceSchema);

module.exports = { Invoice, INVOICE_STATUS };
