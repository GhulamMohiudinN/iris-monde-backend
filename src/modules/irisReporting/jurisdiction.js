/**
 * Where each IRIS obligation applies, and whether it applies to a company.
 *
 * The obligation library is mostly Victorian (Financial Management Act 1994,
 * Standing Directions, Treasurer's Directions), plus Australian-wide items
 * (AASB, Privacy Act) and EU ones (GDPR). A company outside Victoria — another
 * state, or overseas such as Senegal — should not be shown Victorian rules.
 *
 * A company records where it operates: one or more countries and, for
 * Australia, the states. Each obligation's jurisdiction is read from its
 * source, so the ~190 library entries need no hand tagging. Anything we can't
 * place (company policy, custom obligations) applies everywhere.
 *
 * No location set means "show everything", exactly as before this existed, so
 * nothing disappears for a company until it chooses its location.
 *
 * Users can still override one obligation either way (`applicability`):
 * "include" shows it even though the location rules would hide it, "exclude"
 * hides it as not applicable. "auto" follows the location.
 */

const AU_STATES = ["ACT", "NSW", "NT", "QLD", "SA", "TAS", "VIC", "WA"];

// Countries a company can pick, as ISO codes. Names are shown by the browser
// in the user's language. "OTHER" = a country not on the list.
const COUNTRIES = [
  "AU", "NZ", "SN", "CI", "ML", "GN", "MA", "FR", "BE", "CH", "DE", "IE", "GB",
  "US", "CA", "SG", "OTHER",
];

const STATES_BY_COUNTRY = { AU: AU_STATES };

const EU_COUNTRIES = new Set([
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU",
  "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
]);

const APPLICABILITY = ["auto", "include", "exclude"];

const MAX_LOCATIONS = 10;

/**
 * Jurisdiction code for an obligation: "AU-VIC" (a state), "AU" (a country),
 * "EU", or "ALL". An explicit `jurisdiction` on the record wins.
 */
const jurisdictionOf = (item = {}) => {
  if (item.jurisdiction) return String(item.jurisdiction).toUpperCase();
  const source = String(item.source || "");
  const ref = String(item.legislationRef || item.ref || "");

  if (/\(vic\)/i.test(source)) return "AU-VIC";
  if (/^standing directions/i.test(source) || /^SD\s/i.test(ref)) return "AU-VIC";
  // Victoria's Treasurer's Directions, issued under the FMA 1994 (Vic).
  if (/treasurer'?s directions/i.test(source) || /^(FRD|TD)\s/i.test(ref)) return "AU-VIC";
  if (/\((cth|commonwealth)\)/i.test(source) || /^AASB/i.test(source) || /^AASB/i.test(ref)) return "AU";
  if (/\bGDPR\b/i.test(source)) return "EU";
  return "ALL";
};

/** Cleans what the browser sent; throws a readable message on bad input. */
const normalizeLocations = (raw) => {
  if (!Array.isArray(raw)) throw new Error("Locations must be a list");
  if (raw.length > MAX_LOCATIONS) throw new Error(`Choose no more than ${MAX_LOCATIONS} countries`);
  const seen = new Set();
  return raw.map((loc) => {
    const country = String(loc?.country || "").trim().toUpperCase();
    if (!COUNTRIES.includes(country)) throw new Error("Choose a country from the list");
    if (seen.has(country)) throw new Error("Each country can only be added once");
    seen.add(country);
    const allowed = STATES_BY_COUNTRY[country] || [];
    const states = [...new Set((Array.isArray(loc.states) ? loc.states : [])
      .map((s) => String(s).trim().toUpperCase()))];
    if (states.some((s) => !allowed.includes(s))) throw new Error("Choose states from the list");
    return { country, states: allowed.length ? states.sort() : [] };
  });
};

/** Does an obligation with this jurisdiction apply to a company here? */
const appliesTo = (code, locations = []) => {
  if (!locations.length) return true; // location not set: show everything
  if (code === "ALL") return true;
  if (code === "EU") return locations.some((l) => EU_COUNTRIES.has(l.country));
  const [country, state] = code.split("-");
  return locations.some((l) => l.country === country && (!state || (l.states || []).includes(state)));
};

/**
 * Splits obligations into those shown and those hidden as not applicable,
 * tagging each with its jurisdiction and, for hidden ones, why.
 */
const partition = (items = [], locations = []) => {
  const shown = [];
  const hidden = [];
  for (const item of items) {
    const jurisdiction = jurisdictionOf(item);
    const mode = item.applicability || "auto";
    const tagged = { ...item, jurisdiction, applicability: mode };
    if (mode === "include") shown.push(tagged);
    else if (mode === "exclude") hidden.push({ ...tagged, hiddenReason: "manual" });
    else if (appliesTo(jurisdiction, locations)) shown.push(tagged);
    else hidden.push({ ...tagged, hiddenReason: "location" });
  }
  return { shown, hidden };
};

const isShown = (item, locations) => partition([item], locations).shown.length === 1;

module.exports = {
  AU_STATES,
  COUNTRIES,
  STATES_BY_COUNTRY,
  APPLICABILITY,
  jurisdictionOf,
  normalizeLocations,
  appliesTo,
  partition,
  isShown,
};
