/**
 * Contract, Invoice and Money management reports.
 *
 * Each company sees only its own figures, money in different currencies is
 * never added together, an invoice can be marked paid, and the money report
 * never names a donor or counts a reply the admin has not passed on.
 *
 * Run with: npm run test:isolation
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const XLSX = require("xlsx");

// No real email: the invoice service builds its transport when loaded.
const nodemailer = require("nodemailer");
const sent = [];
nodemailer.createTransport = () => ({ sendMail: async (m) => { sent.push(m); return {}; } });

const invoiceSvc = require("../src/modules/invoice/service");
const reportSvc = require("../src/modules/businessReport/service");
const { Contract } = require("../src/modules/contract/model");
const { FundingRequest } = require("../src/modules/budget/model");

let mongod;
const wsA = new mongoose.Types.ObjectId();
const wsB = new mongoose.Types.ObjectId();
const actorA = { _id: new mongoose.Types.ObjectId(), name: "Awa", workspaceId: wsA };

const invoice = (n, total, currency) => ({
  invoiceNumber: `INV-${n}`, currency, totalAmount: String(total), client: { name: `Client ${n}` },
  items: [{ description: "Work", period: "Dec", amount: String(total) }],
  bank: { accountNumber: "123456789" },
});

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});

test.after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

test("a sent invoice is recorded (without bank details) and can be marked paid by its own company only", async () => {
  const r = await invoiceSvc.sendInvoice({ to: "client@example.com", invoice: invoice(1, 1000, "AUD"), actor: actorA });
  assert.ok(r.invoiceId);
  assert.equal(sent.length, 1);

  const [saved] = await invoiceSvc.listInvoices(wsA);
  assert.equal(saved.totalAmount, 1000);
  assert.equal(saved.status, "sent");
  assert.equal(JSON.stringify(saved).includes("123456789"), false);

  await assert.rejects(invoiceSvc.setInvoiceStatus(wsB, saved._id, "paid"), /Invoice not found/);
  await assert.rejects(invoiceSvc.setInvoiceStatus(wsA, saved._id, "refunded"), /sent or paid/);
  const paid = await invoiceSvc.setInvoiceStatus(wsA, saved._id, "paid");
  assert.equal(paid.status, "paid");
  assert.ok(paid.paidAt);
  assert.equal((await invoiceSvc.listInvoices(wsB)).length, 0);
});

test("the report totals each company's own contracts, invoices and funding requests", async () => {
  await invoiceSvc.sendInvoice({ to: "c@example.com", invoice: invoice(2, 500.5, "AUD"), actor: actorA });
  await invoiceSvc.sendInvoice({ to: "c@example.com", invoice: invoice(3, 200000, "XOF"), actor: actorA });
  await invoiceSvc.sendInvoice({ to: "c@example.com", invoice: invoice(4, 999, "AUD"), actor: { ...actorA, workspaceId: wsB } });

  const base = { recipientName: "R", recipientEmail: "r@example.com", ownerEmail: "o@example.com", title: "T" };
  await Contract.create({ ...base, workspaceId: wsA, signToken: "a1", status: "signed", signedAt: new Date() });
  await Contract.create({ ...base, workspaceId: wsA, signToken: "a2" });
  await Contract.create({ ...base, workspaceId: wsB, signToken: "b1" });

  const donorId = new mongoose.Types.ObjectId();
  await FundingRequest.create({
    workspaceId: wsA, title: "Boat", amount: 5000, currency: "AUD", status: "approved",
    donors: [{ donorId, sentAt: new Date(), replies: [
      { type: "interested", status: "released" },
      { type: "declined", status: "pending" }, // not passed on yet: must not count
    ] }],
  });
  await FundingRequest.create({ workspaceId: wsA, title: "Nets", amount: 300000, currency: "XOF" });
  await FundingRequest.create({ workspaceId: wsB, title: "Other", amount: 1, currency: "AUD" });

  const rep = await reportSvc.getBusinessReport(wsA, 30);
  assert.equal(rep.days, 30);

  assert.equal(rep.contracts.summary.total, 2);
  assert.equal(rep.contracts.summary.signed, 1);
  assert.equal(rep.contracts.summary.pending, 1);
  assert.equal(rep.contracts.summary.signedRate, 50);

  assert.equal(rep.invoices.summary.total, 3);
  assert.equal(rep.invoices.summary.paid, 1);
  assert.deepEqual(rep.invoices.summary.byCurrency, [
    { currency: "AUD", invoiced: 1500.5, paid: 1000, outstanding: 500.5 },
    { currency: "XOF", invoiced: 200000, paid: 0, outstanding: 200000 },
  ]);

  assert.equal(rep.money.summary.total, 2);
  assert.equal(rep.money.summary.approved, 1);
  assert.equal(rep.money.summary.submitted, 1);
  assert.equal(rep.money.summary.donorsContacted, 1);
  assert.equal(rep.money.summary.interested, 1);
  const boat = rep.money.rows.find((r) => r.title === "Boat");
  assert.equal(boat.declined, 0);
  assert.equal(JSON.stringify(rep.money).includes(String(donorId)), false);
  assert.deepEqual(rep.money.summary.byCurrency, [
    { currency: "AUD", requested: 5000, approved: 5000 },
    { currency: "XOF", requested: 300000, approved: 0 },
  ]);

  const other = await reportSvc.getBusinessReport(wsB, 30);
  assert.equal(other.contracts.summary.total, 1);
  assert.equal(other.invoices.summary.total, 1);
  assert.equal(other.money.summary.total, 1);
});

test("the Excel file has a sheet per report, and Budget management gets the money sheet only", async () => {
  const rep = await reportSvc.getBusinessReport(wsA, 30);
  const all = XLSX.read(reportSvc.buildBusinessReportXlsx(rep, "Senegal Fish Co"));
  assert.deepEqual(all.SheetNames, ["Summary", "Contracts", "Invoices", "Money management"]);
  assert.equal(XLSX.utils.sheet_to_json(all.Sheets.Invoices).length, 3);
  const money = XLSX.read(reportSvc.buildBusinessReportXlsx(rep, "Senegal Fish Co", "money"));
  assert.deepEqual(money.SheetNames, ["Summary", "Money management"]);
});

test("the Excel file speaks the user's language, shows plain statuses and their own calendar date", async () => {
  const rep = await reportSvc.getBusinessReport(wsA, 30);
  const en = XLSX.read(reportSvc.buildBusinessReportXlsx(rep, "Senegal Fish Co"));
  const enStatuses = XLSX.utils.sheet_to_json(en.Sheets.Invoices).map((r) => r.Status);
  assert.ok(enStatuses.every((s) => s === "Paid" || s === "Unpaid"), enStatuses.join());

  const fr = XLSX.read(reportSvc.buildBusinessReportXlsx(rep, "Senegal Fish Co", "all", { lang: "fr" }));
  assert.deepEqual(fr.SheetNames, ["Résumé", "Contrats", "Factures", "Gestion budgétaire"]);
  const frRow = XLSX.utils.sheet_to_json(fr.Sheets.Factures)[0];
  assert.ok(["Payée", "Impayée"].includes(frRow.Statut));

  // 23:30 UTC on 20 Dec is already 21 Dec in Sydney.
  const late = new Date("2026-12-20T23:30:00Z");
  assert.equal(reportSvc.dateIn("Australia/Sydney")(late), "2026-12-21");
  assert.equal(reportSvc.dateIn("UTC")(late), "2026-12-20");
  assert.equal(reportSvc.safeTimeZone("Not/AZone"), "UTC");
  assert.equal(reportSvc.safeTimeZone({ $ne: 1 }), "UTC");

  // A workspace with nothing yet still gets the column headings.
  const empty = await reportSvc.getBusinessReport(new mongoose.Types.ObjectId(), 30);
  const blank = XLSX.read(reportSvc.buildBusinessReportXlsx(empty, "New Co"));
  assert.equal(XLSX.utils.sheet_to_json(blank.Sheets.Invoices, { header: 1 })[0][0], "Invoice #");
});

test("an odd period falls back to 30 days", () => {
  assert.equal(reportSvc.windowStart("abc").days, 30);
  assert.equal(reportSvc.windowStart(-5).days, 30);
  assert.equal(reportSvc.windowStart(7).days, 7);
  assert.equal(reportSvc.windowStart("all").days, "all");
});
