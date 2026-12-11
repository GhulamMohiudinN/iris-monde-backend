/**
 * Budget management: which donors fit a funding request
 * -----------------------------------------------------
 * Each donor is scored out of 100 against one need, on three things a funder
 * normally screens on first:
 *
 *   sector  40  the donor funds this sector (a donor with no sectors listed
 *               funds any, and scores half)
 *   region  30  the donor funds this region, or lists "Global" (no regions
 *               listed scores half)
 *   amount  30  the amount asked is inside the donor's range (no range set
 *               scores full; a different currency scores half, as it cannot
 *               be compared)
 *
 * A donor marked inactive, or of a type the need has ruled out, is never
 * suggested. Every score comes with the reasons, so the team can see why.
 */

"use strict";

const GLOBAL_REGIONS = ["global", "international", "worldwide", "any"];

const norm = (s) => String(s || "").trim().toLowerCase();
const listOf = (arr) => (Array.isArray(arr) ? arr.map(norm).filter(Boolean) : []);
const isNum = (n) => typeof n === "number" && Number.isFinite(n);

const money = (n, currency) => `${currency || ""} ${Number(n).toLocaleString("en-AU")}`.trim();

function scoreSector(need, donor) {
  const sectors = listOf(donor.sectors);
  const wanted = norm(need.sector);
  if (!sectors.length) return { points: 20, reason: "Funds any sector" };
  if (!wanted) return { points: 20, reason: "Need has no sector set" };
  if (sectors.includes(wanted)) return { points: 40, reason: `Funds ${need.sector}` };
  return { points: 0, reason: `Does not list ${need.sector}` };
}

function scoreRegion(need, donor) {
  const regions = listOf(donor.regions);
  const wanted = norm(need.region);
  if (!regions.length) return { points: 15, reason: "No region limits listed" };
  if (regions.some((r) => GLOBAL_REGIONS.includes(r))) return { points: 30, reason: "Funds globally" };
  if (!wanted) return { points: 15, reason: "Need has no region set" };
  if (regions.includes(wanted)) return { points: 30, reason: `Funds in ${need.region}` };
  return { points: 0, reason: `Does not fund in ${need.region}` };
}

function scoreAmount(need, donor) {
  const min = isNum(donor.minAmount) ? donor.minAmount : null;
  const max = isNum(donor.maxAmount) ? donor.maxAmount : null;
  if (!isNum(need.amount)) return { points: 15, reason: "Need has no amount set" };
  if (min === null && max === null) return { points: 30, reason: "No amount limits listed" };
  if (norm(need.currency) && norm(donor.currency) && norm(need.currency) !== norm(donor.currency)) {
    return { points: 15, reason: `Gives in ${donor.currency}, need is in ${need.currency}` };
  }
  if (min !== null && need.amount < min) {
    return { points: 0, reason: `Asks ${money(need.amount, need.currency)}, donor's minimum is ${money(min, donor.currency)}` };
  }
  if (max !== null && need.amount > max) {
    return { points: 0, reason: `Asks ${money(need.amount, need.currency)}, donor's maximum is ${money(max, donor.currency)}` };
  }
  return { points: 30, reason: "Amount is within the donor's range" };
}

/** null when the donor must not be suggested for this need at all. */
function scoreDonor(need, donor) {
  if (norm(donor.status) === "inactive") return null;
  const types = listOf(need.donorTypes);
  if (types.length && !types.includes(norm(donor.type))) return null;

  const parts = [scoreSector(need, donor), scoreRegion(need, donor), scoreAmount(need, donor)];
  return {
    score: parts.reduce((sum, p) => sum + p.points, 0),
    reasons: parts.map((p) => ({ text: p.reason, ok: p.points > 0 })),
  };
}

/** Donors that fit, best first. A donor failing sector, region and amount all at once is left out. */
function matchDonors(need, donors) {
  return donors
    .map((donor) => ({ donor, result: scoreDonor(need, donor) }))
    .filter(({ result }) => result && result.score > 0)
    .map(({ donor, result }) => ({ donor, ...result }))
    .sort((a, b) => b.score - a.score || String(a.donor.name).localeCompare(String(b.donor.name)));
}

module.exports = { scoreDonor, matchDonors };
