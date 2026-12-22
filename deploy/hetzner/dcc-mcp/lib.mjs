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
// stages is the organization's list; it is needed only when the stage changes.
export function buildDealPatch(deal, changes, stages = DEFAULT_STAGES) {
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
  if (c.stage !== undefined && c.stage !== deal.stage) {
    const s = matchStage(c.stage, stages);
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
  const allowed = ["meddic", "stage", "close_date", "deal_value", "arr", "stakeholders", "meddpicc_extensions", "company_profile", "notes", "deal_review"];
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
    .map((s) => s.name);
  return names.length ? names : DEFAULT_STAGES;
}

// The organization's own spelling of a stage. DCC compares stage names exactly, so a
// deal must get the name as it is in the list, or its Stage field shows empty.
export function matchStage(input, stages) {
  const want = String(input).trim().toLowerCase();
  const stage = stages.find((s) => s.trim().toLowerCase() === want);
  if (!stage) throw new Error(`stage must be one of: ${stages.join(", ")}`);
  return stage;
}

// Row for a new deal. Organization, team and technical owner are set by DCC's
// enforce_deal_scope trigger, so they are never taken from input.
export function buildNewDeal(input, stages = DEFAULT_STAGES) {
  const i = input || {};
  const name = String(i.account_name ?? "").trim();
  if (!name || name.length > 200) throw new Error("account_name must be 1-200 characters");
  let stage = stages[0];
  if (i.stage !== undefined && String(i.stage).trim()) {
    stage = matchStage(i.stage, stages);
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

// ---- Case details (stakeholders, MEDDPICC texts, company profile, notes, review) ----

export const STAKEHOLDER_ROLES = ["champion", "economic_buyer", "technical_buyer", "blocker", "influencer", "legal_procurement"];
export const ATTITUDES = ["strong_supporter", "supporter", "neutral", "skeptic", "opponent"];
export const NOTE_TYPES = ["meeting", "call", "stakeholder", "coaching", "gut_feel"];
export const NOTE_TAGS = ["discovery", "risk", "next_step", "objection", "champion", "pricing", "procurement"];
export const CRITERIA = ["M", "E", "DC", "DP", "PP", "I", "C", "CO"];
const PAIN_KEYS = { consequence_of_inaction: "consequenceOfInaction", six_month_impact: "sixMonthImpact", twelve_month_impact: "twelveMonthImpact", financial_impact: "financialImpact", strategic_impact: "strategicImpact" };
export const DETAIL_COLUMNS = ["stakeholders", "meddpicc_extensions", "company_profile", "notes", "deal_review"];

function text(v, max = 4000) {
  return String(v ?? "").trim().slice(0, max);
}
function score(v, name, min = 0, max = 5) {
  if (!Number.isInteger(v) || v < min || v > max) throw new Error(`${name} must be an integer ${min}-${max}`);
  return v;
}
function pick(list, v, name) {
  if (!list.includes(v)) throw new Error(`${name} must be one of: ${list.join(", ")}`);
  return v;
}
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// Merges case details into a deal's JSON columns in DCC's own shapes (src/lib/types.ts).
// Stakeholders and company fields merge by name/label (case-insensitive); notes are appended.
// Returns only the columns that change, with their full before values for revert.
export function buildDetailsPatch(deal, d, { newId, now }) {
  const patch = {};
  const summary = [];
  const x = d || {};

  if (x.stakeholders && x.stakeholders.length) {
    const list = Array.isArray(deal.stakeholders) ? deal.stakeholders.map((s) => ({ ...s })) : [];
    for (const s of x.stakeholders) {
      const name = text(s.name, 200);
      if (!name) throw new Error("stakeholder name is required");
      let cur = list.find((p) => String(p.name || "").trim().toLowerCase() === name.toLowerCase());
      const isNew = !cur;
      if (isNew) {
        cur = { id: newId(), name, title: "", roleInDeal: "influencer", influenceLevel: 3, attitude: "neutral", businessPriority: "", keyConcern: "", relationshipStrength: 3, actionNeeded: "" };
        list.push(cur);
      }
      if (s.title !== undefined) cur.title = text(s.title, 200);
      if (s.role !== undefined) cur.roleInDeal = pick(STAKEHOLDER_ROLES, s.role, "stakeholder role");
      if (s.influence !== undefined) cur.influenceLevel = score(s.influence, "influence", 1, 5);
      if (s.attitude !== undefined) cur.attitude = pick(ATTITUDES, s.attitude, "attitude");
      if (s.relationship !== undefined) cur.relationshipStrength = score(s.relationship, "relationship", 1, 5);
      if (s.business_priority !== undefined) cur.businessPriority = text(s.business_priority, 1000);
      if (s.key_concern !== undefined) cur.keyConcern = text(s.key_concern, 1000);
      if (s.action_needed !== undefined) cur.actionNeeded = text(s.action_needed, 1000);
      if (s.phone !== undefined) cur.phone = text(s.phone, 50);
      if (s.email !== undefined) cur.email = text(s.email, 200);
      if (s.primary === true) for (const p of list) p.isPrimary = p === cur;
      summary.push(`${isNew ? "uusi stakeholder" : "stakeholder"} ${name}`);
    }
    if (!same(list, deal.stakeholders)) patch.stakeholders = list;
  }

  const hasExt = x.implicate_pain || x.criterion_notes || x.paper_process !== undefined || x.competition !== undefined;
  if (hasExt) {
    const cur = deal.meddpicc_extensions && typeof deal.meddpicc_extensions === "object" ? deal.meddpicc_extensions : {};
    const ext = {
      PP: 0, CO: 0, ...cur,
      implicatePain: { consequenceOfInaction: "", sixMonthImpact: "", twelveMonthImpact: "", financialImpact: "", strategicImpact: "", urgencyScore: 0, ...(cur.implicatePain || {}) },
      criterionNotes: { ...(cur.criterionNotes || {}) },
    };
    if (x.paper_process !== undefined) ext.PP = score(x.paper_process, "paper_process"), summary.push(`PP ${ext.PP}`);
    if (x.competition !== undefined) ext.CO = score(x.competition, "competition"), summary.push(`CO ${ext.CO}`);
    if (x.implicate_pain) {
      for (const [k, v] of Object.entries(x.implicate_pain)) {
        if (v === undefined) continue;
        if (k === "urgency") ext.implicatePain.urgencyScore = score(v, "urgency");
        else if (PAIN_KEYS[k]) ext.implicatePain[PAIN_KEYS[k]] = text(v);
        else throw new Error(`Unknown implicate_pain field ${k}`);
      }
      summary.push("Implicate Pain");
    }
    if (x.criterion_notes) {
      for (const [k, v] of Object.entries(x.criterion_notes)) {
        if (v === undefined) continue;
        pick(CRITERIA, k, "criterion");
        ext.criterionNotes[k] = text(v);
      }
      summary.push(`kriteerien muistiinpanot ${Object.keys(x.criterion_notes).join(", ")}`);
    }
    if (!same(ext, deal.meddpicc_extensions)) patch.meddpicc_extensions = ext;
  }

  if (x.company_fields && x.company_fields.length) {
    const fields = (deal.company_profile && Array.isArray(deal.company_profile.fields) ? deal.company_profile.fields : []).map((f) => ({ ...f }));
    for (const f of x.company_fields) {
      const label = text(f.label, 100);
      if (!label) throw new Error("company field label is required");
      const cur = fields.find((p) => String(p.label || "").trim().toLowerCase() === label.toLowerCase());
      if (cur) cur.value = text(f.value);
      else fields.push({ id: newId(), label, value: text(f.value) });
    }
    const profile = { ...(deal.company_profile || {}), fields };
    if (!same(profile, deal.company_profile)) patch.company_profile = profile, summary.push(`yritysprofiili ${x.company_fields.map((f) => f.label).join(", ")}`);
  }

  if (x.notes && x.notes.length) {
    const notes = Array.isArray(deal.notes) ? [...deal.notes] : [];
    for (const n of x.notes) {
      const content = text(n.content);
      if (!content) throw new Error("note content is required");
      notes.push({ id: newId(), type: pick(NOTE_TYPES, n.type ?? "meeting", "note type"), content, tags: (n.tags || []).map((t) => pick(NOTE_TAGS, t, "note tag")), createdAt: now });
    }
    patch.notes = notes;
    summary.push(`${x.notes.length} muistiinpano${x.notes.length > 1 ? "a" : ""}`);
  }

  if (x.deal_review) {
    const cur = deal.deal_review && typeof deal.deal_review === "object" ? deal.deal_review : {};
    const review = { mainBlocker: "", nextBestMove: "", recommendation: null, ...cur };
    if (x.deal_review.main_blocker !== undefined) review.mainBlocker = text(x.deal_review.main_blocker);
    if (x.deal_review.next_best_move !== undefined) review.nextBestMove = text(x.deal_review.next_best_move);
    if (!same(review, deal.deal_review)) patch.deal_review = review, summary.push("deal review");
  }

  const before = {};
  for (const k of Object.keys(patch)) before[k] = deal[k] ?? null;
  return { patch, before, after: patch, summary };
}

export const ACTIVITY_TYPES = ["call", "meeting", "email", "task", "follow_up", "demo", "proposal", "contract_review", "other"];

// Row for the deal's next step (DCC shows the earliest open activity as "Next step").
export function buildNextStep(n) {
  const title = text(n && n.title, 300);
  if (!title) throw new Error("next_step title is required");
  const row = { title, type: pick(ACTIVITY_TYPES, n.type ?? "task", "next_step type"), description: text(n.description), status: "planned" };
  if (n.due_date !== undefined) {
    if (!DATE_RE.test(n.due_date) || Number.isNaN(Date.parse(n.due_date))) throw new Error("next_step due_date must be YYYY-MM-DD");
    row.due_date = n.due_date;
  }
  return row;
}
