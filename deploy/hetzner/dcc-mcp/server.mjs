// Deal Command Center MCP server for Paperclip agents.
//
// Runs next to Paperclip in the same Docker network (compose profile "dcc") and is
// never published outside it. Paperclip connects to http://dcc-mcp:8080/mcp as a
// remote_http connection with a bearer token.
//
// The server signs in to DCC's Supabase as a dedicated agent user, so every read
// and write goes through DCC's own row-level security (the agent user's DCC role
// decides what it may see and change). Writes are either proposals (pending, a
// human approves in DCC) or direct changes via dcc_apply_change, which snapshot
// the deal first and log every change to agent_executions and the deal history
// (activity_log) with before/after values, so dcc_revert_change can undo it.
//
// Environment:
//   DCC_SUPABASE_URL        https://<project-ref>.supabase.co
//   DCC_SUPABASE_ANON_KEY   the project's publishable (anon) key
//   DCC_AGENT_EMAIL         the agent user's email
//   DCC_AGENT_PASSWORD      the agent user's password
//   DCC_MCP_TOKEN           bearer token Paperclip sends (openssl rand -hex 32)
//   PORT                    default 8080

import http from "node:http";
import { createClient } from "@supabase/supabase-js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { dealSummary, pipelineSummary, PROPOSAL_TYPES, tokenMatches, buildDealPatch, revertPatch, MEDDIC_KEYS, buildNewDeal, stageNames, buildDetailsPatch, buildNextStep, DETAIL_COLUMNS, STAKEHOLDER_ROLES, ATTITUDES, NOTE_TYPES, NOTE_TAGS, CRITERIA, ACTIVITY_TYPES } from "./lib.mjs";
import { randomUUID } from "node:crypto";
import { rubricPromptText } from "./rubric.mjs";

// DCC's 0-5 scale for the scores an agent may set, so a 3 means the same as on the case page.
const SCORING_HINT =
  " Score MEDDIC by DCC's scale: give the highest level whose evidence the source fully shows, 0 = not assessed; never raise a score without evidence.\n" +
  rubricPromptText(MEDDIC_KEYS);

const env = process.env;
for (const k of ["DCC_SUPABASE_URL", "DCC_SUPABASE_ANON_KEY", "DCC_AGENT_EMAIL", "DCC_AGENT_PASSWORD", "DCC_MCP_TOKEN"]) {
  if (!env[k]) {
    console.error(`dcc-mcp: ${k} is not set`);
    process.exit(1);
  }
}
const PORT = Number(env.PORT || 8080);
const MAX_BODY = 1024 * 1024;

const supabase = createClient(env.DCC_SUPABASE_URL, env.DCC_SUPABASE_ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: true },
});

let signIn = null;
async function db() {
  const { data } = await supabase.auth.getSession();
  if (data.session) return supabase;
  signIn ||= supabase.auth
    .signInWithPassword({ email: env.DCC_AGENT_EMAIL, password: env.DCC_AGENT_PASSWORD })
    .finally(() => { signIn = null; });
  const { error } = await signIn;
  if (error) throw new Error(`DCC sign-in failed: ${error.message}`);
  return supabase;
}

const DEAL_LIST_COLUMNS =
  "id, account_name, deal_owner, stage, deal_value, arr, close_date, stage_changed_at, archived, meddic";
const DEAL_DETAIL_COLUMNS =
  DEAL_LIST_COLUMNS +
  ", user_id, competition_present, meddpicc_extensions, stakeholders, notes, deal_review, company_profile, sql_gate, created_at, updated_at";

function ok(value) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}
function fail(message) {
  return { content: [{ type: "text", text: message }], isError: true };
}
async function agentUserId(c) {
  const { data } = await c.auth.getSession();
  if (!data.session) throw new Error("not signed in");
  return data.session.user.id;
}

