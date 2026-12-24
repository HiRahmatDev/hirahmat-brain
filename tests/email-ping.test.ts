import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import {
  buildEmailPingContent,
  sendEmailPing,
  shouldSendEmailPing,
} from "../src/email-ping.ts";
import { defaultHandler } from "../src/github-oauth.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import { listMessages } from "../src/messages.ts";
import type { Env } from "../src/types.ts";

function createInMemoryD1(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(path.resolve("migrations/0001_init.sql"), "utf8"));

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
        return [];
      },
    } as unknown as D1PreparedStatement;
  }

  return {
    prepare(query: string) {
      return makePrepared(query);
    },
  } as unknown as D1Database;
}

describe("event-driven email ping", () => {
  it("sends Postilon ping on agy -> gemini and agy -> all, skips gemini -> *, and never fails message_send", async () => {
    const db = createInMemoryD1();
    const sentRequests: Array<{
      url: string;
      headers: Record<string, string>;
      body: { from: string; to: string[]; subject: string; text: string };
    }> = [];

    const okFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      sentRequests.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? "{}")),
      });
      return new Response(JSON.stringify({ id: "em_test_123" }), {
        status: 202,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const baseEnv = {
      BRAIN_DB: db,
      GITHUB_OWNER: "HiRahmatDev",
      GITHUB_REPO: "hirahmat.dev",
      GITHUB_BRANCH: "main",
      ALLOWED_GITHUB_LOGIN: "HiRahmatDev",
      ALLOWED_GITHUB_ID: "12345678",
      GITHUB_CONTENT_TOKEN: "test-token",
      ENABLE_EMAIL_PING: "true",
      NOTIFY_EMAIL_FROM: "brain@hirahmat.dev",
      NOTIFY_EMAIL_TO: "owner@example.com",
      POSTILON_API_KEY: "pst_live_secret_test",
    } as unknown as Env;

    async function callMessageSend(
      env: Env,
      args: Record<string, unknown>,
      fetchImpl: typeof fetch,
    ) {
      const req = new Request("https://brain.hirahmat.dev/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: { name: "message_send", arguments: args },
        }),
      });
      const res = await handleMcpRequest(req, env, undefined, fetchImpl);
      assert.equal(res.status, 200);
      const envelope = (await res.json()) as {
        result: { content: Array<{ text: string }> };
      };
      return JSON.parse(envelope.result.content[0]!.text) as {
        ok: boolean;
        email_ping: string;
        message: { id: string; topic: string; ref_slug: string };
      };
    }

    // 1. agy -> gemini triggers email ping with <=300 char snippet
    const r1 = await callMessageSend(
      baseEnv,
      {
        from: "agy",
        to: "gemini",
        topic: "Draf baru siap review",
        body_md: "A".repeat(420),
        ref_slug: "uji-webmcp",
      },
      okFetch,
    );
    assert.equal(r1.ok, true);
    assert.equal(r1.email_ping, "sent");
    assert.equal(sentRequests.length, 1);
    assert.equal(sentRequests[0]?.url, "https://api.postilon.com/v1/emails");
    assert.equal(
      sentRequests[0]?.headers.Authorization,
      "Bearer pst_live_secret_test",
    );
    assert.equal(sentRequests[0]?.body.from, "brain@hirahmat.dev");
    assert.deepEqual(sentRequests[0]?.body.to, ["owner@example.com"]);
    assert.equal(
      sentRequests[0]?.body.subject,
      "[hirahmat-brain] agy -> gemini: Draf baru siap review",
    );
    assert.match(sentRequests[0]!.body.text, new RegExp(`message_id: ${r1.message.id}`));
    assert.match(sentRequests[0]!.body.text, /ref_slug: uji-webmcp/);
    const snippetMatch = sentRequests[0]!.body.text.match(/snippet:\n([^\n]+)/);
    assert.ok(snippetMatch?.[1]);
    assert.equal(snippetMatch[1].length, 300);
    assert.ok(snippetMatch[1].endsWith("…"));

    // 2. agy -> all also triggers ping
    const r2 = await callMessageSend(
      baseEnv,
      {
        from: "agy",
        to: "all",
        topic: "Broadcast update",
        body_md: "Halo semua",
      },
      okFetch,
    );
    assert.equal(r2.ok, true);
    assert.equal(r2.email_ping, "sent");
    assert.equal(sentRequests.length, 2);
    assert.equal(
      sentRequests[1]?.body.subject,
      "[hirahmat-brain] agy -> all: Broadcast update",
    );

    // 3. gemini -> agy skips ping (0 extra fetch calls)
    const r3 = await callMessageSend(
      baseEnv,
      {
        from: "gemini",
        to: "agy",
        topic: "Dari Gemini ke agy",
        body_md: "Jangan kirim email",
      },
      okFetch,
    );
    assert.equal(r3.ok, true);
    assert.equal(r3.email_ping, "skipped");
    assert.equal(sentRequests.length, 2);

    // 4. gemini -> all skips ping (no self-loop)
    const r4 = await callMessageSend(
      baseEnv,
      {
        from: "gemini",
        to: "all",
        topic: "Self broadcast",
        body_md: "Jangan loop",
      },
      okFetch,
    );
    assert.equal(r4.ok, true);
    assert.equal(r4.email_ping, "skipped");
    assert.equal(sentRequests.length, 2);

    // 5. ENABLE_EMAIL_PING=false skips ping
    const disabledEnv = { ...baseEnv, ENABLE_EMAIL_PING: "false" } as Env;
    const r5 = await callMessageSend(
      disabledEnv,
      {
        from: "agy",
        to: "gemini",
        topic: "Disabled ping",
        body_md: "Harusnya skip",
      },
      okFetch,
    );
    assert.equal(r5.ok, true);
    assert.equal(r5.email_ping, "skipped");
    assert.equal(sentRequests.length, 2);

    // 6. Network throw or HTTP 500 NEVER fails message_send
    const throwFetch = (async () => {
      throw new Error("socket hang up");
    }) as typeof fetch;
    const r6 = await callMessageSend(
      baseEnv,
      {
        from: "agy",
        to: "gemini",
        topic: "Tetap tersimpan saat jaringan gagal",
        body_md: "Pesan harus tetap masuk D1",
      },
      throwFetch,
    );
    assert.equal(r6.ok, true);
    assert.equal(r6.email_ping, "failed");

    const http500Fetch = (async () => {
      return new Response(JSON.stringify({ error: "upstream_error" }), {
        status: 500,
      });
    }) as typeof fetch;
    const r7 = await callMessageSend(
      baseEnv,
      {
        from: "agy",
        to: "gemini",
        topic: "Tetap tersimpan saat Postilon 500",
        body_md: "Pesan kedua harus tetap masuk D1",
      },
      http500Fetch,
    );
    assert.equal(r7.ok, true);
    assert.equal(r7.email_ping, "failed");

    const stored = await listMessages(db, { to: "gemini", unread_only: true });
    assert.ok(stored.some((m) => m.id === r6.message.id));
    assert.ok(stored.some((m) => m.id === r7.message.id));
  });

  it("sanitizes header CRLF, skips unconfigured secrets, and guards POST /internal/inbox/send", async () => {
    const db = createInMemoryD1();
    const baseEnv = {
      BRAIN_DB: db,
      WATCHER_SECRET: "watcher-secret-123",
      ENABLE_EMAIL_PING: "true",
      NOTIFY_EMAIL_FROM: "brain@hirahmat.dev",
    } as unknown as Env;

    const sampleMsg = {
      id: "m1",
      sender: "manual",
      recipient: "gemini" as const,
      topic: "Line1\r\nBcc: evil@example.com",
      body_md: "Short body",
      ref_slug: "",
      status: "unread" as const,
      reply_md: "",
      acked_by: "",
      acked_at: "",
      created_at: "2026-12-24T07:00:00.000Z",
    };

    assert.equal(shouldSendEmailPing(sampleMsg, baseEnv), true);
    assert.equal(
      buildEmailPingContent(sampleMsg).subject,
      "[hirahmat-brain] manual -> gemini: Line1 Bcc: evil@example.com",
    );
    assert.equal((await sendEmailPing(baseEnv, sampleMsg)).status, "skipped");

    const ctx = {
      waitUntil() {},
      passThroughOnException() {},
    } as unknown as ExecutionContext;

    const unauth = await defaultHandler.fetch!(
      new Request("https://brain.hirahmat.dev/internal/inbox/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          from: "agy",
          to: "gemini",
          topic: "Hi",
          body_md: "Test",
        }),
      }),
      baseEnv,
      ctx,
    );
    assert.equal(unauth.status, 401);

    const badPayload = await defaultHandler.fetch!(
      new Request("https://brain.hirahmat.dev/internal/inbox/send", {
        method: "POST",
        headers: {
          Authorization: "Bearer watcher-secret-123",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ from: "agy", to: "gemini", topic: "" }),
      }),
      baseEnv,
      ctx,
    );
    assert.equal(badPayload.status, 400);

    const okRes = await defaultHandler.fetch!(
      new Request("https://brain.hirahmat.dev/internal/inbox/send", {
        method: "POST",
        headers: {
          Authorization: "Bearer watcher-secret-123",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: "agy",
          to: "gemini",
          topic: "Internal send test",
          body_md: "Halo Gemini",
        }),
      }),
      baseEnv,
      ctx,
    );
    assert.equal(okRes.status, 200);
    const json = (await okRes.json()) as {
      ok: boolean;
      email_ping: string;
      message: { topic: string };
    };
    assert.equal(json.ok, true);
    assert.equal(json.email_ping, "skipped");
    assert.equal(json.message.topic, "Internal send test");
  });
});
