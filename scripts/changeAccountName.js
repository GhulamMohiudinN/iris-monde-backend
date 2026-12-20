#!/usr/bin/env node
/**
 * Change the display name of one account
 * --------------------------------------
 * Renames the account with this sign-in email. Its email, password, role and
 * data stay as they are. Used to take a person's name off the platform
 * administrator account so clients only ever see the company name.
 *
 * Shows what it would do and changes nothing unless --confirm is passed.
 *
 * Usage:
 *   node scripts/changeAccountName.js --email info@example.com --name "Reseaux Access"            (preview)
 *   node scripts/changeAccountName.js --email info@example.com --name "Reseaux Access" --confirm  (change)
 */

"use strict";

const mongoose = require("mongoose");
const { User } = require("../src/models");

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const exact = (email) => new RegExp(`^\\s*${escapeRegex(email)}\\s*$`, "i");

/** Works out, and with confirm carries out, the rename. Separate from main() so it can be tested. */
async function changeAccountName(rawEmail, rawName, { confirm = false } = {}) {
  const email = String(rawEmail || "").trim().toLowerCase();
  const name = String(rawName || "").trim().replace(/\s+/g, " ");
  if (!email || !name) throw new Error("both --email and --name are required");
  if (name.length < 2 || name.length > 120) throw new Error("the name must be 2 to 120 characters");

  const matches = await User.find({ email: exact(email) });
  if (matches.length === 0) throw new Error(`no account exists for ${email}`);
  if (matches.length > 1) throw new Error(`${matches.length} accounts share ${email}; resolve that first`);

  const user = matches[0];
  if (user.name === name) return { email, name, actions: [`Already named "${name}". Nothing to change.`], changed: false };

  const actions = [`Rename ${user.email} (${user.userType}) from "${user.name}" to "${name}" (email, password, role and data unchanged)`];
  if (confirm) {
    user.name = name;
    await user.save();
  }
  return { email, name, actions, changed: confirm };
}

module.exports = { changeAccountName };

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
    const result = await changeAccountName(val("--email"), val("--name"), { confirm });
    console.log(confirm ? "\nDone:" : "\nPREVIEW — nothing has been changed. This would:");
    result.actions.forEach((a) => console.log(`  - ${a}`));
    if (!confirm) console.log("\nIf that is right, run it again with --confirm.");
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
