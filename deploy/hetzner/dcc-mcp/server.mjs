// Deal Command Center MCP server for Paperclip agents.
//
// Runs next to Paperclip in the same Docker network (compose profile "dcc") and is
// never published outside it. Paperclip connects to http://dcc-mcp:8080/mcp as a
// remote_http connection with a bearer token.
//
// The server signs in to DCC's Supabase as a dedicated agent user, so every read
// and write goes through DCC's own row-level security. Writes are only proposals
// (agent_proposals, status pending): a human approves them in DCC.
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
import { dealSummary, pipelineSummary, PROPOSAL_TYPES, tokenMatches } from "./lib.mjs";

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
  ", user_id, competition_present, meddpicc_extensions, stakeholders, notes, deal_review, sql_gate, created_at, updated_at";

function ok(value) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}
function fail(message) {
  return { content: [{ type: "text", text: message }], isError: true };
}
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
              "a viewer can only read, a manager can propose on its team's deals.",
          );
        }
        return ok({ proposal: data, note: "Pending human approval in Deal Command Center." });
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
