#!/usr/bin/env node
/**
 * Inspect one account — read-only
 * -------------------------------
 * Answers "why can this person still sign in?" without changing anything.
 * Prints the account's role, which workspace it points at, whether that
 * workspace still exists, and when the account was created and last signed in
 * (an account created after a deletion was re-created, not left behind).
 *
 * Never prints passwords, tokens or anything secret.
 *
 * Usage:
 *   node scripts/inspectAccount.js --email someone@example.com
 */

"use strict";

require("dotenv").config({ path: require("path").resolve(__dirname, "../.env") });

const mongoose = require("mongoose");
const { User, Workspace } = require("../src/models");

const args = process.argv.slice(2);
const i = args.indexOf("--email");
const email = (i === -1 ? "" : args[i + 1] || "").trim().toLowerCase();

if (!email) {
  console.error("[ERROR] --email is required");
  process.exit(1);
}
if (!process.env.MONGODB_URL) {
  console.error("[ERROR] MONGODB_URL not set in .env");
  process.exit(1);
}

const fmt = (d) => (d ? new Date(d).toISOString().replace("T", " ").slice(0, 16) + " UTC" : "never");

async function main() {
  await mongoose.connect(process.env.MONGODB_URL);

  // Case-insensitive, so a differently-capitalised duplicate shows up too.
  const escaped = email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const users = await User.find({ email: new RegExp(`^\\s*${escaped}\\s*$`, "i") })
    .select("email name userType role workspaceId invitationStatus isEmailVerified createdAt updatedAt lastLoggedIn")
    .lean();

  if (!users.length) {
    console.log(`\nNo account exists for ${email}. It cannot sign in.`);
    console.log("If someone still appears signed in, it is an old session in their browser.");
  }

  for (const u of users) {
    const ws = u.workspaceId ? await Workspace.findById(u.workspaceId).select("companyName adminId createdAt").lean() : null;
    const ownedElsewhere = await Workspace.find({ adminId: u._id }).select("companyName").lean();

    console.log(`\nAccount:        ${u.email}  (${u.name || "no name"})`);
    console.log(`Type / role:    ${u.userType} / ${u.role}`);
    console.log(`Created:        ${fmt(u.createdAt)}`);
    console.log(`Last signed in: ${fmt(u.lastLoggedIn)}`);
    console.log(`Last changed:   ${fmt(u.updatedAt)}`);
    console.log(`Invitation:     ${u.invitationStatus || "-"}   Email verified: ${u.isEmailVerified ? "yes" : "no"}`);

    if (!u.workspaceId) {
      console.log("Workspace:      none");
    } else if (!ws) {
      console.log(`Workspace:      ${u.workspaceId}  → DOES NOT EXIST (deleted). This account is a leftover.`);
    } else {
      const isOwner = String(ws.adminId) === String(u._id);
      console.log(`Workspace:      "${ws.companyName}" (${u.workspaceId}), ${isOwner ? "this account is its owner" : "member of it"}`);
    }

    if (ownedElsewhere.length) {
      console.log(`Owns:           ${ownedElsewhere.map((w) => `"${w.companyName}"`).join(", ")}`);
    }
  }

  await mongoose.disconnect();
}

main().catch((err) => {
  console.error("[FATAL]", err.message);
  process.exit(1);
});
