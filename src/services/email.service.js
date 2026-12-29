const nodemailer = require('nodemailer');
const config = require('../config/config');
const fs = require("fs");
const path = require("path");


const transport = nodemailer.createTransport(config.email.smtp);

const logoUrl = `${config.Frontend_URL}/logo.png`;

const sendEmail = async (to, subject, text) => {
  const msg = { from: config.email.from, to, subject, text };
  await transport.sendMail(msg);
};

// Renders the shared branded action-email template (used for verification,
// password reset, etc.) — one consistent look instead of plain text.
const renderActionEmail = ({ title, bodyText, buttonLabel, buttonUrl, footerNote }) => {
  const templatePath = path.join(__dirname, "../email_template/actionEmail.html");
  let html = fs.readFileSync(templatePath, "utf8");

  return html
    .replace(/{{logoUrl}}/g, logoUrl)
    // Functions, so a "$" in the text (an amount, say) is never read as a pattern.
    .replace(/{{title}}/g, () => title)
    .replace(/{{bodyText}}/g, () => bodyText)
    .replace(/{{buttonLabel}}/g, () => buttonLabel)
    .replace(/{{buttonUrl}}/g, () => escapeHtml(buttonUrl))
    .replace(/{{footerNote}}/g, () => footerNote)
    .replace(/{{year}}/g, new Date().getFullYear());
};

// The same branded template without the button: for messages that carry a
// code or a notice rather than a link.
const renderNoticeEmail = ({ title, bodyText, centerHtml = "", footerNote }) => {
  const templatePath = path.join(__dirname, "../email_template/actionEmail.html");
  const html = fs.readFileSync(templatePath, "utf8")
    .replace(/<div style="text-align:center; margin:28px 0;">[\s\S]*?\{\{buttonUrl\}\}<\/p>/, "{{centerHtml}}");
  return html
    .replace(/{{logoUrl}}/g, logoUrl)
    .replace(/{{title}}/g, () => title)
    .replace(/{{bodyText}}/g, () => bodyText)
    .replace(/{{centerHtml}}/g, () => centerHtml)
    .replace(/{{footerNote}}/g, () => footerNote)
    .replace(/{{year}}/g, new Date().getFullYear());
};

/** The 6-digit code for two-step sign-in. */
const sendSignInCode = async (to, code, name) => {
  const subject = `${code} is your Iris Monde sign-in code`;
  const html = renderNoticeEmail({
    title: "Your sign-in code",
    bodyText: `Hi ${escapeHtml(name || "there")}, use this code to finish signing in to Iris Monde Workspace. It works once and expires in 10 minutes.`,
    centerHtml: `<div style="text-align:center; margin:28px 0;"><span style="display:inline-block; font-family:'Courier New',monospace; font-size:32px; font-weight:800; letter-spacing:8px; color:#111827; background:#f1f5f9; border-radius:10px; padding:14px 24px;">${escapeHtml(code)}</span></div>`,
    footerNote: "If you did not try to sign in, someone may know your password. Change it from Settings, and do not share this code with anyone.",
  });
  await transport.sendMail({ from: config.email.from, to, subject, html });
};

/** Tells the account holder two-step sign-in was turned on or off. */
const sendTwoFactorChanged = async (to, enabled, name) => {
  const subject = enabled
    ? "Two-step sign-in is on — Iris Monde"
    : "Two-step sign-in was turned off — Iris Monde";
  const html = renderNoticeEmail({
    title: enabled ? "Two-step sign-in is on" : "Two-step sign-in was turned off",
    bodyText: enabled
      ? `Hi ${escapeHtml(name || "there")}, from now on, signing in to Iris Monde Workspace also needs a 6-digit code that we email to this address.`
      : `Hi ${escapeHtml(name || "there")}, signing in to Iris Monde Workspace now needs only your password again.`,
    footerNote: "If you did not make this change, change your password from Settings straight away and contact your administrator.",
  });
  await transport.sendMail({ from: config.email.from, to, subject, html });
};

const sendResetPasswordEmail = async (to, token) => {
  const subject = 'Reset your password — Iris Monde';
  const resetPasswordUrl = `${config.Frontend_URL}/reset-password?token=${token}`;
  const html = renderActionEmail({
    title: "Reset your password",
    bodyText: "We received a request to reset your password. Click the button below to choose a new one.",
    buttonLabel: "Reset Password",
    buttonUrl: resetPasswordUrl,
    footerNote: "If you did not request a password reset, you can safely ignore this email — your password will stay unchanged.",
  });
  await transport.sendMail({ from: config.email.from, to, subject, html });
};


const sendVerificationEmail = async (to, token) => {
  const subject = 'Verify your email — Iris Monde';
  const verificationEmailUrl = `${config.Frontend_URL}/workspaceCreation?token=${token}`;
  const html = renderActionEmail({
    title: "Verify your email",
    bodyText: "Welcome to Iris Monde. Click the button below to verify your email address and set up your workspace.",
    buttonLabel: "Verify Email",
    buttonUrl: verificationEmailUrl,
    footerNote: "If you did not create an account, you can safely ignore this email.",
  });
  await transport.sendMail({ from: config.email.from, to, subject, html });
};


