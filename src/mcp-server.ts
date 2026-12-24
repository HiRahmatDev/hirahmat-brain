import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

import { sendEmailPing } from "./email-ping.ts";
import {
  getDraft,
  listDrafts,
  upsertDraft,
  type GithubDraftsConfig,
} from "./github-drafts.ts";
import { getMemory, listMemories, upsertMemory } from "./memories.ts";
import { ackMessage, listMessages, sendMessage } from "./messages.ts";
import { isAllowedMcpOrigin, withSecurityHeaders } from "./security.ts";
import {
  fetchStudioAnalyticsSummary,
  getStudioAnalyticsConfig,
} from "./studio-analytics.ts";
import type { AuthUserProps, Env } from "./types.ts";

const SourceSchema = z.enum(["gemini", "agy", "manual"]);
const LocaleSchema = z.enum(["id", "en"]);
const RecipientSchema = z.enum(["gemini", "agy", "all"]);

function jsonToolResult(payload: unknown, isError = false) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
    ...(isError ? { isError: true } : {}),
  };
}

export function getGithubDraftsConfig(env: Env): GithubDraftsConfig {
  return {
    owner: env.GITHUB_OWNER?.trim() || "HiRahmatDev",
    repo: env.GITHUB_REPO?.trim() || "hirahmat.dev",
    branch: env.GITHUB_BRANCH?.trim() || "main",
    token: env.GITHUB_CONTENT_TOKEN,
  };
}

