import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import {
  getDraft,
  listDrafts,
  upsertDraft,
  type GithubDraftsConfig,
} from "../src/github-drafts.ts";
import { defaultHandler } from "../src/github-oauth.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import { getMemory, listMemories, upsertMemory } from "../src/memories.ts";
import { ackMessage, listMessages, sendMessage } from "../src/messages.ts";
import {
  isAllowedGithubUser,
  isAllowedMcpOrigin,
  isAllowedRedirectUri,
  normalizePublicRequest,
} from "../src/security.ts";
import type { Env } from "../src/types.ts";

/**
 * Minimal D1Database adapter backed by Node's built-in in-memory SQLite
 * so all SQL statements, constraints, and optimistic locks execute for real.
 */
function createInMemoryD1(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  const migrationSql = readFileSync(
    path.resolve("migrations/0001_init.sql"),
    "utf8",
  );
  const seedSql = readFileSync(path.resolve("seed.sql"), "utf8");
  sqlite.exec(migrationSql);
  sqlite.exec(seedSql);

  function makePrepared(query: string, bound: unknown[] = []): D1PreparedStatement {
    return {
      bind(...values: unknown[]) {
        return makePrepared(query, values);
      },
      async first<T = unknown>() {
        const stmt = sqlite.prepare(query);
        const row = stmt.get(...(bound as never[]));
        return (row ?? null) as T;
      },
      async all<T = unknown>() {
        const stmt = sqlite.prepare(query);
        const rows = stmt.all(...(bound as never[]));
        return {
          results: rows as T[],
          success: true,
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: rows.length,
            rows_written: 0,
            last_row_id: 0,
            changed_db: false,
            changes: 0,
          },
        };
      },
      async run() {
        const stmt = sqlite.prepare(query);
        const info = stmt.run(...(bound as never[]));
        return {
          results: [],
          success: true,
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: 0,
            rows_written: Number(info.changes),
            last_row_id: Number(info.lastInsertRowid),
            changed_db: Number(info.changes) > 0,
            changes: Number(info.changes),
          },
        };
      },
      async raw() {
        throw new Error("raw() not implemented in test shim");
      },
    } as unknown as D1PreparedStatement;
  }

  return {
    prepare(query: string) {
      return makePrepared(query);
    },
    async batch() {
      throw new Error("batch() not implemented in test shim");
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
    async dump() {
      return new ArrayBuffer(0);
    },
  } as unknown as D1Database;
}

interface MockGithubFile {
  path: string;
  sha: string;
  content: string;
}

