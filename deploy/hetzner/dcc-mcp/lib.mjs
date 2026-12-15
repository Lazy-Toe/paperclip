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

// ---- Direct changes (dcc_apply_change) ----

export const MEDDIC_KEYS = BASE_KEYS;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Build the deals-table patch and a before/after diff from requested changes.
// Only these fields can change: MEDDIC scores, stage, close_date, deal_value, arr.
// Returns { patch, before, after, summary } or throws on invalid input.
export function buildDealPatch(deal, changes) {
  const patch = {};
  const before = {};
  const after = {};
  const summary = [];
  const c = changes || {};

  if (c.meddic && Object.keys(c.meddic).length) {
    const cur = { ...(deal.meddic || {}) };
    const next = { ...cur };
    for (const [k, v] of Object.entries(c.meddic)) {
      if (!MEDDIC_KEYS.includes(k)) throw new Error(`Unknown MEDDIC key ${k}`);
      if (!Number.isInteger(v) || v < 0 || v > 5) throw new Error(`MEDDIC ${k} must be an integer 0-5`);
      if (cur[k] !== v) {
        summary.push(`MEDDIC ${k} ${cur[k] ?? "-"}→${v}`);
        next[k] = v;
      }
    }
    if (JSON.stringify(next) !== JSON.stringify(cur)) {
      patch.meddic = next;
      before.meddic = cur;
      after.meddic = next;
    }
  }
  if (c.stage !== undefined) {
    const s = String(c.stage).trim();
    if (!s || s.length > 100) throw new Error("stage must be 1-100 characters");
    if (s !== deal.stage) Object.assign(patch, { stage: s }), (before.stage = deal.stage), (after.stage = s), summary.push(`vaihe ${deal.stage}→${s}`);
  }
  if (c.close_date !== undefined) {
    if (!DATE_RE.test(c.close_date) || Number.isNaN(Date.parse(c.close_date))) throw new Error("close_date must be YYYY-MM-DD");
    if (c.close_date !== deal.close_date) Object.assign(patch, { close_date: c.close_date }), (before.close_date = deal.close_date), (after.close_date = c.close_date), summary.push(`close date ${deal.close_date}→${c.close_date}`);
  }
  for (const f of ["deal_value", "arr"]) {
    if (c[f] === undefined) continue;
    const v = c[f];
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new Error(`${f} must be a number >= 0`);
    if (v !== deal[f]) Object.assign(patch, { [f]: v }), (before[f] = deal[f]), (after[f] = v), summary.push(`${f === "arr" ? "ARR" : "arvo"} ${deal[f] ?? "-"}→${v}`);
  }
  return { patch, before, after, summary };
}

// The patch that undoes an execution: the recorded "before" values.
export function revertPatch(result) {
  const before = result && typeof result === "object" ? result.before : null;
  if (!before || typeof before !== "object" || !Object.keys(before).length) throw new Error("Execution has no before values to restore");
  const allowed = ["meddic", "stage", "close_date", "deal_value", "arr"];
  const patch = {};
  for (const k of Object.keys(before)) if (allowed.includes(k)) patch[k] = before[k];
  return patch;
}

export const DEFAULT_STAGES = ["Prospecting", "Discovery", "Proposal", "Negotiation", "Commit"];

// Stage names from an organization's pipeline_stages ([{name, order}]), else DCC's defaults.
export function stageNames(pipelineStages) {
  if (!Array.isArray(pipelineStages) || !pipelineStages.length) return DEFAULT_STAGES;
  const names = [...pipelineStages]
    .filter((s) => s && typeof s.name === "string" && s.name.trim())
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map((s) => s.name.trim());
  return names.length ? names : DEFAULT_STAGES;
}

// Row for a new deal. Organization, team and technical owner are set by DCC's
// enforce_deal_scope trigger, so they are never taken from input.
export function buildNewDeal(input, stages = DEFAULT_STAGES) {
  const i = input || {};
  const name = String(i.account_name ?? "").trim();
  if (!name || name.length > 200) throw new Error("account_name must be 1-200 characters");
  let stage = stages[0];
  if (i.stage !== undefined && String(i.stage).trim()) {
    const want = String(i.stage).trim().toLowerCase();
    stage = stages.find((s) => s.toLowerCase() === want);
    if (!stage) throw new Error(`stage must be one of: ${stages.join(", ")}`);
  }
  const row = { account_name: name, stage, deal_owner: String(i.owner ?? "").trim().slice(0, 200) };
  if (i.close_date !== undefined) {
    if (!DATE_RE.test(i.close_date) || Number.isNaN(Date.parse(i.close_date))) throw new Error("close_date must be YYYY-MM-DD");
    row.close_date = i.close_date;
  }
  for (const f of ["deal_value", "arr"]) {
    if (i[f] === undefined) continue;
    if (typeof i[f] !== "number" || !Number.isFinite(i[f]) || i[f] < 0) throw new Error(`${f} must be a number >= 0`);
    row[f] = i[f];
  }
  if (i.meddic && Object.keys(i.meddic).length) {
    const m = { M: 1, E: 1, DC: 1, DP: 1, I: 1, C: 1 };
    for (const [k, v] of Object.entries(i.meddic)) {
      if (v === undefined) continue;
      if (!MEDDIC_KEYS.includes(k)) throw new Error(`Unknown MEDDIC key ${k}`);
      if (!Number.isInteger(v) || v < 0 || v > 5) throw new Error(`MEDDIC ${k} must be an integer 0-5`);
      m[k] = v;
    }
    row.meddic = m;
  }
  return row;
}
