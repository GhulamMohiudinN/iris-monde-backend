const XLSX = require("xlsx");
const { Contract } = require("../contract/model");
const { Invoice } = require("../invoice/model");
const { FundingRequest } = require("../budget/model");

const DAY = 24 * 60 * 60 * 1000;

/** 7, 30, 90… days back from now; anything odd falls back to 30. */
const windowStart = (days) => {
  if (days === "all") return { days: "all", since: new Date(0) };
  const n = Number(days);
  const safe = Number.isFinite(n) && n >= 1 && n <= 3650 ? Math.floor(n) : 30;
  return { days: safe, since: new Date(Date.now() - safe * DAY) };
};

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** Group money by currency: amounts in different currencies are never added together. */
const byCurrency = (rows, pick) => {
  const map = new Map();
  for (const row of rows) {
    const key = row.currency || "—";
    if (!map.has(key)) map.set(key, { currency: key });
    const bucket = map.get(key);
    for (const [field, value] of Object.entries(pick(row))) bucket[field] = round2((bucket[field] || 0) + value);
  }
  return [...map.values()].sort((a, b) => a.currency.localeCompare(b.currency));
};

const contractReport = async (workspaceId, since) => {
  const contracts = await Contract.find({ workspaceId, createdAt: { $gte: since } })
    .select("title recipientName recipientEmail status createdAt signedAt")
    .sort({ createdAt: -1 })
    .lean();
  const signed = contracts.filter((c) => c.status === "signed");
  const signDays = signed
    .filter((c) => c.signedAt)
    .map((c) => Math.max(0, (new Date(c.signedAt) - new Date(c.createdAt)) / DAY));
  return {
    summary: {
      total: contracts.length,
      signed: signed.length,
      pending: contracts.filter((c) => c.status === "pending").length,
      cancelled: contracts.filter((c) => c.status === "cancelled").length,
      signedRate: contracts.length ? Math.round((signed.length / contracts.length) * 100) : 0,
      avgDaysToSign: signDays.length ? Math.round((signDays.reduce((a, b) => a + b, 0) / signDays.length) * 10) / 10 : null,
    },
    rows: contracts.map((c) => ({
      id: c._id,
      title: c.title,
      recipientName: c.recipientName,
      recipientEmail: c.recipientEmail,
      status: c.status,
      sentAt: c.createdAt,
      signedAt: c.signedAt,
    })),
  };
};

const invoiceReport = async (workspaceId, since) => {
  const invoices = await Invoice.find({ workspaceId, createdAt: { $gte: since } }).sort({ createdAt: -1 }).lean();
  return {
    summary: {
      total: invoices.length,
      paid: invoices.filter((i) => i.status === "paid").length,
      unpaid: invoices.filter((i) => i.status !== "paid").length,
      byCurrency: byCurrency(invoices, (i) => ({
        invoiced: i.totalAmount,
        paid: i.status === "paid" ? i.totalAmount : 0,
        outstanding: i.status === "paid" ? 0 : i.totalAmount,
      })),
    },
    rows: invoices.map((i) => ({
      id: i._id,
      invoiceNumber: i.invoiceNumber,
      clientName: i.clientName,
      sentTo: i.sentTo,
      currency: i.currency,
      totalAmount: i.totalAmount,
      status: i.status,
      sentAt: i.createdAt,
      paidAt: i.paidAt,
    })),
  };
};

/**
 * Funding requests as the company sees them: donors are only ever counted,
 * never named, and a reply counts only once the Iris Monde admin has passed
 * it on (released) — exactly what the company's own Budget page shows.
 */
const moneyReport = async (workspaceId, since) => {
  const requests = await FundingRequest.find({ workspaceId, createdAt: { $gte: since } })
    .select("title amount currency status createdAt decidedAt donors")
    .sort({ createdAt: -1 })
    .lean();
  const rows = requests.map((r) => {
    const sent = (r.donors || []).filter((d) => d.sentAt);
    const released = sent.flatMap((d) => (d.replies || []).filter((x) => x.status === "released"));
    return {
      id: r._id,
      title: r.title,
      amount: round2(r.amount),
      currency: r.currency,
      status: r.status,
      submittedAt: r.createdAt,
      decidedAt: r.decidedAt,
      donorsContacted: sent.length,
      interested: released.filter((x) => x.type === "interested").length,
      moreInfo: released.filter((x) => x.type === "more_info").length,
      declined: released.filter((x) => x.type === "declined").length,
    };
  });
  return {
    summary: {
      total: rows.length,
      submitted: rows.filter((r) => r.status === "submitted").length,
      approved: rows.filter((r) => r.status === "approved").length,
      rejected: rows.filter((r) => r.status === "rejected").length,
      donorsContacted: rows.reduce((a, r) => a + r.donorsContacted, 0),
      interested: rows.reduce((a, r) => a + r.interested, 0),
      byCurrency: byCurrency(rows, (r) => ({
        requested: r.amount,
        approved: r.status === "approved" ? r.amount : 0,
      })),
    },
    rows,
  };
};

