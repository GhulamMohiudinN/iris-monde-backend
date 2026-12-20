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

// Excel labels in the user's language (the app is English | French).
const LABELS = {
  en: {
    businessTitle: "Iris Monde business report", moneyTitle: "Iris Monde money management report",
    period: "Period", allTime: "All time", lastDays: (n, from) => `Last ${n} days (from ${from})`,
    contracts: "Contracts", invoices: "Invoices", money: "Money management (funding requests)",
    sent: "Sent", signed: "Signed", waitingSignature: "Waiting for signature", cancelled: "Cancelled",
    signedRate: "Signed rate %", avgDays: "Average days to sign",
    paid: "Paid", unpaid: "Unpaid", currency: "Currency", invoiced: "Invoiced", outstanding: "Outstanding",
    requests: "Requests", waitingReview: "Waiting for review", approved: "Approved", rejected: "Rejected",
    donorsContacted: "Donors contacted", interestedReplies: "Interested replies", requested: "Requested",
    title: "Title", recipient: "Recipient", email: "Email", status: "Status",
    invoiceNo: "Invoice #", client: "Client", sentTo: "Sent to", amount: "Amount",
    request: "Request", submitted: "Submitted", decided: "Decided", interested: "Interested", moreInfo: "More info", declined: "Declined",
    sheetSummary: "Summary", sheetContracts: "Contracts", sheetInvoices: "Invoices", sheetMoney: "Money management",
  },
  fr: {
    businessTitle: "Rapport d'activité Iris Monde", moneyTitle: "Rapport de gestion budgétaire Iris Monde",
    period: "Période", allTime: "Depuis le début", lastDays: (n, from) => `${n} derniers jours (depuis le ${from})`,
    contracts: "Contrats", invoices: "Factures", money: "Gestion budgétaire (demandes de financement)",
    sent: "Envoyés", signed: "Signés", waitingSignature: "En attente de signature", cancelled: "Annulés",
    signedRate: "Taux de signature %", avgDays: "Délai moyen de signature (jours)",
    paid: "Payées", unpaid: "Impayées", currency: "Devise", invoiced: "Facturé", outstanding: "Reste à payer",
    requests: "Demandes", waitingReview: "En attente d'examen", approved: "Approuvées", rejected: "Refusées",
    donorsContacted: "Donateurs contactés", interestedReplies: "Réponses intéressées", requested: "Demandé",
    title: "Titre", recipient: "Destinataire", email: "E-mail", status: "Statut",
    invoiceNo: "N° de facture", client: "Client", sentTo: "Envoyée à", amount: "Montant",
    request: "Demande", submitted: "Soumise", decided: "Décision", interested: "Intéressés", moreInfo: "Plus d'infos", declined: "Refus",
    sheetSummary: "Résumé", sheetContracts: "Contrats", sheetInvoices: "Factures", sheetMoney: "Gestion budgétaire",
  },
};

// Status words people read, never the stored codes.
const STATUS_TEXT = {
  en: {
    contract: { pending: "Waiting for signature", signed: "Signed", cancelled: "Cancelled" },
    invoice: { sent: "Unpaid", paid: "Paid" },
    request: { submitted: "Waiting for review", approved: "Approved", rejected: "Rejected" },
  },
  fr: {
    contract: { pending: "En attente de signature", signed: "Signé", cancelled: "Annulé" },
    invoice: { sent: "Impayée", paid: "Payée" },
    request: { submitted: "En attente d'examen", approved: "Approuvée", rejected: "Refusée" },
  },
};

/** A valid IANA time zone such as "Australia/Sydney", or UTC. */
const safeTimeZone = (tz) => {
  if (typeof tz !== "string" || tz.length > 64) return "UTC";
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: tz });
    return tz;
  } catch {
    return "UTC";
  }
};

/** YYYY-MM-DD as the calendar date in that time zone, so Excel matches the screen. */
const dateIn = (tz) => {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  return (d) => (d ? f.format(new Date(d)) : "");
};

