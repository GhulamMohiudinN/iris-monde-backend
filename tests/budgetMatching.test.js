/**
 * Budget management: matching donors to a funding request.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { scoreDonor, matchDonors } = require("../src/modules/budget/matching");

const need = (o = {}) => ({ title: "School kits", sector: "Education", region: "Senegal", amount: 20000, currency: "AUD", donorTypes: [], ...o });
const donor = (o = {}) => ({ name: "D", type: "bank", status: "active", sectors: ["Education"], regions: ["Senegal"], minAmount: 5000, maxAmount: 50000, currency: "AUD", ...o });

test("a donor matching sector, region and amount scores 100", () => {
  assert.equal(scoreDonor(need(), donor()).score, 100);
});

test("sector and region compare without regard to case or spaces", () => {
  assert.equal(scoreDonor(need({ sector: " education ", region: "SENEGAL" }), donor()).score, 100);
});

test("an amount outside the donor's range scores nothing for amount, and says why", () => {
  const r = scoreDonor(need({ amount: 80000 }), donor());
  assert.equal(r.score, 70);
  const reason = r.reasons.find((x) => !x.ok);
  assert.match(reason.text, /maximum/);
});

test("an amount under the donor's minimum is refused for amount", () => {
  assert.equal(scoreDonor(need({ amount: 1000 }), donor()).score, 70);
});

test("a donor with no sectors or regions listed gets half for each", () => {
  assert.equal(scoreDonor(need(), donor({ sectors: [], regions: [] })).score, 20 + 15 + 30);
});

test("a donor listing Global funds every region", () => {
  assert.equal(scoreDonor(need({ region: "Australia" }), donor({ regions: ["Global"] })).score, 100);
});

test("a different currency cannot be compared and scores half for amount", () => {
  assert.equal(scoreDonor(need({ currency: "XOF" }), donor()).score, 85);
});

test("inactive donors are never suggested", () => {
  assert.equal(scoreDonor(need(), donor({ status: "inactive" })), null);
});

test("a need limited to some donor types leaves the others out", () => {
  assert.equal(scoreDonor(need({ donorTypes: ["ngo", "microfinance"] }), donor({ type: "bank" })), null);
  assert.ok(scoreDonor(need({ donorTypes: ["ngo", "microfinance"] }), donor({ type: "microfinance" })));
});

test("matches are best first, and donors failing everything are left out", () => {
  const donors = [
    donor({ name: "Partial", sectors: ["Health"] }),
    donor({ name: "Best" }),
    donor({ name: "None", sectors: ["Health"], regions: ["Kenya"], maxAmount: 100 }),
    donor({ name: "Off", status: "inactive" }),
  ];
  const names = matchDonors(need(), donors).map((m) => m.donor.name);
  assert.deepEqual(names, ["Best", "Partial"]);
});

test("French and English names of a sector or place count as the same", () => {
  const d = donor({ sectors: ["Health", "Small business"], regions: ["Côte d'Ivoire", "Sénégal"] });
  assert.equal(scoreDonor(need({ sector: "Santé", region: "Senegal" }), d).score, 100);
  assert.equal(scoreDonor(need({ sector: "petites entreprises", region: "Ivory Coast" }), d).score, 100);
  assert.equal(scoreDonor(need({ sector: "Health", region: "Mali" }), donor({ sectors: ["santé"], regions: ["Monde entier"] })).score, 100);
});

test("every reason carries a code so it can be shown in the reader's language", () => {
  const r = scoreDonor(need({ amount: 80000 }), donor());
  assert.deepEqual(r.reasons.map((x) => x.code), ["funds_sector", "funds_region", "above_max"]);
  assert.equal(r.reasons[2].params.limit, 50000);
});
