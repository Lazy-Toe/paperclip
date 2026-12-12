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