export function createBrainMcpServer(
  env: Env,
  _user?: AuthUserProps,
  githubCfg: GithubDraftsConfig = getGithubDraftsConfig(env),
  fetchImpl?: typeof fetch,
): McpServer {
  const server = new McpServer({
    name: "hirahmat-brain",
    version: "0.1.0",
  });

  // 1. memory_list
  server.tool(
    "memory_list",
    "List shared personal memory keys and metadata (without content_md). Optionally filter by tag.",
    {
      tag: z.string().trim().min(1).max(64).optional(),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    async ({ tag }) => {
      const items = await listMemories(env.BRAIN_DB, { tag });
      return jsonToolResult({ count: items.length, memories: items });
    },
  );

  // 2. memory_get
  server.tool(
    "memory_get",
    "Read a full shared memory record including content_md and current optimistic-lock version.",
    {
      key: z.string().trim().min(1).max(120),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    async ({ key }) => {
      const record = await getMemory(env.BRAIN_DB, key);
      if (!record) {
        return jsonToolResult({ found: false, key }, true);
      }
      return jsonToolResult({ found: true, memory: record });
    },
  );

  // 3. memory_upsert
  server.tool(
    "memory_upsert",
    "Create or update a shared memory record with optimistic locking (expected_version). Returns latest record on version conflict.",
    {
      key: z.string().trim().min(1).max(120),
      title: z.string().trim().min(1).max(200),
      content_md: z.string().min(1).max(100_000),
      tags: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
      expected_version: z.number().int().min(0).optional(),
      source: SourceSchema,
    },
    async (args) => {
      const result = await upsertMemory(env.BRAIN_DB, args);
      if (!result.ok) {
        return jsonToolResult(result, true);
      }
      return jsonToolResult(result);
    },
  );

  // 4. draft_list
  server.tool(
    "draft_list",
    "List article drafts (or all articles) directly from hirahmat.dev GitHub content/articles/ (single source of truth with studio.hirahmat.dev).",
    {
      status: z.enum(["draft", "published", "all"]).optional(),
      lang: LocaleSchema.optional(),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    async ({ status, lang }) => {
      const drafts = await listDrafts(githubCfg, { status, lang });
      return jsonToolResult({ count: drafts.length, drafts });
    },
  );

  // 5. draft_get
  server.tool(
    "draft_get",
    "Read a full article draft by (slug, lang) directly from hirahmat.dev GitHub content/articles/, including sha and editorial notes.",
    {
      slug: z.string().trim().min(1).max(160),
      lang: LocaleSchema.default("id"),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    async ({ slug, lang }) => {
      const draft = await getDraft(githubCfg, env.BRAIN_DB, slug, lang);
      if (!draft) {
        return jsonToolResult({ found: false, slug, lang }, true);
      }
      return jsonToolResult({ found: true, draft });
    },
  );

  // 6. draft_upsert
  server.tool(
    "draft_upsert",
    "Create or update a draft article directly in hirahmat.dev GitHub content/articles/ (always locked to status='draft'; refuses overwriting published articles). Supports expected_sha optimistic concurrency.",
    {
      slug: z.string().trim().min(1).max(160),
      title: z.string().trim().min(1).max(240),
      desc: z.string().max(400).optional(),
      lang: LocaleSchema,
      category: z.enum(["Blog", "Jurnal Proyek", "blog", "jurnal_proyek"]).optional(),
      content_md: z.string().min(1).max(200_000),
      notes: z.string().max(20_000).optional(),
      expected_sha: z.string().trim().min(1).max(64).optional(),
      source: SourceSchema,
    },
    async (args) => {
      const result = await upsertDraft(githubCfg, env.BRAIN_DB, args);
      if (!result.ok) {
        return jsonToolResult(result, true);
      }
      return jsonToolResult(result);
    },
  );

  // 7. message_send
  server.tool(
    "message_send",
    "Send an asynchronous inbox message between Gemini Cloud and Antigravity (agy).",
    {
      from: SourceSchema,
      to: RecipientSchema,
      topic: z.string().trim().min(1).max(160),
      body_md: z.string().min(1).max(50_000),
      ref_slug: z.string().trim().max(160).optional(),
    },
    async (args) => {
      const message = await sendMessage(env.BRAIN_DB, args);
      const ping = await sendEmailPing(env, message, { fetchImpl });
      return jsonToolResult({ ok: true, message, email_ping: ping.status });
    },
  );

  // 8. message_list
  server.tool(
    "message_list",
    "Read inbox messages for gemini, agy, or all (filterable by unread_only).",
    {
      to: RecipientSchema.optional(),
      unread_only: z.boolean().optional(),
      limit: z.number().int().min(1).max(50).optional(),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    async (args) => {
      const messages = await listMessages(env.BRAIN_DB, args);
      return jsonToolResult({ count: messages.length, messages });
    },
  );

  // 9. message_ack
  server.tool(
    "message_ack",
    "Acknowledge an inbox message and optionally attach a reply_md.",
    {
      id: z.string().trim().min(1).max(80),
      acked_by: SourceSchema,
      reply_md: z.string().max(50_000).optional(),
    },
    async (args) => {
      const message = await ackMessage(env.BRAIN_DB, args);
      if (!message) {
        return jsonToolResult({ ok: false, found: false, id: args.id }, true);
      }
      return jsonToolResult({ ok: true, message });
    },
  );

  // 10. analytics_summary
  server.tool(
    "analytics_summary",
    "Read first-party site analytics summary (visitors, pageviews, top pages, top articles, referrers, countries, devices, conversions) from studio.hirahmat.dev for the last 7, 30, or 90 days.",
    {
      range_days: z
        .number()
        .int()
        .optional()
        .describe("Time window in days: 7, 30, or 90 (defaults to 30)."),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    async ({ range_days }) => {
      const result = await fetchStudioAnalyticsSummary(
        getStudioAnalyticsConfig(env),
        range_days ?? 30,
        fetchImpl,
      );
      if (!result.ok) {
        return jsonToolResult(result, true);
      }
      return jsonToolResult(result.report);
    },
  );

  return server;
}

export async function handleMcpRequest(
  request: Request,
  env: Env,
  user?: AuthUserProps,
  fetchImpl?: typeof fetch,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  if (!isAllowedMcpOrigin(origin, request.url, env.ALLOWED_ORIGINS)) {
    return withSecurityHeaders(
      new Response(
        JSON.stringify({
          error: "forbidden_origin",
          message: "Origin header is not in the allowed list for hirahmat-brain.",
        }),
        {
          status: 403,
          headers: { "Content-Type": "application/json" },
        },
      ),
      { noStore: true },
    );
  }

  const server = createBrainMcpServer(
    env,
    user,
    getGithubDraftsConfig(env),
    fetchImpl,
  );
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  await server.connect(transport);
  try {
    const response = await transport.handleRequest(request);
    return withSecurityHeaders(response, { noStore: true });
  } finally {
    await transport.close().catch(() => {});
    await server.close().catch(() => {});
  }
}