// The agent user sees only its own organization. A failed read must not fall back to
// DCC's default stages: the deal would get a stage the organization does not have.
async function orgStages(c) {
  const { data, error } = await c.from("organizations").select("pipeline_stages").limit(1).maybeSingle();
  if (error) throw error;
  return stageNames(data && data.pipeline_stages);
}

const DEAL_CHANGE_COLUMNS = "id, account_name, user_id, organization_id, team_id, stage, close_date, deal_value, arr, meddic";

async function guarded(fn) {
  try {
    return await fn();
  } catch (e) {
    return fail(String(e && e.message ? e.message : e));
  }
}

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

function buildServer() {
  const server = new McpServer({ name: "deal-command-center", version: "0.1.0" });

  server.registerTool(
    "dcc_list_deals",
    {
      title: "List deals",
      description:
        "List Deal Command Center deals the agent user can see, with MEDDIC score (6 base criteria, 0-5 each), " +
        "base win probability (DCC default weights: 70% MEDDIC, 30% stage) and weighted value.",
      inputSchema: {
        stage: z.string().optional().describe("Only this stage, e.g. Discovery, Proposal, Negotiation, Commit"),
        include_archived: z.boolean().optional().describe("Include archived deals (default false)"),
        limit: z.number().int().min(1).max(200).optional().describe("Max rows (default 50)"),
      },
      annotations: READ,
    },
    ({ stage, include_archived, limit }) =>
      guarded(async () => {
        let q = (await db()).from("deals").select(DEAL_LIST_COLUMNS).order("close_date", { ascending: true }).limit(limit ?? 50);
        if (stage) q = q.eq("stage", stage);
        if (!include_archived) q = q.eq("archived", false);
        const { data, error } = await q;
        if (error) throw error;
        return ok(data.map(dealSummary));
      }),
  );

  server.registerTool(
    "dcc_get_deal",
    {
      title: "Get deal",
      description: "Full detail of one deal: MEDDIC, stakeholders, notes, review, open activities and pending agent proposals.",
      inputSchema: { deal_id: z.string().uuid() },
      annotations: READ,
    },
    ({ deal_id }) =>
      guarded(async () => {
        const c = await db();
        const { data: deal, error } = await c.from("deals").select(DEAL_DETAIL_COLUMNS).eq("id", deal_id).maybeSingle();
        if (error) throw error;
        if (!deal) return fail("Deal not found or not visible to the agent user.");
        const [acts, props] = await Promise.all([
          c.from("activities").select("id, type, title, description, status, due_date, completed_at").eq("deal_id", deal_id).order("due_date", { ascending: true }).limit(50),
          c.from("agent_proposals").select("id, type, payload, reason, confidence, status, created_at").eq("deal_id", deal_id).eq("status", "pending").limit(50),
        ]);
        const { user_id, ...rest } = deal;
        return ok({
          ...dealSummary(deal),
          detail: rest,
          activities: acts.error ? { error: acts.error.message } : acts.data,
          pendingProposals: props.error ? { error: props.error.message } : props.data,
        });
      }),
  );

  server.registerTool(
    "dcc_scoring_scale",
    {
      title: "MEDDPICC scoring scale",
      description:
        "What each score 0-5 means for every MEDDPICC criterion (M, E, DC, DP, PP, I, C, CO) and for customer urgency, " +
        "as shown on DCC's case page. Read it before judging or explaining scores.",
      inputSchema: {},
      annotations: READ,
    },
    () => guarded(async () => ok({ scale: rubricPromptText() })),
  );

  server.registerTool(
    "dcc_pipeline_summary",
    {
      title: "Pipeline summary",
      description: "Deal count, total and weighted value per stage over open (non-archived) deals visible to the agent user.",
      inputSchema: {},
      annotations: READ,
    },
    () =>
      guarded(async () => {
        const { data, error } = await (await db()).from("deals").select(DEAL_LIST_COLUMNS).eq("archived", false).limit(1000);
        if (error) throw error;
        return ok(pipelineSummary(data));
      }),
  );

  server.registerTool(
    "dcc_list_proposals",
    {
      title: "List agent proposals",
      description: "Agent proposals in DCC and their status (pending, approved, rejected, executed, ...).",
      inputSchema: {
        status: z.enum(["pending", "approved", "rejected", "executed", "failed", "expired", "snoozed"]).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      annotations: READ,
    },
    ({ status, limit }) =>
      guarded(async () => {
        let q = (await db()).from("agent_proposals").select("id, deal_id, type, payload, reason, confidence, status, created_at").order("created_at", { ascending: false }).limit(limit ?? 50);
        if (status) q = q.eq("status", status);
        const { data, error } = await q;
        if (error) throw error;
        return ok(data);
      }),
  );

  server.registerTool(
    "dcc_propose_change",
    {
      title: "Propose a change to a deal",
      description:
        "Create a pending proposal on a deal for a human to approve in Deal Command Center. Nothing on the deal changes until approved. " +
        "Types: task, meddpicc_update (payload e.g. {\"C\": 3, \"why\": \"...\"}), message_draft, meeting_agenda, stage_move ({\"to\": \"Proposal\"}), risk_flag, daily_brief_item.",
      inputSchema: {
        deal_id: z.string().uuid(),
        type: z.enum(PROPOSAL_TYPES),
        payload: z.record(z.any()).describe("Type-specific content"),
        reason: z.string().min(10).max(2000).describe("Why the agent proposes this, with evidence"),
        confidence: z.number().min(0).max(1),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ deal_id, type, payload, reason, confidence }) =>
      guarded(async () => {
        const c = await db();
        const { data: deal, error } = await c.from("deals").select("id, user_id, organization_id, team_id").eq("id", deal_id).maybeSingle();
        if (error) throw error;
        if (!deal) return fail("Deal not found or not visible to the agent user.");
        const { data, error: insErr } = await c
          .from("agent_proposals")
          .insert({
            deal_id,
            organization_id: deal.organization_id,
            team_id: deal.team_id,
            owner_user_id: deal.user_id,
            type,
            payload,
            reason,
            confidence,
            source: "manual",
            trigger_ref: "paperclip",
            status: "pending",
          })
          .select("id, status")
          .single();
        if (insErr) {
          return fail(
            `DCC refused the proposal (${insErr.message}). The agent user's DCC role may not allow proposals on this deal; ` +
              "a viewer can only read, a manager can propose and change its team's deals.",
          );
        }
        return ok({ proposal: data, note: "Pending human approval in Deal Command Center." });
      }),
  );

  server.registerTool(
    "dcc_apply_change",
    {
      title: "Change a deal directly (logged, revertible)",
      description:
        "Apply a change to a deal now, without human approval. Allowed fields only: MEDDIC scores (M, E, DC, DP, I, C; integers 0-5), " +
        "stage, close_date (YYYY-MM-DD), deal_value, arr. Optionally add a note to the deal history. " +
        "Every change is snapshotted first and logged with before/after values to the deal history and agent_executions; " +
        "dcc_revert_change undoes it. Cannot delete, archive or reassign deals; use dcc_create_deal for a new deal and dcc_update_details for stakeholders, MEDDPICC texts, company profile, notes and next step." +
        SCORING_HINT,
      inputSchema: {
        deal_id: z.string().uuid(),
        changes: z
          .object({
            meddic: z.object(Object.fromEntries(MEDDIC_KEYS.map((k) => [k, z.number().int().min(0).max(5).optional()]))).optional(),
            stage: z.string().optional().describe("One of the organization's pipeline stages"),
            close_date: z.string().optional(),
            deal_value: z.number().optional(),
            arr: z.number().optional(),
          })
          .describe("Only the fields to change"),
        note: z.string().max(4000).optional().describe("Note for the deal history, e.g. a summary of the email"),
        reason: z.string().min(10).max(2000).describe("Why, with evidence from the source"),
        source_ref: z.string().max(300).optional().describe("Where this came from, e.g. email subject and date"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ deal_id, changes, note, reason, source_ref }) =>
      guarded(async () => {
        const c = await db();
        const uid = await agentUserId(c);
        const { data: deal, error } = await c.from("deals").select(DEAL_CHANGE_COLUMNS).eq("id", deal_id).maybeSingle();
        if (error) throw error;
        if (!deal) return fail("Deal not found or not visible to the agent user.");
        const meddic = changes.meddic ? Object.fromEntries(Object.entries(changes.meddic).filter(([, v]) => v !== undefined)) : undefined;
        const stages = changes.stage === undefined ? undefined : await orgStages(c);
        const { patch, before, after, summary } = buildDealPatch(deal, { ...changes, meddic }, stages);
        const changed = Object.keys(patch).length > 0;
        if (!changed && !note) return fail("Nothing to change: the values are already the same and no note was given.");

        const warnings = [];
        if (changed) {
          const snap = await c.from("deal_snapshots").insert({ user_id: uid, deal_id, label: "Before agent change", deal_data: deal });
          if (snap.error) warnings.push(`snapshot not saved: ${snap.error.message}`);

          const { data: upd, error: updErr } = await c.from("deals").update(patch).eq("id", deal_id).select("id");
          if (updErr) return fail(`DCC refused the change: ${updErr.message}`);
          if (!upd || upd.length === 0) {
            return fail("DCC refused the change: the agent user's role may not edit this deal (needs manager in the deal's team, or admin).");
          }
        }

        const payload = { changes: patch, note: note || null, reason, source_ref: source_ref || null };
        const result = { before, after };
        let executionId = null;
        if (changed) {
          const type = patch.meddic ? "meddpicc_update" : "stage_move";
          const now = new Date().toISOString();
          const prop = await c
            .from("agent_proposals")
            .insert({
              deal_id, organization_id: deal.organization_id, team_id: deal.team_id, owner_user_id: deal.user_id,
              type, payload, reason, confidence: 1, source: "manual", trigger_ref: "paperclip:auto",
              status: "executed", executed_at: now, executed_by: uid, execution_result: result,
            })
            .select("id")
            .single();
          if (prop.error) warnings.push(`agent_proposals log failed: ${prop.error.message}`);
          else {
            const ex = await c
              .from("agent_executions")
              .insert({
                proposal_id: prop.data.id, deal_id, organization_id: deal.organization_id, action_type: "field_update",
                payload, result, executed_by: uid, permission_level: 5, source: "mcp",
              })
              .select("id")
              .single();
            if (ex.error) warnings.push(`agent_executions log failed: ${ex.error.message}`);
            else executionId = ex.data.id;
          }
        }

        const description = [
          "Agentti" + (source_ref ? ` (${source_ref})` : ""),
          summary.length ? summary.join(", ") : null,
          note ? `Muistiinpano: ${note}` : null,
          `Peruste: ${reason}`,
        ].filter(Boolean).join(" · ");
        const log = await c.from("activity_log").insert({
          deal_id, user_id: uid, action_type: changed ? "agent_update" : "agent_note", description,
          metadata: { ...result, execution_id: executionId, source_ref: source_ref || null },
        });
        if (log.error) warnings.push(`deal history log failed: ${log.error.message}`);

        return ok({ applied: changed, summary, before, after, executionId, warnings });
      }),
  );

  server.registerTool(
    "dcc_create_deal",
    {
      title: "Create a new deal in the pipeline (logged)",
      description:
        "Create a new deal (case) in Deal Command Center's pipeline now, without human approval. " +
        "Use this when the source describes a new opportunity that is not yet in DCC; check dcc_list_deals first. " +
        "Refuses if an open deal with the same account name exists (then use dcc_apply_change), unless allow_duplicate is true. " +
        "stage must be one of the organization's pipeline stages (default: the first). Organization, team and technical owner " +
        "are set by DCC. The creation is logged to the deal history." +
        SCORING_HINT,
      inputSchema: {
        account_name: z.string().min(1).max(200).describe("Customer or case name"),
        owner: z.string().max(200).optional().describe("Deal owner's name as shown in DCC, e.g. the sender's first name"),
        stage: z.string().optional(),
        close_date: z.string().optional().describe("YYYY-MM-DD; DCC defaults to today"),
        deal_value: z.number().optional(),
        arr: z.number().optional(),
        meddic: z.object(Object.fromEntries(MEDDIC_KEYS.map((k) => [k, z.number().int().min(0).max(5).optional()]))).optional(),
        note: z.string().max(4000).optional().describe("Note for the deal history, e.g. a summary of the email"),
        reason: z.string().min(10).max(2000).describe("Why, with evidence from the source"),
        source_ref: z.string().max(300).optional().describe("Where this came from, e.g. email subject and date"),
        allow_duplicate: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (input) =>
      guarded(async () => {
        const c = await db();
        const uid = await agentUserId(c);
        const row = buildNewDeal(input, await orgStages(c));
        if (!input.allow_duplicate) {
          const dup = await c.from("deals").select("id, account_name").eq("archived", false).ilike("account_name", row.account_name).limit(1);
          if (dup.error) throw dup.error;
          if (dup.data && dup.data.length) {
            return fail(`An open deal "${dup.data[0].account_name}" already exists (id ${dup.data[0].id}). Use dcc_apply_change, or set allow_duplicate.`);
          }
        }
        const { data: created, error } = await c.from("deals").insert({ ...row, user_id: uid }).select(DEAL_CHANGE_COLUMNS).single();
        if (error) return fail(`DCC refused to create the deal: ${error.message} (the agent user needs role manager, sales_rep or admin).`);

        const warnings = [];
        const description = [
          "Agentti loi diilin" + (input.source_ref ? ` (${input.source_ref})` : ""),
          `${created.account_name}, vaihe ${created.stage}`,
          input.note ? `Muistiinpano: ${input.note}` : null,
          `Peruste: ${input.reason}`,
        ].filter(Boolean).join(" · ");
        const log = await c.from("activity_log").insert({
          deal_id: created.id, user_id: uid, action_type: "agent_create", description,
          metadata: { after: created, source_ref: input.source_ref || null },
        });
        if (log.error) warnings.push(`deal history log failed: ${log.error.message}`);
        return ok({ created: dealSummary(created), deal_id: created.id, warnings, undo: "Archive the deal in DCC if it was created by mistake." });
      }),
  );

  server.registerTool(
    "dcc_update_details",
    {
      title: "Fill in a deal's case details (logged, revertible)",
      description:
        "Write case details from a source (e.g. an email) into a deal's DCC tabs, without human approval: " +
        "stakeholders (merged by name; new ones added), MEDDPICC texts (Implicate Pain, per-criterion notes, Paper Process and Competition scores), " +
        "company profile fields (merged by label, e.g. Industry, Organization, ERP System), notes (appended), deal review " +
        "(main blocker, next best move) and the next step (a planned activity). Give only what the source states; do not invent. " +
        "Snapshot and before/after values are logged; dcc_revert_change undoes the field changes (a created next step stays, delete it in DCC).",
      inputSchema: {
        deal_id: z.string().uuid(),
        stakeholders: z.array(z.object({
          name: z.string().min(1).max(200),
          title: z.string().max(200).optional(),
          role: z.enum(STAKEHOLDER_ROLES).optional(),
          influence: z.number().int().min(1).max(5).optional(),
          attitude: z.enum(ATTITUDES).optional(),
          relationship: z.number().int().min(1).max(5).optional().describe("Relationship strength 1-5"),
          business_priority: z.string().max(1000).optional(),
          key_concern: z.string().max(1000).optional(),
          action_needed: z.string().max(1000).optional(),
          phone: z.string().max(50).optional(),
          email: z.string().max(200).optional(),
          primary: z.boolean().optional().describe("The deal's main contact"),
        })).max(30).optional(),
        implicate_pain: z.object({
          consequence_of_inaction: z.string().max(4000).optional(),
          six_month_impact: z.string().max(4000).optional(),
          twelve_month_impact: z.string().max(4000).optional(),
          financial_impact: z.string().max(4000).optional(),
          strategic_impact: z.string().max(4000).optional(),
          urgency: z.number().int().min(0).max(5).optional(),
        }).optional(),
        criterion_notes: z.object(Object.fromEntries(CRITERIA.map((k) => [k, z.string().max(4000).optional()]))).optional()
          .describe("Free-text notes per MEDDPICC criterion: M, E, DC, DP, PP, I, C, CO"),
        paper_process: z.number().int().min(0).max(5).optional(),
        competition: z.number().int().min(0).max(5).optional(),
        company_fields: z.array(z.object({ label: z.string().min(1).max(100), value: z.string().max(4000) })).max(30).optional(),
        notes: z.array(z.object({
          content: z.string().min(1).max(4000),
          type: z.enum(NOTE_TYPES).optional(),
          tags: z.array(z.enum(NOTE_TAGS)).optional(),
        })).max(10).optional(),
        deal_review: z.object({ main_blocker: z.string().max(4000).optional(), next_best_move: z.string().max(4000).optional() }).optional(),
        next_step: z.object({
          title: z.string().min(1).max(300),
          type: z.enum(ACTIVITY_TYPES).optional(),
          due_date: z.string().optional().describe("YYYY-MM-DD"),
          description: z.string().max(4000).optional(),
        }).optional(),
        reason: z.string().min(10).max(2000).describe("Why, with evidence from the source"),
        source_ref: z.string().max(300).optional().describe("Where this came from, e.g. email subject and date"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (input) =>
      guarded(async () => {
        const c = await db();
        const uid = await agentUserId(c);
        const { deal_id, reason, source_ref } = input;
        const { data: deal, error } = await c.from("deals").select(DEAL_CHANGE_COLUMNS + ", " + DETAIL_COLUMNS.join(", ")).eq("id", deal_id).maybeSingle();
        if (error) throw error;
        if (!deal) return fail("Deal not found or not visible to the agent user.");
        const { patch, before, after, summary } = buildDetailsPatch(deal, input, { newId: randomUUID, now: new Date().toISOString() });
        const nextStep = input.next_step ? buildNextStep(input.next_step) : null;
        const changed = Object.keys(patch).length > 0;
        if (!changed && !nextStep) return fail("Nothing to change: the values are already the same.");

        const warnings = [];
        let executionId = null;
        if (changed) {
          const snap = await c.from("deal_snapshots").insert({ user_id: uid, deal_id, label: "Before agent change", deal_data: deal });
          if (snap.error) warnings.push(`snapshot not saved: ${snap.error.message}`);
          const { data: upd, error: updErr } = await c.from("deals").update(patch).eq("id", deal_id).select("id");
          if (updErr) return fail(`DCC refused the change: ${updErr.message}`);
          if (!upd || upd.length === 0) return fail("DCC refused the change: the agent user's role may not edit this deal (needs manager in the deal's team, or admin).");

          const payload = { changes: Object.keys(patch), reason, source_ref: source_ref || null };
          const now = new Date().toISOString();
          const prop = await c.from("agent_proposals").insert({
            deal_id, organization_id: deal.organization_id, team_id: deal.team_id, owner_user_id: deal.user_id,
            type: "meddpicc_update", payload, reason, confidence: 1, source: "manual", trigger_ref: "paperclip:auto",
            status: "executed", executed_at: now, executed_by: uid, execution_result: { summary },
          }).select("id").single();
          if (prop.error) warnings.push(`agent_proposals log failed: ${prop.error.message}`);
          else {
            const ex = await c.from("agent_executions").insert({
              proposal_id: prop.data.id, deal_id, organization_id: deal.organization_id, action_type: "field_update",
              payload, result: { before, after }, executed_by: uid, permission_level: 5, source: "mcp",
            }).select("id").single();
            if (ex.error) warnings.push(`agent_executions log failed: ${ex.error.message}`);
            else executionId = ex.data.id;
          }
        }

        let activityId = null;
        if (nextStep) {
          const act = await c.from("activities").insert({
            ...nextStep, deal_id, organization_id: deal.organization_id, team_id: deal.team_id, user_id: uid, owner_id: deal.user_id,
          }).select("id").single();
          if (act.error) warnings.push(`next step not saved: ${act.error.message}`);
          else activityId = act.data.id, summary.push(`next step: ${nextStep.title}`);
        }

        const log = await c.from("activity_log").insert({
          deal_id, user_id: uid, action_type: "agent_update",
          description: ["Agentti" + (source_ref ? ` (${source_ref})` : ""), summary.join(", "), `Peruste: ${reason}`].join(" · "),
          metadata: { before, after, execution_id: executionId, activity_id: activityId, source_ref: source_ref || null },
        });
        if (log.error) warnings.push(`deal history log failed: ${log.error.message}`);
        return ok({ applied: changed, summary, executionId, activityId, warnings });
      }),
  );

  server.registerTool(
    "dcc_revert_change",
    {
      title: "Undo a direct change",
      description: "Restore the before values of an earlier dcc_apply_change or dcc_update_details (by its executionId) and log the revert.",
      inputSchema: { execution_id: z.string().uuid(), reason: z.string().min(5).max(2000) },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ execution_id, reason }) =>
      guarded(async () => {
        const c = await db();
        const uid = await agentUserId(c);
        const { data: ex, error } = await c.from("agent_executions").select("id, proposal_id, deal_id, organization_id, result, action_type").eq("id", execution_id).maybeSingle();
        if (error) throw error;
        if (!ex) return fail("Execution not found or not visible.");
        if (ex.action_type !== "field_update") return fail("Only field_update executions can be reverted.");
        const patch = revertPatch(ex.result);
        const { data: upd, error: updErr } = await c.from("deals").update(patch).eq("id", ex.deal_id).select("id");
        if (updErr) return fail(`DCC refused the revert: ${updErr.message}`);
        if (!upd || upd.length === 0) return fail("DCC refused the revert (role).");
        const warnings = [];
        const rev = await c.from("agent_executions").insert({
          proposal_id: ex.proposal_id, deal_id: ex.deal_id, organization_id: ex.organization_id, action_type: "revert",
          payload: { reverts: execution_id, reason }, result: { restored: patch }, executed_by: uid, permission_level: 5, source: "mcp",
        });
        if (rev.error) warnings.push(`agent_executions log failed: ${rev.error.message}`);
        const log = await c.from("activity_log").insert({
          deal_id: ex.deal_id, user_id: uid, action_type: "agent_revert",
          description: `Agentti perui muutoksen · Peruste: ${reason}`, metadata: { reverts: execution_id, restored: patch },
        });
        if (log.error) warnings.push(`deal history log failed: ${log.error.message}`);
        return ok({ reverted: execution_id, restored: patch, warnings });
      }),
  );

  return server;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error("body too large"), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve(undefined);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Object.assign(new Error("invalid JSON"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const httpServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/healthz") return send(res, 200, { ok: true });
  if (url.pathname !== "/mcp") return send(res, 404, { error: "not_found" });
  if (!tokenMatches(req.headers.authorization, env.DCC_MCP_TOKEN)) return send(res, 401, { error: "unauthorized" });
  if (req.method !== "POST") {
    // Stateless server: no SSE stream or session to resume or delete.
    return send(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
  }
  try {
    const body = await readBody(req);
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (e) {
    if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : "server_error" });
    if (!e.status) console.error("dcc-mcp:", e);
  }
});

httpServer.listen(PORT, "0.0.0.0", () => console.log(`dcc-mcp listening on :${PORT}`));
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => httpServer.close(() => process.exit(0)));
