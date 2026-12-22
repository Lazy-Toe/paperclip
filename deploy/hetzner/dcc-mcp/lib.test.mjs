import test from "node:test";
import assert from "node:assert/strict";
import { meddicScore, baseWinProbability, dealSummary, pipelineSummary, tokenMatches } from "./lib.mjs";

test("meddicScore sums the six base criteria", () => {
  assert.deepEqual(meddicScore({ M: 5, E: 5, DC: 5, DP: 5, I: 5, C: 5 }), { raw: 30, max: 30, percent: 100 });
  assert.equal(meddicScore({ M: 3, E: 3, DC: 3, DP: 3, I: 3, C: 0, PP: 5 }).raw, 15);
  assert.equal(meddicScore(null).raw, 0);
});

test("baseWinProbability uses DCC defaults 70/30", () => {
  assert.equal(baseWinProbability(50, "Proposal"), 0.575); // 0.35 + 0.225
  assert.equal(baseWinProbability(100, "Commit"), 0.985);
  assert.equal(baseWinProbability(0, "Unknown"), 0.15); // fallback 0.5 * 0.3
});

test("dealSummary and pipelineSummary", () => {
  const d = { id: "1", account_name: "A", deal_owner: "Mika", stage: "Proposal", deal_value: 1000, meddic: { M: 3, E: 3, DC: 3, DP: 3, I: 3, C: 0 } };
  const s = dealSummary(d);
  assert.equal(s.meddicPercent, 50);
  assert.equal(s.weightedValue, 575);
  const p = pipelineSummary([d, { ...d, id: "2", deal_value: null }]);
  assert.equal(p.dealCount, 2);
  assert.equal(p.totalValue, 1000);
  assert.equal(p.byStage.Proposal.count, 2);
});

test("tokenMatches", () => {
  assert.equal(tokenMatches("Bearer abc", "abc"), true);
  assert.equal(tokenMatches("Bearer abd", "abc"), false);
  assert.equal(tokenMatches("abc", "abc"), false);
  assert.equal(tokenMatches(undefined, "abc"), false);
  assert.equal(tokenMatches("Bearer ", ""), false);
});

import { buildDealPatch, revertPatch } from "./lib.mjs";

test("buildDealPatch: only changed fields, with summary", () => {
  const deal = { meddic: { M: 3, E: 4, DC: 3, DP: 2, I: 2, C: 2 }, stage: "Discovery", close_date: "2026-11-06", deal_value: 130000, arr: 100000 };
  const r = buildDealPatch(deal, { meddic: { C: 3, M: 3 }, close_date: "2027-01-31", deal_value: 130000 });
  assert.deepEqual(Object.keys(r.patch).sort(), ["close_date", "meddic"]);
  assert.equal(r.patch.meddic.C, 3);
  assert.equal(r.patch.meddic.E, 4);
  assert.equal(r.before.meddic.C, 2);
  assert.equal(r.before.close_date, "2026-11-06");
  assert.deepEqual(r.summary, ["MEDDIC C 2→3", "close date 2026-11-06→2027-01-31"]);
});

test("buildDealPatch rejects bad input", () => {
  const deal = { meddic: {}, stage: "A" };
  assert.throws(() => buildDealPatch(deal, { meddic: { X: 1 } }));
  assert.throws(() => buildDealPatch(deal, { meddic: { C: 6 } }));
  assert.throws(() => buildDealPatch(deal, { close_date: "31.1.2027" }));
  assert.throws(() => buildDealPatch(deal, { deal_value: -1 }));
  assert.throws(() => buildDealPatch(deal, { stage: " " }));
  assert.deepEqual(buildDealPatch(deal, { stage: "A" }).patch, {});
});

test("buildDealPatch: stage must be in the organization's list and keeps its exact spelling", () => {
  const stages = stageNames([{ name: "In 6M ", order: 0 }, { name: "Proposal 25", order: 1 }]);
  const deal = { meddic: {}, stage: "Prospecting" };
  assert.equal(buildDealPatch(deal, { stage: "in 6m" }, stages).patch.stage, "In 6M ");
  assert.equal(buildNewDeal({ account_name: "A" }, stages).stage, "In 6M ");
  assert.throws(() => buildDealPatch(deal, { stage: "Proposal" }, stages), /In 6M .*Proposal 25/);
  assert.deepEqual(buildDealPatch(deal, { stage: "Prospecting" }, stages).patch, {});
});

test("revertPatch restores before values only for allowed fields", () => {
  assert.deepEqual(revertPatch({ before: { stage: "A", close_date: "2026-01-01", user_id: "x" } }), { stage: "A", close_date: "2026-01-01" });
  assert.throws(() => revertPatch({ before: {} }));
  assert.throws(() => revertPatch(null));
});

import { buildNewDeal, stageNames } from "./lib.mjs";

test("stageNames uses the organization's order, else defaults", () => {
  assert.deepEqual(stageNames([{ name: "B", order: 1 }, { name: "A", order: 0 }]), ["A", "B"]);
  assert.equal(stageNames(null)[0], "Prospecting");
});