/** A donor or investor confirming the email they applied with. */
const sendDonorVerificationEmail = async (to, token) => {
  const subject = 'Confirm your email — Iris Monde';
  const html = renderActionEmail({
    title: "Confirm your email",
    bodyText: "Thank you for applying to join Iris Monde as a donor or investor. Confirm your email, then sign in to upload your verification (KYC) documents. Your organisation becomes visible to companies once it has been verified.",
    buttonLabel: "Confirm email",
    buttonUrl: `${config.Frontend_URL}/donor/verify?token=${token}`,
    footerNote: "If you did not apply, you can safely ignore this email.",
  });
  await transport.sendMail({ from: config.email.from, to, subject, html });
};

// Text people typed (a request title, an organisation name, an admin's note)
// goes into the HTML email as text, never as markup.
const escapeHtml = (value) => String(value ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** The platform admin invites a donor or investor; the link sets their password. */
const sendDonorInvitation = async ({ to, contactName, organisationName, token }) => {
  const subject = 'You are invited to join Iris Monde as a donor';
  const html = renderActionEmail({
    title: "You are invited to Iris Monde",
    bodyText: `Hi ${escapeHtml(contactName || "there")}, Reseaux Access has invited ${escapeHtml(organisationName)} to join Iris Monde as a donor or investor. Choose a password to open your donor area, then upload your verification (KYC) documents. Funding requests reach you once your organisation is verified.`,
    buttonLabel: "Set my password",
    buttonUrl: `${config.Frontend_URL}/reset-password?token=${token}&invite=1`,
    footerNote: "This link is valid for 7 days. If you were not expecting this, you can safely ignore this email.",
  });
  await transport.sendMail({ from: config.email.from, to, subject, html });
};

/** Something the admin did that the donor must know about, with a link to the donor area. */
const sendDonorNotice = async ({ to, subject, title, bodyText, footerNote }) => {
  const html = renderActionEmail({
    title: escapeHtml(title),
    bodyText: escapeHtml(bodyText),
    buttonLabel: "Open my donor area",
    buttonUrl: `${config.Frontend_URL}/donor`,
    footerNote: escapeHtml(footerNote || "This is an automatic notification from Iris Monde."),
  });
  await transport.sendMail({ from: config.email.from, to, subject, html });
};

const sendAddMemberInvitation = async ({
  to,
  adminName,
  workspaceName,
  appName = "Iris Monde",
  token,
}) => {
  const templatePath = path.join(__dirname, "../email_template/addMember.html");
  const subject = `Invitation to join ${workspaceName}`;
  let html = fs.readFileSync(templatePath, "utf8");

  const inviteUrl = `${config.Frontend_URL}/addMember?token=${token}`;

  html = html
    // Names are typed by users: escaped so they can't add links or markup to
    // the email, and passed as functions so a "$" is never read as a pattern.
    .replace(/{{adminName}}/g, () => escapeHtml(adminName))
    .replace(/{{workspaceName}}/g, () => escapeHtml(workspaceName))
    .replace(/{{appName}}/g, () => escapeHtml(appName))
    .replace(/{{inviteUrl}}/g, () => escapeHtml(inviteUrl))
    .replace(/{{logoUrl}}/g, logoUrl)
    .replace(/{{year}}/g, new Date().getFullYear());

  await transport.sendMail({
    from: config.email.from,
    to,
    subject,
    html,
  });
};

const sendContractSignRequest = async ({ to, recipientName, title, ownerName, signUrl, updated = false }) => {
  const subject = updated
    ? `Updated contract to sign — ${title}`
    : `${ownerName || "Iris Monde"} sent you a contract to sign — ${title}`;
  const html = renderActionEmail({
    title: updated ? "Your contract has been updated" : "You have a contract to sign",
    // Every name here is typed by a user, so it is escaped: otherwise a
    // contract title could carry a fake link into the recipient's inbox.
    bodyText: updated
      ? `Hi ${escapeHtml(recipientName || "there")}, ${escapeHtml(ownerName || "the sender")} has updated "${escapeHtml(title)}" before signature. Please review and sign this new version — the link in any earlier email no longer works.`
      : `Hi ${escapeHtml(recipientName || "there")}, ${escapeHtml(ownerName || "the sender")} has sent you "${escapeHtml(title)}" to review and sign. Click below to open it — no account or download required.`,
    buttonLabel: "Review & Sign",
    buttonUrl: signUrl,
    footerNote: "This link is unique to you. If you weren't expecting this, you can safely ignore this email.",
  });
  await transport.sendMail({ from: config.email.from, to, subject, html });
};

const sendContractSignedNotification = async ({ to, ownerName, title, signerName, contractsUrl }) => {
  const subject = `Signed: ${title}`;
  const html = renderActionEmail({
    title: "Your contract has been signed",
    // The signer's name comes from a public page: escaped like the rest.
    bodyText: `Hi ${escapeHtml(ownerName || "there")}, "${escapeHtml(title)}" was just signed by ${escapeHtml(signerName)}. You can view the signed copy in Iris Monde any time.`,
    buttonLabel: "View in Iris Monde",
    buttonUrl: contractsUrl,
    footerNote: "This is an automatic notification — no action is needed.",
  });
  await transport.sendMail({ from: config.email.from, to, subject, html });
};

module.exports = {
  transport,
  sendEmail,
  sendResetPasswordEmail,
  sendSignInCode,
  sendTwoFactorChanged,
  sendVerificationEmail,
  sendDonorVerificationEmail,
  sendDonorInvitation,
  sendDonorNotice,
  sendAddMemberInvitation,
  sendContractSignRequest,
  sendContractSignedNotification,
};