/** A sheet that keeps its column headings even when there are no rows yet. */
const tableSheet = (headers, rows) => XLSX.utils.aoa_to_sheet([headers, ...rows]);

const buildBusinessReportXlsx = (report, companyName = "", section = "all", { lang = "en", tz = "UTC" } = {}) => {
  const L = LABELS[lang] || LABELS.en;
  const S = STATUS_TEXT[lang] || STATUS_TEXT.en;
  const fmtDate = dateIn(safeTimeZone(tz));
  const wb = XLSX.utils.book_new();
  const { contracts, invoices, money } = report;
  const moneyOnly = section === "money";
  const header = [
    [moneyOnly ? L.moneyTitle : L.businessTitle, companyName],
    [L.period, report.days === "all" ? L.allTime : L.lastDays(report.days, fmtDate(report.since))],
    [],
  ];
  const contractSummary = [
    [L.contracts],
    [L.sent, contracts.summary.total],
    [L.signed, contracts.summary.signed],
    [L.waitingSignature, contracts.summary.pending],
    [L.cancelled, contracts.summary.cancelled],
    [L.signedRate, contracts.summary.signedRate],
    [L.avgDays, contracts.summary.avgDaysToSign ?? ""],
    [],
  ];
  const invoiceSummary = [
    [L.invoices],
    [L.sent, invoices.summary.total],
    [L.paid, invoices.summary.paid],
    [L.unpaid, invoices.summary.unpaid],
    [L.currency, L.invoiced, L.paid, L.outstanding],
    ...invoices.summary.byCurrency.map((c) => [c.currency, c.invoiced, c.paid, c.outstanding]),
    [],
  ];
  const moneySummary = [
    [L.money],
    [L.requests, money.summary.total],
    [L.waitingReview, money.summary.submitted],
    [L.approved, money.summary.approved],
    [L.rejected, money.summary.rejected],
    [L.donorsContacted, money.summary.donorsContacted],
    [L.interestedReplies, money.summary.interested],
    [L.currency, L.requested, L.approved],
    ...money.summary.byCurrency.map((c) => [c.currency, c.requested, c.approved]),
  ];
  const summary = moneyOnly ? [...header, ...moneySummary] : [...header, ...contractSummary, ...invoiceSummary, ...moneySummary];
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(summary), L.sheetSummary);
  if (!moneyOnly) XLSX.utils.book_append_sheet(
    wb,
    tableSheet(
      [L.title, L.recipient, L.email, L.status, L.sent, L.signed],
      contracts.rows.map((r) => [r.title, r.recipientName, r.recipientEmail, S.contract[r.status] || r.status, fmtDate(r.sentAt), fmtDate(r.signedAt)])
    ),
    L.sheetContracts
  );
  if (!moneyOnly) XLSX.utils.book_append_sheet(
    wb,
    tableSheet(
      [L.invoiceNo, L.client, L.sentTo, L.currency, L.amount, L.status, L.sent, L.paid],
      invoices.rows.map((r) => [r.invoiceNumber, r.clientName, r.sentTo, r.currency, r.totalAmount, S.invoice[r.status] || r.status, fmtDate(r.sentAt), fmtDate(r.paidAt)])
    ),
    L.sheetInvoices
  );
  XLSX.utils.book_append_sheet(
    wb,
    tableSheet(
      [L.request, L.amount, L.currency, L.status, L.submitted, L.decided, L.donorsContacted, L.interested, L.moreInfo, L.declined],
      money.rows.map((r) => [r.title, r.amount, r.currency, S.request[r.status] || r.status, fmtDate(r.submittedAt), fmtDate(r.decidedAt), r.donorsContacted, r.interested, r.moreInfo, r.declined])
    ),
    L.sheetMoney
  );
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
};

module.exports = { getBusinessReport, buildBusinessReportXlsx, windowStart, safeTimeZone, dateIn };