function createMockGithubBackend(initialFiles: MockGithubFile[] = []): {
  cfg: GithubDraftsConfig;
  files: Map<string, MockGithubFile>;
} {
  const files = new Map<string, MockGithubFile>();
  let shaCounter = 100;
  for (const f of initialFiles) {
    files.set(f.path, { ...f });
  }

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method ?? "GET").toUpperCase();
    const match = parsed.pathname.match(/^\/repos\/[^/]+\/[^/]+\/contents\/(.+)$/);
    if (!match) {
      return new Response("Not found", { status: 404 });
    }
    const repoPath = decodeURIComponent(match[1]!);

    if (method === "GET" && repoPath === "content/articles") {
      const entries = Array.from(files.values())
        .filter((f) => f.path.startsWith("content/articles/"))
        .map((f) => ({
          name: f.path.slice("content/articles/".length),
          path: f.path,
          sha: f.sha,
          type: "file",
        }));
      return new Response(JSON.stringify(entries), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (method === "GET") {
      const found = files.get(repoPath);
      if (!found) return new Response("Not Found", { status: 404 });
      return new Response(
        JSON.stringify({
          path: found.path,
          sha: found.sha,
          encoding: "base64",
          content: Buffer.from(found.content, "utf8").toString("base64"),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    if (method === "PUT") {
      const payload = JSON.parse(String(init?.body ?? "{}")) as {
        content: string;
        sha?: string;
      };
      const existing = files.get(repoPath);
      if (existing && payload.sha !== existing.sha) {
        return new Response(JSON.stringify({ message: "SHA mismatch" }), {
          status: 409,
        });
      }
      if (!existing && payload.sha) {
        return new Response(JSON.stringify({ message: "Unexpected SHA" }), {
          status: 422,
        });
      }
      const nextSha = `sha-${++shaCounter}`;
      const decoded = Buffer.from(payload.content, "base64").toString("utf8");
      files.set(repoPath, { path: repoPath, sha: nextSha, content: decoded });
      return new Response(
        JSON.stringify({
          content: { path: repoPath, sha: nextSha },
          commit: { sha: `commit-${shaCounter}` },
        }),
        { status: existing ? 200 : 201, headers: { "Content-Type": "application/json" } },
      );
    }

    return new Response("Method Not Allowed", { status: 405 });
  };

  return {
    files,
    cfg: {
      owner: "HiRahmatDev",
      repo: "hirahmat.dev",
      branch: "main",
      token: "test-token",
      fetchImpl,
    },
  };
}

describe("memories (D1 + optimistic locking)", () => {
  it("loads seeded writing_style & content_strategy and supports tag filtering", async () => {
    const db = createInMemoryD1();
    const all = await listMemories(db);
    assert.equal(all.length, 2);
    assert.ok(all.some((m) => m.key === "writing_style"));
    assert.ok(all.some((m) => m.key === "content_strategy"));
    assert.equal("content_md" in all[0]!, false);

    const styleOnly = await listMemories(db, { tag: "style" });
    assert.equal(styleOnly.length, 1);
    assert.equal(styleOnly[0]!.key, "writing_style");

    const full = await getMemory(db, "writing_style");
    assert.ok(full);
    assert.equal(full.version, 1);
    assert.match(full.content_md, /Anti-AI-Slop/);
  });

  it("inserts, increments version, and rejects stale expected_version with latest record", async () => {
    const db = createInMemoryD1();

    const created = await upsertMemory(db, {
      key: "idea_backlog",
      title: "Article Idea Backlog",
      content_md: "- Agent Bridge deep dive",
      tags: ["ideas", "blog"],
      source: "gemini",
    });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    assert.equal(created.created, true);
    assert.equal(created.record.version, 1);

    const updated = await upsertMemory(db, {
      key: "idea_backlog",
      title: "Article Idea Backlog",
      content_md: "- Agent Bridge deep dive\n- Remote MCP architecture",
      tags: ["ideas", "blog"],
      expected_version: 1,
      source: "agy",
    });
    assert.equal(updated.ok, true);
    if (!updated.ok) return;
    assert.equal(updated.record.version, 2);
    assert.equal(updated.record.updated_by, "agy");

    const conflict = await upsertMemory(db, {
      key: "idea_backlog",
      title: "Stale Write",
      content_md: "stale overwrite",
      expected_version: 1,
      source: "gemini",
    });
    assert.equal(conflict.ok, false);
    if (conflict.ok) return;
    assert.equal(conflict.conflict, true);
    assert.equal(conflict.current?.version, 2);
    assert.match(conflict.current?.content_md ?? "", /Remote MCP architecture/);
  });
});

describe("drafts (single-source GitHub content/articles + D1 notes)", () => {
  it("supports separate id and en files for the same slug without overwriting", async () => {
    const db = createInMemoryD1();
    const { cfg } = createMockGithubBackend();

    const idDraft = await upsertDraft(cfg, db, {
      slug: "shared-mcp-brain",
      title: "Membangun Shared MCP Brain",
      desc: "Catatan arsitektur MCP",
      lang: "id",
      category: "blog",
      content_md: "Isi artikel bahasa Indonesia.",
      notes: "Tambahkan diagram OAuth nanti.",
      source: "gemini",
    });
    assert.equal(idDraft.ok, true);
    if (!idDraft.ok) return;
    assert.equal(idDraft.record.path, "content/articles/shared-mcp-brain.mdx");
    assert.equal(idDraft.record.status, "draft");
    assert.equal(idDraft.record.category, "Blog");

    const enDraft = await upsertDraft(cfg, db, {
      slug: "shared-mcp-brain",
      title: "Building a Shared MCP Brain",
      desc: "MCP architecture notes",
      lang: "en",
      category: "jurnal_proyek",
      content_md: "English article body.",
      notes: "Keep coffee-chat tone.",
      source: "agy",
    });
    assert.equal(enDraft.ok, true);
    if (!enDraft.ok) return;
    assert.equal(enDraft.record.path, "content/articles/shared-mcp-brain.en.mdx");
    assert.equal(enDraft.record.category, "Jurnal Proyek");

    const listed = await listDrafts(cfg, { status: "draft" });
    assert.equal(listed.length, 2);

    const fetchedId = await getDraft(cfg, db, "shared-mcp-brain", "id");
    const fetchedEn = await getDraft(cfg, db, "shared-mcp-brain", "en");
    assert.equal(fetchedId?.title, "Membangun Shared MCP Brain");
    assert.equal(fetchedId?.notes, "Tambahkan diagram OAuth nanti.");
    assert.equal(fetchedEn?.title, "Building a Shared MCP Brain");
    assert.equal(fetchedEn?.notes, "Keep coffee-chat tone.");
  });

  it("enforces expected_sha concurrency and refuses overwriting published articles", async () => {
    const db = createInMemoryD1();
    const publishedRaw = [
      "---",
      'slug: "live-post"',
      'title: "Live Post"',
      'desc: "Already published"',
      'cover: ""',
      'coverAlt: ""',
      'category: "Blog"',
      'status: "published"',
      'publishedOn: "2026-12-01"',
      'updatedOn: "2026-12-01T00:00:00.000Z"',
      "---",
      "Published body.",
    ].join("\n");

    const { cfg } = createMockGithubBackend([
      { path: "content/articles/live-post.mdx", sha: "sha-live-1", content: publishedRaw },
    ]);

    const blocked = await upsertDraft(cfg, db, {
      slug: "live-post",
      title: "Attempted Overwrite",
      lang: "id",
      content_md: "Should never overwrite published post",
      source: "gemini",
    });
    assert.equal(blocked.ok, false);
    if (blocked.ok) return;
    assert.equal(blocked.protected_published, true);

    const created = await upsertDraft(cfg, db, {
      slug: "wip-post",
      title: "WIP v1",
      lang: "id",
      content_md: "Draft v1",
      source: "gemini",
    });
    assert.equal(created.ok, true);
    if (!created.ok) return;

    const stale = await upsertDraft(cfg, db, {
      slug: "wip-post",
      title: "WIP stale",
      lang: "id",
      content_md: "Stale write",
      expected_sha: "sha-wrong",
      source: "agy",
    });
    assert.equal(stale.ok, false);
    if (stale.ok) return;
    assert.equal(stale.conflict, true);
    assert.equal(stale.current?.sha, created.record.sha);
  });
});

describe("messages inbox (Gemini <-> Antigravity)", () => {
  it("sends, filters unread messages by recipient, and acknowledges with reply", async () => {
    const db = createInMemoryD1();

    const msg = await sendMessage(db, {
      from: "gemini",
      to: "agy",
      topic: "Check bundle size for article",
      body_md: "Please confirm exact gzip numbers from the pilot.",
      ref_slug: "uji-vercel-ui-sdk-agent-bridge-webmcp",
    });
    assert.equal(msg.status, "unread");

    const agyInbox = await listMessages(db, { to: "agy", unread_only: true });
    assert.equal(agyInbox.length, 1);
    assert.equal(agyInbox[0]!.id, msg.id);

    const geminiInbox = await listMessages(db, { to: "gemini", unread_only: true });
    assert.equal(geminiInbox.length, 0);

    const acked = await ackMessage(db, {
      id: msg.id,
      acked_by: "agy",
      reply_md: "Confirmed: +89.8 KB gzip Studio chunk, 0 bytes public.",
    });
    assert.equal(acked?.status, "acked");
    assert.match(acked?.reply_md ?? "", /89\.8 KB/);

    const agyUnreadAfter = await listMessages(db, { to: "agy", unread_only: true });
    assert.equal(agyUnreadAfter.length, 0);
  });
});

describe("security guards & Streamable HTTP /mcp", () => {
  it("validates Origin header, redirect URIs, and GitHub owner allowlist", () => {
    assert.equal(isAllowedMcpOrigin(null, "https://brain.hirahmat.dev/mcp"), true);
    assert.equal(
      isAllowedMcpOrigin("https://gemini.google.com", "https://brain.hirahmat.dev/mcp"),
      true,
    );
    assert.equal(
      isAllowedMcpOrigin("https://evil.example", "https://brain.hirahmat.dev/mcp"),
      false,
    );

    assert.equal(
      isAllowedRedirectUri("https://antigravity.google/oauth-callback"),
      true,
    );
    assert.equal(
      isAllowedRedirectUri("https://antigravity.google/oauth/callback"),
      true,
    );
    assert.equal(
      isAllowedRedirectUri("https://vertexaisearch.cloud.google.com/oauth-redirect"),
      true,
    );
    assert.equal(
      isAllowedRedirectUri(
        "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-000000000000000000000000",
      ),
      true,
    );
    assert.equal(
      isAllowedRedirectUri(
        "https://oauth-redirect-sandbox.googleusercontent.com/r/user_bound_custom-mcp-000000000000000000000000",
      ),
      true,
    );
    assert.equal(
      isAllowedRedirectUri("https://oauth-redirect.googleusercontent.com/other"),
      false,
    );
    assert.equal(
      isAllowedRedirectUri("http://127.0.0.1:43210/oauth/callback"),
      true,
    );
    assert.equal(
      isAllowedRedirectUri("https://evil.example/callback"),
      false,
    );
    assert.equal(
      isAllowedRedirectUri("http://antigravity.google/oauth-callback"),
      false,
    );

    assert.equal(
      isAllowedGithubUser(
        { id: 12345678, login: "HiRahmatDev" },
        { ALLOWED_GITHUB_ID: "12345678", ALLOWED_GITHUB_LOGIN: "HiRahmatDev" },
      ),
      true,
    );
    assert.equal(
      isAllowedGithubUser(
        { id: 999999, login: "other-user" },
        { ALLOWED_GITHUB_ID: "12345678", ALLOWED_GITHUB_LOGIN: "HiRahmatDev" },
      ),
      false,
    );
  });

  it("rejects forbidden Origin with 403 and handles live MCP Streamable HTTP tools/list + memory_list", async () => {
    const db = createInMemoryD1();
    const env = {
      BRAIN_DB: db,
      GITHUB_OWNER: "HiRahmatDev",
      GITHUB_REPO: "hirahmat.dev",
      GITHUB_BRANCH: "main",
      ALLOWED_GITHUB_LOGIN: "HiRahmatDev",
      ALLOWED_GITHUB_ID: "12345678",
      ALLOWED_ORIGINS: "https://gemini.google.com,https://antigravity.google",
      GITHUB_CONTENT_TOKEN: "test-token",
    } as unknown as Env;

    const badOriginReq = new Request("https://brain.hirahmat.dev/mcp", {
      method: "POST",
      headers: {
        Origin: "https://evil.example",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const badRes = await handleMcpRequest(badOriginReq, env);
    assert.equal(badRes.status, 403);

    const listToolsReq = new Request("https://brain.hirahmat.dev/mcp", {
      method: "POST",
      headers: {
        Origin: "https://gemini.google.com",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    const toolsRes = await handleMcpRequest(listToolsReq, env);
    assert.equal(toolsRes.status, 200);
    const toolsText = await toolsRes.text();
    assert.match(toolsText, /memory_list/);
    assert.match(toolsText, /draft_upsert/);
    assert.match(toolsText, /message_send/);
    assert.match(toolsText, /analytics_summary/);

    const callToolReq = new Request("https://brain.hirahmat.dev/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "memory_list", arguments: {} },
      }),
    });
    const callRes = await handleMcpRequest(callToolReq, env);
    assert.equal(callRes.status, 200);
    const callText = await callRes.text();
    assert.match(callText, /writing_style/);
    assert.match(callText, /content_strategy/);
  });

  it("serves /health with security headers and rejects disallowed redirect_uri on /authorize", async () => {
    const env = {
      BRAIN_DB: createInMemoryD1(),
      OAUTH_KV: {
        async get() { return null; },
        async put() {},
        async delete() {},
      },
      OAUTH_PROVIDER: {
        async parseAuthRequest(req: Request) {
          const url = new URL(req.url);
          return {
            responseType: "code",
            clientId: url.searchParams.get("client_id") ?? "",
            redirectUri: url.searchParams.get("redirect_uri") ?? "",
            scope: ["brain:read"],
            state: "xyz",
          };
        },
        async lookupClient() { return null; },
        async completeAuthorization() { return { redirectTo: "" }; },
      },
      GITHUB_OWNER: "HiRahmatDev",
      GITHUB_REPO: "hirahmat.dev",
      GITHUB_BRANCH: "main",
      ALLOWED_GITHUB_LOGIN: "HiRahmatDev",
      ALLOWED_GITHUB_ID: "12345678",
      ALLOWED_REDIRECT_URIS:
        "https://antigravity.google/oauth-callback,https://antigravity.google/oauth/callback",
      GITHUB_OAUTH_CLIENT_ID: "test-client-id",
      GITHUB_OAUTH_CLIENT_SECRET: "test-client-secret",
      GITHUB_CONTENT_TOKEN: "test-token",
    } as unknown as Env;

    const ctx = {
      waitUntil() {},
      passThroughOnException() {},
    } as unknown as ExecutionContext;

    const healthRes = await defaultHandler.fetch!(
      new Request("https://brain.hirahmat.dev/health"),
      env,
      ctx,
    );
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(healthRes.headers.get("X-Robots-Tag"), "noindex, nofollow");

    const badAuthRes = await defaultHandler.fetch!(
      new Request(
        "https://brain.hirahmat.dev/authorize?client_id=abc&redirect_uri=https://evil.example/cb",
      ),
      env,
      ctx,
    );
    assert.equal(badAuthRes.status, 400);
    assert.match(await badAuthRes.text(), /Redirect URI Not Allowed/);

    const okAuthRes = await defaultHandler.fetch!(
      new Request(
        "https://brain.hirahmat.dev/authorize?client_id=abc&redirect_uri=https://antigravity.google/oauth-callback",
      ),
      env,
      ctx,
    );
    assert.equal(okAuthRes.status, 302);
    assert.match(
      okAuthRes.headers.get("Location") ?? "",
      /^https:\/\/github\.com\/login\/oauth\/authorize\?/,
    );
  });

  it("guards /internal/inbox/unread with WATCHER_SECRET and normalizes PUBLIC_ORIGIN safely", async () => {
    const db = createInMemoryD1();
    await sendMessage(db, {
      from: "gemini",
      to: "agy",
      topic: "Watcher test",
      body_md: "Ping agy",
    });

    const baseEnv = {
      BRAIN_DB: db,
      PUBLIC_ORIGIN: "https://brain.hirahmat.dev",
      WATCHER_SECRET: "super-secret-watcher-token",
    } as unknown as Env;
    const ctx = {
      waitUntil() {},
      passThroughOnException() {},
    } as unknown as ExecutionContext;

    const unauthRes = await defaultHandler.fetch!(
      new Request("https://hirahmat-brain.workers.dev/internal/inbox/unread"),
      baseEnv,
      ctx,
    );
    assert.equal(unauthRes.status, 401);

    const wrongRes = await defaultHandler.fetch!(
      new Request("https://hirahmat-brain.workers.dev/internal/inbox/unread", {
        headers: { Authorization: "Bearer wrong-token" },
      }),
      baseEnv,
      ctx,
    );
    assert.equal(wrongRes.status, 401);

    const okRes = await defaultHandler.fetch!(
      new Request("https://hirahmat-brain.workers.dev/internal/inbox/unread", {
        headers: { Authorization: "Bearer super-secret-watcher-token" },
      }),
      baseEnv,
      ctx,
    );
    assert.equal(okRes.status, 200);
    const body = (await okRes.json()) as {
      ok: boolean;
      count: number;
      messages: Array<{ topic: string }>;
    };
    assert.equal(body.ok, true);
    assert.equal(body.count, 1);
    assert.equal(body.messages[0]?.topic, "Watcher test");

    const proxied = normalizePublicRequest(
      new Request("https://hirahmat-brain.workers.dev/mcp?x=1", {
        method: "POST",
        headers: {
          "x-brain-public-origin": "https://brain.hirahmat.dev",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ping: true }),
      }),
      baseEnv.PUBLIC_ORIGIN,
    );
    assert.equal(proxied.url, "https://brain.hirahmat.dev/mcp?x=1");
    assert.equal(await proxied.text(), '{"ping":true}');

    const spoofed = normalizePublicRequest(
      new Request("https://hirahmat-brain.workers.dev/mcp", {
        headers: { "x-brain-public-origin": "https://evil.example" },
      }),
      baseEnv.PUBLIC_ORIGIN,
    );
    assert.equal(spoofed.url, "https://hirahmat-brain.workers.dev/mcp");
  });

  it("exposes read-only analytics_summary MCP tool backed by Studio bearer bridge", async () => {
    const db = createInMemoryD1();
    const seenRequests: Array<{ url: string; auth: string | null; redirect?: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      seenRequests.push({
        url,
        auth: headers.get("Authorization"),
        redirect: init?.redirect,
      });
      return new Response(
        JSON.stringify({
          configured: true,
          driver: "d1",
          rangeDays: 7,
          totals: { visitors: 15, pageviews: 22, events: 4, articleReads: 6, viewsPerVisitor: 1.47 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const env = {
      BRAIN_DB: db,
      GITHUB_OWNER: "HiRahmatDev",
      GITHUB_REPO: "hirahmat.dev",
      GITHUB_BRANCH: "main",
      ALLOWED_GITHUB_LOGIN: "HiRahmatDev",
      ALLOWED_GITHUB_ID: "12345678",
      GITHUB_CONTENT_TOKEN: "test-token",
      STUDIO_BASE_URL: "https://studio.hirahmat.dev",
      STUDIO_BRAIN_API_TOKEN: "brain_analytics_token_0123456789abcdef",
    } as unknown as Env;

    const okReq = new Request("https://brain.hirahmat.dev/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "analytics_summary", arguments: { range_days: 7 } },
      }),
    });
    const okRes = await handleMcpRequest(okReq, env, undefined, mockFetch);
    assert.equal(okRes.status, 200);
    const okJson = (await okRes.json()) as {
      result: { content: Array<{ text: string }> };
    };
    const parsedReport = JSON.parse(okJson.result.content[0]?.text ?? "{}") as {
      rangeDays: number;
      totals: { pageviews: number; visitors: number };
    };
    assert.equal(parsedReport.rangeDays, 7);
    assert.equal(parsedReport.totals.pageviews, 22);
    assert.equal(parsedReport.totals.visitors, 15);
    assert.equal(seenRequests.length, 1);
    assert.equal(seenRequests[0]?.url, "https://studio.hirahmat.dev/api/studio/analytics?range=7");
    assert.equal(seenRequests[0]?.auth, "Bearer brain_analytics_token_0123456789abcdef");
    assert.equal(seenRequests[0]?.redirect, "manual");

    // Invalid range_days -> error result without calling Studio
    const badRangeReq = new Request("https://brain.hirahmat.dev/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "analytics_summary", arguments: { range_days: 365 } },
      }),
    });
    const badRangeRes = await handleMcpRequest(badRangeReq, env, undefined, mockFetch);
    assert.equal(badRangeRes.status, 200);
    const badRangeText = await badRangeRes.text();
    assert.match(badRangeText, /range_days must be 7, 30, or 90/);
    assert.equal(seenRequests.length, 1);

    // Unconfigured token -> clean error without calling Studio
    const uncfgEnv = { ...env, STUDIO_BRAIN_API_TOKEN: "" } as unknown as Env;
    const uncfgReq = new Request("https://brain.hirahmat.dev/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "analytics_summary", arguments: {} },
      }),
    });
    const uncfgRes = await handleMcpRequest(uncfgReq, uncfgEnv, undefined, mockFetch);
    assert.equal(uncfgRes.status, 200);
    assert.match(await uncfgRes.text(), /not configured/);
    assert.equal(seenRequests.length, 1);
  });

  it("guards /internal/memories with STUDIO_BRAIN_API_TOKEN and enforces manual optimistic locking", async () => {
    const db = createInMemoryD1();
    await upsertMemory(db, {
      key: "voice_note_test",
      title: "Voice Note Test",
      content_md: "# Tone\nCalm and direct.",
      tags: ["editorial", "voice-unique"],
      source: "gemini",
    });

    const ctx = {
      waitUntil() {},
      passThroughOnException() {},
    } as unknown as ExecutionContext;

    // 503 when STUDIO_BRAIN_API_TOKEN is missing
    const uncfgRes = await defaultHandler.fetch!(
      new Request("https://brain.hirahmat.dev/internal/memories"),
      { BRAIN_DB: db } as unknown as Env,
      ctx,
    );
    assert.equal(uncfgRes.status, 503);

    const env = {
      BRAIN_DB: db,
      STUDIO_BRAIN_API_TOKEN: "studio_brain_bridge_token_abcdef",
    } as unknown as Env;

    // 401 when missing or wrong bearer token
    const noAuthRes = await defaultHandler.fetch!(
      new Request("https://brain.hirahmat.dev/internal/memories"),
      env,
      ctx,
    );
    assert.equal(noAuthRes.status, 401);

    const badAuthRes = await defaultHandler.fetch!(
      new Request("https://brain.hirahmat.dev/internal/memories/voice_note_test", {
        headers: { Authorization: "Bearer wrong" },
      }),
      env,
      ctx,
    );
    assert.equal(badAuthRes.status, 401);

    const authHeaders = {
      Authorization: "Bearer studio_brain_bridge_token_abcdef",
    };

    // GET /internal/memories list + tag filter
    const listRes = await defaultHandler.fetch!(
      new Request("https://brain.hirahmat.dev/internal/memories?tag=voice-unique", {
        headers: authHeaders,
      }),
      env,
      ctx,
    );
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as {
      ok: boolean;
      count: number;
      memories: Array<{ key: string; version: number; updated_by: string }>;
    };
    assert.equal(listJson.ok, true);
    assert.equal(listJson.count, 1);
    assert.equal(listJson.memories[0]?.key, "voice_note_test");
    assert.equal(listJson.memories[0]?.version, 1);

    // Invalid key -> 400; missing key -> 404
    const invalidKeyRes = await defaultHandler.fetch!(
      new Request("https://brain.hirahmat.dev/internal/memories/BAD_KEY!", {
        headers: authHeaders,
      }),
      env,
      ctx,
    );
    assert.equal(invalidKeyRes.status, 400);

    const missingRes = await defaultHandler.fetch!(
      new Request("https://brain.hirahmat.dev/internal/memories/does_not_exist", {
        headers: authHeaders,
      }),
      env,
      ctx,
    );
    assert.equal(missingRes.status, 404);

    // GET /internal/memories/voice_note_test -> 200 with content_md
    const getRes = await defaultHandler.fetch!(
      new Request("https://brain.hirahmat.dev/internal/memories/voice_note_test", {
        headers: authHeaders,
      }),
      env,
      ctx,
    );
    assert.equal(getRes.status, 200);
    const getJson = (await getRes.json()) as {
      ok: boolean;
      memory: { key: string; content_md: string; version: number };
    };
    assert.equal(getJson.memory.content_md, "# Tone\nCalm and direct.");

    // PUT with stale expected_version -> 409 conflict
    const conflictRes = await defaultHandler.fetch!(
      new Request("https://brain.hirahmat.dev/internal/memories/voice_note_test", {
        method: "PUT",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Voice Note Test",
          content_md: "Stale edit",
          tags: ["editorial"],
          expected_version: 99,
        }),
      }),
      env,
      ctx,
    );
    assert.equal(conflictRes.status, 409);
    const conflictJson = (await conflictRes.json()) as {
      ok: boolean;
      conflict: boolean;
      current: { version: number };
    };
    assert.equal(conflictJson.ok, false);
    assert.equal(conflictJson.conflict, true);
    assert.equal(conflictJson.current.version, 1);

    // PUT with matching expected_version -> 200, version=2, updated_by="manual"
    const updateRes = await defaultHandler.fetch!(
      new Request("https://brain.hirahmat.dev/internal/memories/voice_note_test", {
        method: "PUT",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Voice Note Test (Updated)",
          content_md: "# Tone\nCalm, direct, grounded.",
          tags: ["editorial", "voice-unique"],
          expected_version: 1,
        }),
      }),
      env,
      ctx,
    );
    assert.equal(updateRes.status, 200);
    const updateJson = (await updateRes.json()) as {
      ok: boolean;
      created: boolean;
      memory: { title: string; version: number; updated_by: string };
    };
    assert.equal(updateJson.ok, true);
    assert.equal(updateJson.created, false);
    assert.equal(updateJson.memory.version, 2);
    assert.equal(updateJson.memory.updated_by, "manual");
    assert.equal(updateJson.memory.title, "Voice Note Test (Updated)");
  });

  it("guards POST /internal/mcp with WATCHER_SECRET and serves all 10 MCP tools", async () => {
    const db = createInMemoryD1();
    const env = {
      BRAIN_DB: db,
      WATCHER_SECRET: "local-mcp-watcher-secret-xyz",
      ALLOWED_GITHUB_LOGIN: "HiRahmatDev",
      ALLOWED_GITHUB_ID: "12345678",
    } as unknown as Env;
    const ctx = {
      waitUntil() {},
      passThroughOnException() {},
    } as unknown as ExecutionContext;

    const mcpPayload = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });

    const unauthRes = await defaultHandler.fetch!(
      new Request("https://brain.hirahmat.dev/internal/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: mcpPayload,
      }),
      env,
      ctx,
    );
    assert.equal(unauthRes.status, 401);

    const okRes = await defaultHandler.fetch!(
      new Request("https://brain.hirahmat.dev/internal/mcp", {
        method: "POST",
        headers: {
          Authorization: "Bearer local-mcp-watcher-secret-xyz",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: mcpPayload,
      }),
      env,
      ctx,
    );
    assert.equal(okRes.status, 200);
    const body = (await okRes.json()) as {
      result?: { tools?: Array<{ name: string }> };
    };
    const names = (body.result?.tools ?? []).map((t) => t.name);
    assert.equal(names.length, 10);
    assert.ok(names.includes("memory_get"));
    assert.ok(names.includes("analytics_summary"));
  });
});
