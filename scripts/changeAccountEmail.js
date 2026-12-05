#!/usr/bin/env node
/**
 * Change the email address of one account
 * ---------------------------------------
 * Moves an account to a new sign-in email. Everything else stays: its role,
 * its password, its workspace and its history. Used to hand the platform
 * administrator account to the product owner's business address.
 *
 * Refuses if the new address already belongs to an account (in any letter
 * case), so two accounts can never share an email. Shows what it would do and
 * changes nothing unless --confirm is passed.
 *
 * Usage:
 *   node scripts/changeAccountEmail.js --from old@example.com --to new@example.com            (preview)
 *   node scripts/changeAccountEmail.js --from old@example.com --to new@example.com --confirm  (change)
 */

"use strict";

const mongoose = require("mongoose");
const { User, Workspace } = require("../src/models");

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const exact = (email) => new RegExp(`^\\s*${escapeRegex(email)}\\s*$`, "i");
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Works out, and with confirm carries out, the change. Separate from main() so it can be tested. */
async function changeAccountEmail(rawFrom, rawTo, { confirm = false } = {}) {
  const from = String(rawFrom || "").trim().toLowerCase();
  const to = String(rawTo || "").trim().toLowerCase();
  if (!from || !to) throw new Error("both --from and --to are required");
  if (!EMAIL.test(to)) throw new Error(`"${to}" is not a valid email address`);
  if (from === to) throw new Error("the new address is the same as the old one");

  const matches = await User.find({ email: exact(from) });
  if (matches.length === 0) throw new Error(`no account exists for ${from}`);
  if (matches.length > 1) throw new Error(`${matches.length} accounts share ${from}; resolve that first`);

  const taken = await User.findOne({ email: exact(to) }).select("_id userType").lean();
  if (taken) throw new Error(`${to} already belongs to an account (${taken.userType}). Nothing was changed.`);

  const user = matches[0];
  const actions = [`Change sign-in email ${user.email} → ${to} (${user.userType}; password, role and data unchanged)`];

  // Keep the workspace's contact address in step when this account owns one.
  const owned = await Workspace.find({ adminId: user._id, adminEmail: exact(from) }).select("_id companyName").lean();
  owned.forEach((w) => actions.push(`Update owner email on workspace "${w.companyName}"`));

  if (confirm) {
    user.email = to;
    await user.save();
    if (owned.length) {
      await Workspace.updateMany({ _id: { $in: owned.map((w) => w._id) } }, { $set: { adminEmail: to } });
    }
  }
  return { from, to, actions };
}

module.exports = { changeAccountEmail };

async function main() {
  require("dotenv").config({ path: require("path").resolve(__dirname, "../.env") });
  const args = process.argv.slice(2);
  const val = (flag) => { const i = args.indexOf(flag); return i === -1 ? "" : args[i + 1]; };
  const confirm = args.includes("--confirm");

  if (!process.env.MONGODB_URL) {
    console.error("[ERROR] MONGODB_URL not set in .env");
    process.exit(1);
  }
  await mongoose.connect(process.env.MONGODB_URL);
  try {
    const result = await changeAccountEmail(val("--from"), val("--to"), { confirm });
    console.log(confirm ? "\nDone:" : "\nPREVIEW — nothing has been changed. This would:");
    result.actions.forEach((a) => console.log(`  - ${a}`));
    console.log(confirm
      ? `\nSign in with ${result.to} and the same password as before.`
      : "\nIf that is right, run it again with --confirm.");
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error("[ERROR]", err.message);
    process.exit(1);
  });
}
