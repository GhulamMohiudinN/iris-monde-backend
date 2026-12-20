const catchAsync = require("../../utils/catchAsync");
const svc = require("./service");

const getReport = catchAsync(async (req, res) => {
  const report = await svc.getBusinessReport(req.user.workspaceId, req.query.days);
  res.json({ success: true, ...report });
});

const exportReport = catchAsync(async (req, res) => {
  const report = await svc.getBusinessReport(req.user.workspaceId, req.query.days);
  const section = req.query.section === "money" ? "money" : "all";
  const buffer = svc.buildBusinessReportXlsx(report, req.workspace?.companyName || "", section);
  const name = `iris-monde-${section === "money" ? "money-management" : "report"}-${report.days === "all" ? "all-time" : `${report.days}d`}-${new Date().toISOString().slice(0, 10)}.xlsx`;
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="${name}"`);
  res.send(buffer);
});

module.exports = { getReport, exportReport };
