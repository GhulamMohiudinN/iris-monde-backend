const catchAsync = require("../../utils/catchAsync");
const svc = require("./service");

const getReport = catchAsync(async (req, res) => {
  const report = await svc.getBusinessReport(req.user.workspaceId, req.query.days);
  res.json({ success: true, ...report });
});

const exportReport = catchAsync(async (req, res) => {
  const report = await svc.getBusinessReport(req.user.workspaceId, req.query.days);
  const section = req.query.section === "money" ? "money" : "all";
  // Language and time zone of the person downloading, so the file matches their screen.
  const lang = req.query.lang === "fr" ? "fr" : "en";
  const tz = svc.safeTimeZone(req.query.tz);
  const buffer = svc.buildBusinessReportXlsx(report, req.workspace?.companyName || "", section, { lang, tz });
  const name = `iris-monde-${section === "money" ? "money-management" : "report"}-${report.days === "all" ? "all-time" : `${report.days}d`}-${svc.dateIn(tz)(new Date())}.xlsx`;
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="${name}"`);
  res.send(buffer);
});

module.exports = { getReport, exportReport };
