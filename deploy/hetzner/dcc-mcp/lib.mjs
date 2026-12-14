// Pure helpers for the DCC MCP server: no network, no Supabase. Tested in lib.test.mjs.

// Same defaults as Deal Command Center (src/lib/meddic.ts). An organization can
// override them in DCC; these are only used to give the agent a comparable number.
export const DEFAULT_STAGE_MULTIPLIERS = {
  Prospecting: 0.4,
  Discovery: 0.6,
  Proposal: 0.75,
  Negotiation: 0.85,
  Commit: 0.95,
};
export const DEFAULT_WEIGHTS = { meddpicc: 0.7, stage: 0.3 };

const BASE_KEYS = ["M", "E", "DC", "DP", "I", "C"];

// Proposal types accepted by the agent_proposals table (CHECK constraint).
export const PROPOSAL_TYPES = [
  "task",
  "meddpicc_update",
  "message_draft",
  "meeting_agenda",
  "stage_move",
  "risk_flag",
  "daily_brief_item",
];

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

// Score over the six base MEDDIC criteria (0-5 each, max 30). The DCC UI can add
// PP/CO extensions per organization; those are returned separately, not mixed in here.
export function meddicScore(meddic) {
  const m = meddic && typeof meddic === "object" ? meddic : {};
  const raw = BASE_KEYS.reduce((s, k) => s + num(m[k]), 0);
  return { raw, max: 30, percent: Math.round((raw / 30) * 1000) / 10 };
}

export function baseWinProbability(meddicPercent, stage) {
  const mult = DEFAULT_STAGE_MULTIPLIERS[stage] ?? 0.5;
  const p = (meddicPercent / 100) * DEFAULT_WEIGHTS.meddpicc + mult * DEFAULT_WEIGHTS.stage;
  return Math.round(p * 1000) / 1000;
}

// Compact view of a deal row for list results.
export function dealSummary(d) {
  const score = meddicScore(d.meddic);
  const winProbability = baseWinProbability(score.percent, d.stage);
  return {
    id: d.id,
    account: d.account_name,
    owner: d.deal_owner,
    stage: d.stage,
    value: d.deal_value,
    arr: d.arr,
    closeDate: d.close_date,
    stageChangedAt: d.stage_changed_at,
    archived: d.archived,
    meddic: d.meddic,
    meddicPercent: score.percent,
    baseWinProbability: winProbability,
    weightedValue: Math.round(num(d.deal_value) * winProbability),
  };
}

export function pipelineSummary(deals) {
  const byStage = {};
  let total = 0;
  let weighted = 0;
  for (const d of deals) {
    const s = dealSummary(d);
    const row = (byStage[s.stage] ||= { count: 0, value: 0, weightedValue: 0 });
    row.count += 1;
    row.value += num(s.value);
    row.weightedValue += s.weightedValue;
    total += num(s.value);
    weighted += s.weightedValue;
  }
  return { dealCount: deals.length, totalValue: total, weightedValue: weighted, byStage };
}

// Constant-time comparison of the bearer token.
export function tokenMatches(header, expected) {
  if (!expected) return false;
  const got = typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7) : "";
  const a = Buffer.from(got);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