const getBusinessReport = async (workspaceId, days) => {
  const { days: d, since } = windowStart(days);
  const [contracts, invoices, money] = await Promise.all([
    contractReport(workspaceId, since),
    invoiceReport(workspaceId, since),
    moneyReport(workspaceId, since),
  ]);
  return { days: d, since, contracts, invoices, money };
};

const fmtDate = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "");

/** One Excel file: a summary sheet and one sheet per report. */
const buildBusinessReportXlsx = (report, companyName = "", section = "all") => {
  const wb = XLSX.utils.book_new();
  const { contracts, invoices, money } = report;
  const moneyOnly = section === "money";
  const header = [
    [moneyOnly ? "Iris Monde money management report" : "Iris Monde business report", companyName],
    ["Period", report.days === "all" ? "All time" : `Last ${report.days} days (from ${fmtDate(report.since)})`],
    [],
  ];
  const contractSummary = [
    ["Contracts"],
    ["Sent", contracts.summary.total],
    ["Signed", contracts.summary.signed],
    ["Waiting for signature", contracts.summary.pending],
    ["Cancelled", contracts.summary.cancelled],
    ["Signed rate %", contracts.summary.signedRate],
    ["Average days to sign", contracts.summary.avgDaysToSign ?? ""],
    [],
  ];
  const invoiceSummary = [
    ["Invoices"],
    ["Sent", invoices.summary.total],
    ["Paid", invoices.summary.paid],
    ["Unpaid", invoices.summary.unpaid],
    ["Currency", "Invoiced", "Paid", "Outstanding"],
    ...invoices.summary.byCurrency.map((c) => [c.currency, c.invoiced, c.paid, c.outstanding]),
    [],
  ];
  const moneySummary = [
    ["Money management (funding requests)"],
    ["Requests", money.summary.total],
    ["Waiting for review", money.summary.submitted],
    ["Approved", money.summary.approved],
    ["Rejected", money.summary.rejected],
    ["Donors contacted", money.summary.donorsContacted],
    ["Interested replies", money.summary.interested],
    ["Currency", "Requested", "Approved"],
    ...money.summary.byCurrency.map((c) => [c.currency, c.requested, c.approved]),
  ];
  const summary = moneyOnly ? [...header, ...moneySummary] : [...header, ...contractSummary, ...invoiceSummary, ...moneySummary];
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(summary), "Summary");
  if (!moneyOnly) XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.json_to_sheet(contracts.rows.map((r) => ({
      Title: r.title, Recipient: r.recipientName, Email: r.recipientEmail, Status: r.status,
      Sent: fmtDate(r.sentAt), Signed: fmtDate(r.signedAt),
    }))),
    "Contracts"
  );
  if (!moneyOnly) XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.json_to_sheet(invoices.rows.map((r) => ({
      "Invoice #": r.invoiceNumber, Client: r.clientName, "Sent to": r.sentTo, Currency: r.currency,
      Amount: r.totalAmount, Status: r.status, Sent: fmtDate(r.sentAt), Paid: fmtDate(r.paidAt),
    }))),
    "Invoices"
  );
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.json_to_sheet(money.rows.map((r) => ({
      Request: r.title, Amount: r.amount, Currency: r.currency, Status: r.status,
      Submitted: fmtDate(r.submittedAt), Decided: fmtDate(r.decidedAt),
      "Donors contacted": r.donorsContacted, Interested: r.interested, "More info": r.moreInfo, Declined: r.declined,
    }))),
    "Money management"
  );
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
};

module.exports = { getBusinessReport, buildBusinessReportXlsx, windowStart };
