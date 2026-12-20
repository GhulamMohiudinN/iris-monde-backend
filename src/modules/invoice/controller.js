const httpStatus = require("http-status");
const catchAsync = require("../../utils/catchAsync");
const svc        = require("./service");

const sendInvoice = catchAsync(async (req, res) => {
  const { to, invoice } = req.body;
  const result = await svc.sendInvoice({ to, invoice, actor: req.user });
  res.status(httpStatus.OK).json({ success: true, ...result });
});

const listInvoices = catchAsync(async (req, res) => {
  const invoices = await svc.listInvoices(req.user.workspaceId, { limit: req.query.limit });
  res.json({ success: true, invoices });
});

const setInvoiceStatus = catchAsync(async (req, res) => {
  const invoice = await svc.setInvoiceStatus(req.user.workspaceId, req.params.invoiceId, req.body?.status);
  res.json({ success: true, invoice });
});

module.exports = { sendInvoice, listInvoices, setInvoiceStatus };