test("buildNewDeal: defaults, case-insensitive stage, never scope fields", () => {
  const r = buildNewDeal({ account_name: " Acme ", stage: "discovery", deal_value: 50000, meddic: { C: 3 }, owner: "Mika", organization_id: "x", user_id: "y" });
  assert.deepEqual(r, { account_name: "Acme", stage: "Discovery", deal_owner: "Mika", deal_value: 50000, meddic: { M: 1, E: 1, DC: 1, DP: 1, I: 1, C: 3 } });
  assert.equal(buildNewDeal({ account_name: "B" }).stage, "Prospecting");
  assert.throws(() => buildNewDeal({ account_name: "" }));
  assert.throws(() => buildNewDeal({ account_name: "A", stage: "Nope" }));
  assert.throws(() => buildNewDeal({ account_name: "A", close_date: "1.2.2027" }));
  assert.throws(() => buildNewDeal({ account_name: "A", arr: -5 }));
});

import { rubricPromptText as scaleText } from "./rubric.mjs";
import { MEDDIC_KEYS } from "./lib.mjs";
test("scoring scale covers the six MEDDIC keys with levels 0-5", () => {
  const text = scaleText(MEDDIC_KEYS);
  for (const k of MEDDIC_KEYS) assert.match(text, new RegExp(`^${k} `, "m"));
  assert.match(text, /5 = Proven champion/);
});

import { buildDetailsPatch, buildNextStep } from "./lib.mjs";

const ids = () => { let n = 0; return () => `id${++n}`; };

test("buildDetailsPatch: merges stakeholders by name and sets one primary", () => {
  const deal = { stakeholders: [{ id: "a", name: "Anna", title: "CFO", roleInDeal: "economic_buyer", influenceLevel: 5, attitude: "neutral", businessPriority: "", keyConcern: "", relationshipStrength: 2, actionNeeded: "", isPrimary: true }] };
  const r = buildDetailsPatch(deal, { stakeholders: [{ name: "anna", attitude: "supporter" }, { name: "Pekka", role: "champion", primary: true }] }, { newId: ids(), now: "t" });
  assert.equal(r.patch.stakeholders.length, 2);
  assert.equal(r.patch.stakeholders[0].attitude, "supporter");
  assert.equal(r.patch.stakeholders[0].title, "CFO");
  assert.equal(r.patch.stakeholders[0].isPrimary, false);
  assert.equal(r.patch.stakeholders[1].roleInDeal, "champion");
  assert.equal(r.patch.stakeholders[1].isPrimary, true);
  assert.equal(r.before.stakeholders[0].attitude, "neutral");
  assert.equal(deal.stakeholders[0].attitude, "neutral");
});

test("buildDetailsPatch: implicate pain, notes, company fields, review", () => {
  const deal = { meddpicc_extensions: null, notes: null, company_profile: { fields: [{ id: "f", label: "Industry", value: "" }] } };
  const r = buildDetailsPatch(deal, {
    implicate_pain: { consequence_of_inaction: "Kulut kasvavat", urgency: 4 },
    criterion_notes: { C: "Pekka ajaa" },
    paper_process: 2,
    company_fields: [{ label: "industry", value: "Rakentaminen" }, { label: "ERP System", value: "SAP" }],
    notes: [{ content: "Tapaaminen 15.12.", tags: ["discovery"] }],
    deal_review: { next_best_move: "Sovi EB-tapaaminen" },
  }, { newId: ids(), now: "2026-12-18T00:00:00Z" });
  const ext = r.patch.meddpicc_extensions;
  assert.equal(ext.PP, 2);
  assert.equal(ext.CO, 0);
  assert.equal(ext.implicatePain.consequenceOfInaction, "Kulut kasvavat");
  assert.equal(ext.implicatePain.urgencyScore, 4);
  assert.equal(ext.implicatePain.sixMonthImpact, "");
  assert.equal(ext.criterionNotes.C, "Pekka ajaa");
  assert.deepEqual(r.patch.company_profile.fields.map((f) => f.value), ["Rakentaminen", "SAP"]);
  assert.equal(r.patch.notes[0].type, "meeting");
  assert.equal(r.patch.notes[0].createdAt, "2026-12-18T00:00:00Z");
  assert.equal(r.patch.deal_review.nextBestMove, "Sovi EB-tapaaminen");
  assert.equal(r.before.notes, null);
});

test("buildDetailsPatch rejects bad values, skips no-ops", () => {
  assert.throws(() => buildDetailsPatch({}, { stakeholders: [{ name: "A", role: "boss" }] }, { newId: ids(), now: "t" }));
  assert.throws(() => buildDetailsPatch({}, { implicate_pain: { urgency: 9 } }, { newId: ids(), now: "t" }));
  assert.throws(() => buildDetailsPatch({}, { criterion_notes: { X: "a" } }, { newId: ids(), now: "t" }));
  assert.throws(() => buildDetailsPatch({}, { notes: [{ content: "a", tags: ["nope"] }] }, { newId: ids(), now: "t" }));
  const deal = { company_profile: { fields: [{ id: "f", label: "ERP System", value: "SAP" }] } };
  assert.deepEqual(buildDetailsPatch(deal, { company_fields: [{ label: "ERP System", value: "SAP" }] }, { newId: ids(), now: "t" }).patch, {});
});

test("buildNextStep and revertPatch for detail columns", () => {
  assert.deepEqual(buildNextStep({ title: "Soita Pekalle", due_date: "2027-01-10" }), { title: "Soita Pekalle", type: "task", description: "", status: "planned", due_date: "2027-01-10" });
  assert.throws(() => buildNextStep({ title: "" }));
  assert.throws(() => buildNextStep({ title: "a", type: "lunch" }));
  assert.deepEqual(revertPatch({ before: { notes: null, stakeholders: [] } }), { notes: null, stakeholders: [] });
});
