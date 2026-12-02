#!/usr/bin/env node
/**
 * Remove every account on an email address
 * ----------------------------------------
 * Frees an address so it can be invited again, e.g. as a new company's
 * administrator. Covers every way an account can be tied to the address:
 *
 *   - it owns a workspace      → that workspace and ALL its data go too
 *                                (the same deletion as Settings → Delete)
 *   - it is a member elsewhere → only the member is removed, with the same
 *                                clean-up as Users → Delete member
 *   - it is a leftover, or an operator, with no live workspace → removed
 *
 * Shows what it would do and changes nothing unless --confirm is passed.
 *
 * Usage:
 *   node scripts/removeAccount.js --email someone@example.com             (preview)
 *   node scripts/removeAccount.js --email someone@example.com --confirm   (delete)
 */

"use strict";

const mongoose = require("mongoose");
const { User, Workspace } = require("../src/models");
const { IrisReportingRequirement } = require("../src/modules/irisReporting/model");
const { Notification } = require("../src/modules/notification/model");
const workspaceService = require("../src/modules/workspace/service");
const userService = require("../src/modules/users/service");

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Works out, and with confirm carries out, the removal. Returns one line per
 * action so the caller can print it. Separate from main() so it can be tested
 * against a throwaway database.
 */
async function removeAccountsByEmail(rawEmail, { confirm = false } = {}) {
  const email = String(rawEmail || "").trim().toLowerCase();
  if (!email) throw new Error("an email is required");

  // Case- and space-insensitive, so a differently-typed duplicate goes too.
  const users = await User.find({ email: new RegExp(`^\\s*${escapeRegex(email)}\\s*$`, "i") });
  const actions = [];

  for (const user of users) {
    const owned = await Workspace.find({ adminId: user._id });
    const current = user.workspaceId ? await Workspace.findById(user.workspaceId) : null;
    const ownsCurrent = current && owned.some((w) => String(w._id) === String(current._id));

    for (const ws of owned) {
      const [members, obligations] = await Promise.all([
        User.countDocuments({ workspaceId: ws._id, _id: { $ne: user._id } }),
        IrisReportingRequirement.countDocuments({ workspaceId: ws._id }),
      ]);
      actions.push(
        `Delete workspace "${ws.companyName || ws.userName}" with all its data ` +
        `(${obligations} obligation(s), ${members} other member(s) lose access)`
      );
      if (confirm) await workspaceService.deleteWorkspaceAndData(ws._id);
    }

    if (current && !ownsCurrent && user.userType === "member") {
      actions.push(`Remove ${user.email} as a member of "${current.companyName || current.userName}"`);
      if (confirm) {
        // The same clean-up as removing them in the app: their obligations stop
        // emailing them, their steps are released, their notifications go.
        await userService.deleteUserById(user._id, { _id: new mongoose.Types.ObjectId(), workspaceId: current._id });
      }
      continue;
    }

    // Owner (its workspace deletion may already have taken the account),
    // leftover pointing at a deleted workspace, operator, or no workspace.
    actions.push(`Delete account ${user.email} (${user.userType}${user.workspaceId && !current ? ", leftover of a deleted workspace" : ""})`);
    if (confirm) {
      await User.deleteOne({ _id: user._id });
      await Notification.deleteMany({ userId: user._id });
    }
  }

  return { email, found: users.length, actions };
}

module.exports = { removeAccountsByEmail };

async function main() {
  require("dotenv").config({ path: require("path").resolve(__dirname, "../.env") });

  const args = process.argv.slice(2);
  const i = args.indexOf("--email");
  const email = i === -1 ? "" : args[i + 1];
  const confirm = args.includes("--confirm");

  if (!email) {
    console.error("[ERROR] --email is required");
    process.exit(1);
  }
  if (!process.env.MONGODB_URL) {
    console.error("[ERROR] MONGODB_URL not set in .env");
    process.exit(1);
  }

  await mongoose.connect(process.env.MONGODB_URL);
  const result = await removeAccountsByEmail(email, { confirm });
  await mongoose.disconnect();

  if (!result.found) {
    console.log(`\nNo account exists for ${result.email}. The address is free to invite.`);
    return;
  }

  console.log(confirm ? "\nDone:" : "\nPREVIEW — nothing has been changed. This would:");
  result.actions.forEach((a) => console.log(`  - ${a}`));
  console.log(
    confirm
      ? `\n${result.email} is now free to invite.`
      : `\nIf that is right, run it again with --confirm. Deletion cannot be undone.`
  );
}

if (require.main === module) {
  main().catch((err) => {
    console.error("[FATAL]", err.message);
    process.exit(1);
  });
}
