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

/*
 * The app is used in English and French, and sectors and places are typed as
 * free text. Words are compared without case or accents, and the French name
 * of a common sector, region or country counts as the English one, so a
 * company writing "Santé" finds a donor who wrote "Health".
 */
const SAME_AS = {
  // sectors
  "education": ["education", "enseignement", "formation"],
  "health": ["sante"],
  "agriculture": ["agriculture", "agribusiness", "agro-business", "agroalimentaire"],
  "small business": ["petites entreprises", "petite entreprise", "pme", "tpe", "micro-entreprise", "micro-entreprises", "entrepreneuriat"],
  "women's empowerment": ["autonomisation des femmes", "autonomisation economique des femmes", "femmes", "womens empowerment", "women empowerment"],
  "youth": ["jeunesse", "jeunes"],
  "technology": ["technologie", "technologies", "numerique"],
  "environment": ["environnement", "climat"],
  "housing": ["logement", "habitat"],
  "community": ["communaute", "communautaire", "developpement communautaire"],
  "humanitarian": ["humanitaire", "aide humanitaire"],
  // regions
  "global": ["international", "internationale", "worldwide", "any", "mondial", "monde", "monde entier", "partout", "tous pays"],
  "africa": ["afrique"],
  "west africa": ["afrique de l'ouest", "afrique occidentale"],
  "east africa": ["afrique de l'est", "afrique orientale"],
  "central africa": ["afrique centrale"],
  "north africa": ["afrique du nord", "maghreb"],
  "southern africa": ["afrique australe"],
  "europe": ["europe"],
  // countries whose names differ by more than accents
  "ivory coast": ["cote d'ivoire", "cote divoire"],
  "cameroon": ["cameroun"],
  "guinea": ["guinee", "guinee conakry"],
  "guinea-bissau": ["guinee-bissau"],
  "morocco": ["maroc"],
  "algeria": ["algerie"],
  "tunisia": ["tunisie"],
  "mauritania": ["mauritanie"],
  "gambia": ["gambie", "the gambia"],
  "chad": ["tchad"],
  "democratic republic of the congo": ["rdc", "drc", "republique democratique du congo", "congo-kinshasa"],
  "republic of the congo": ["republique du congo", "congo-brazzaville"],
  "cape verde": ["cap-vert", "cap vert", "cabo verde"],
  "south africa": ["afrique du sud"],
  "ethiopia": ["ethiopie"],
  "australia": ["australie"],
  "united states": ["etats-unis", "usa", "us"],
  "united kingdom": ["royaume-uni", "uk"],
  "canada": ["canada"],
  "belgium": ["belgique"],
  "switzerland": ["suisse"],
  "germany": ["allemagne"],
};
const CANONICAL = new Map();
for (const [canon, others] of Object.entries(SAME_AS)) {
  CANONICAL.set(canon, canon);
  for (const o of others) CANONICAL.set(o, canon);
}

const GLOBAL_REGIONS = ["global"];

const norm = (s) => {
  const plain = String(s || "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[\u2018\u2019]/g, "'")
    .trim().toLowerCase().replace(/\s+/g, " ");
  return CANONICAL.get(plain) || plain;
};
const listOf = (arr) => (Array.isArray(arr) ? arr.map(norm).filter(Boolean) : []);
const isNum = (n) => typeof n === "number" && Number.isFinite(n);

const money = (n, currency) => `${currency || ""} ${Number(n).toLocaleString("en-AU")}`.trim();

function scoreSector(need, donor) {
  const sectors = listOf(donor.sectors);
  const wanted = norm(need.sector);
  if (!sectors.length) return { points: 20, reason: "Funds any sector", code: "any_sector" };
  if (!wanted) return { points: 20, reason: "Need has no sector set", code: "no_sector" };
  if (sectors.includes(wanted)) return { points: 40, reason: `Funds ${need.sector}`, code: "funds_sector", params: { sector: need.sector } };
  return { points: 0, reason: `Does not list ${need.sector}`, code: "not_sector", params: { sector: need.sector } };
}

function scoreRegion(need, donor) {
  const regions = listOf(donor.regions);
  const wanted = norm(need.region);
  if (!regions.length) return { points: 15, reason: "No region limits listed", code: "any_region" };
  if (regions.some((r) => GLOBAL_REGIONS.includes(r))) return { points: 30, reason: "Funds globally", code: "global" };
  if (!wanted) return { points: 15, reason: "Need has no region set", code: "no_region" };
  if (regions.includes(wanted)) return { points: 30, reason: `Funds in ${need.region}`, code: "funds_region", params: { region: need.region } };
  return { points: 0, reason: `Does not fund in ${need.region}`, code: "not_region", params: { region: need.region } };
}

function scoreAmount(need, donor) {
  const min = isNum(donor.minAmount) ? donor.minAmount : null;
  const max = isNum(donor.maxAmount) ? donor.maxAmount : null;
  if (!isNum(need.amount)) return { points: 15, reason: "Need has no amount set", code: "no_amount" };
  if (min === null && max === null) return { points: 30, reason: "No amount limits listed", code: "any_amount" };
  if (norm(need.currency) && norm(donor.currency) && norm(need.currency) !== norm(donor.currency)) {
    return { points: 15, reason: `Gives in ${donor.currency}, need is in ${need.currency}`, code: "other_currency", params: { donorCurrency: donor.currency, needCurrency: need.currency } };
  }
  if (min !== null && need.amount < min) {
    return { points: 0, reason: `Asks ${money(need.amount, need.currency)}, donor's minimum is ${money(min, donor.currency)}`, code: "below_min", params: { amount: need.amount, currency: need.currency, limit: min, limitCurrency: donor.currency } };
  }
  if (max !== null && need.amount > max) {
    return { points: 0, reason: `Asks ${money(need.amount, need.currency)}, donor's maximum is ${money(max, donor.currency)}`, code: "above_max", params: { amount: need.amount, currency: need.currency, limit: max, limitCurrency: donor.currency } };
  }
  return { points: 30, reason: "Amount is within the donor's range", code: "in_range" };
}

/** null when the donor must not be suggested for this need at all. */
function scoreDonor(need, donor) {
  if (norm(donor.status) === "inactive") return null;
  const types = listOf(need.donorTypes);
  if (types.length && !types.includes(norm(donor.type))) return null;

  const parts = [scoreSector(need, donor), scoreRegion(need, donor), scoreAmount(need, donor)];
  return {
    score: parts.reduce((sum, p) => sum + p.points, 0),
    reasons: parts.map((p) => ({ text: p.reason, ok: p.points > 0, code: p.code, params: p.params || {} })),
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

module.exports = { scoreDonor, matchDonors, norm };
