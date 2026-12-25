import { sendEmailPing } from "./email-ping.ts";
import { handleMcpRequest } from "./mcp-server.ts";
import {
  getMemory,
  listMemories,
  MEMORY_KEY_PATTERN,
  upsertMemory,
} from "./memories.ts";
import { listMessages, sendMessage } from "./messages.ts";
import {
  constantTimeEqual,
  isAllowedGithubUser,
  isAllowedRedirectUri,
  withSecurityHeaders,
} from "./security.ts";
import type { AuthRequestInfo, Env } from "./types.ts";

const STATE_KV_PREFIX = "gh_oauth_state:";
const STATE_TTL_SECONDS = 600;

interface StoredOAuthTransaction {
  oauthReqInfo: AuthRequestInfo;
  createdAt: number;
}

function jsonResponse(body: unknown, status = 200): Response {
  return withSecurityHeaders(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
    { noStore: true },
  );
}

function htmlError(title: string, detail: string, status = 400): Response {
  const escapedTitle = title.replace(/[<>&"]/g, "");
  const escapedDetail = detail.replace(/[<>&"]/g, "");
  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><title>${escapedTitle}</title></head>
<body style="font-family:system-ui,sans-serif;max-width:520px;margin:64px auto;padding:0 20px;color:#18181b">
  <h1 style="font-size:20px">${escapedTitle}</h1>
  <p style="color:#52525b;line-height:1.5">${escapedDetail}</p>
</body>
</html>`;
  return withSecurityHeaders(
    new Response(html, {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
      },
    }),
    { noStore: true },
  );
}

async function handleAuthorize(request: Request, env: Env): Promise<Response> {
  if (!env.GITHUB_OAUTH_CLIENT_ID || !env.GITHUB_OAUTH_CLIENT_SECRET) {
    return htmlError(
      "OAuth Not Configured",
      "GITHUB_OAUTH_CLIENT_ID or GITHUB_OAUTH_CLIENT_SECRET is missing.",
      503,
    );
  }

  let oauthReqInfo: AuthRequestInfo;
  try {
    oauthReqInfo = await env.OAUTH_PROVIDER.parseAuthRequest(request);
  } catch (err) {
    return htmlError(
      "Invalid OAuth Request",
      err instanceof Error ? err.message : "Could not parse authorization request.",
      400,
    );
  }

  if (!oauthReqInfo.clientId) {
    return htmlError("Invalid Client", "Missing client_id.", 400);
  }

  if (
    !isAllowedRedirectUri(oauthReqInfo.redirectUri, env.ALLOWED_REDIRECT_URIS)
  ) {
    return htmlError(
      "Redirect URI Not Allowed",
      "The requested redirect_uri is not on the hirahmat-brain allowlist.",
      400,
    );
  }

  const stateToken = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
  const tx: StoredOAuthTransaction = {
    oauthReqInfo,
    createdAt: Date.now(),
  };

  await env.OAUTH_KV.put(`${STATE_KV_PREFIX}${stateToken}`, JSON.stringify(tx), {
    expirationTtl: STATE_TTL_SECONDS,
  });

  const callbackUrl = new URL("/callback", request.url).toString();
  const githubAuthUrl = new URL("https://github.com/login/oauth/authorize");
  githubAuthUrl.searchParams.set("client_id", env.GITHUB_OAUTH_CLIENT_ID);
  githubAuthUrl.searchParams.set("redirect_uri", callbackUrl);
  githubAuthUrl.searchParams.set("scope", "read:user");
  githubAuthUrl.searchParams.set("state", stateToken);

  return withSecurityHeaders(Response.redirect(githubAuthUrl.toString(), 302), {
    noStore: true,
  });
}

async function handleCallback(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const code = url.searchParams.get("code")?.trim();
  const stateToken = url.searchParams.get("state")?.trim();
  const oauthError = url.searchParams.get("error")?.trim();

  if (oauthError) {
    return htmlError("GitHub Authorization Cancelled", oauthError, 400);
  }

  if (!code || !stateToken) {
    return htmlError("Invalid Callback", "Missing code or state parameter.", 400);
  }

  const stateKey = `${STATE_KV_PREFIX}${stateToken}`;
  const rawTx = await env.OAUTH_KV.get(stateKey);
  await env.OAUTH_KV.delete(stateKey);

  if (!rawTx) {
    return htmlError(
      "Expired Session",
      "Authorization state expired or already consumed. Please retry connecting.",
      400,
    );
  }

  const tx = JSON.parse(rawTx) as StoredOAuthTransaction;
  const callbackUrl = new URL("/callback", request.url).toString();

  const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": "hirahmat-brain-mcp",
    },
    body: JSON.stringify({
      client_id: env.GITHUB_OAUTH_CLIENT_ID,
      client_secret: env.GITHUB_OAUTH_CLIENT_SECRET,
      code,
      redirect_uri: callbackUrl,
    }),
  });

  if (!tokenRes.ok) {
    return htmlError(
      "GitHub Token Exchange Failed",
      `Upstream status ${tokenRes.status}.`,
      502,
    );
  }

  const tokenJson = (await tokenRes.json()) as {
    access_token?: string;
    error?: string;
    error_description?: string;
  };
  if (!tokenJson.access_token) {
    return htmlError(
      "GitHub Token Missing",
      tokenJson.error_description || tokenJson.error || "No access_token returned.",
      401,
    );
  }

  const userRes = await fetch("https://api.github.com/user", {
    headers: {
      Authorization: `Bearer ${tokenJson.access_token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "hirahmat-brain-mcp",
    },
  });

  if (!userRes.ok) {
    return htmlError(
      "GitHub Profile Lookup Failed",
      `Upstream status ${userRes.status}.`,
      502,
    );
  }

  const ghUser = (await userRes.json()) as {
    id?: number;
    login?: string;
    name?: string;
  };

  if (!isAllowedGithubUser(ghUser, env)) {
    return htmlError(
      "Access Denied",
      "This private MCP server is restricted to its owner account only.",
      403,
    );
  }

  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request: tx.oauthReqInfo,
    userId: String(ghUser.id),
    metadata: {
      label: `hirahmat-brain (${ghUser.login})`,
    },
    scope:
      tx.oauthReqInfo.scope.length > 0
        ? tx.oauthReqInfo.scope
        : ["brain:read", "brain:write"],
    props: {
      login: ghUser.login ?? env.ALLOWED_GITHUB_LOGIN,
      githubId: String(ghUser.id),
      name: ghUser.name ?? ghUser.login ?? "Rahmat",
    },
  });

  return withSecurityHeaders(Response.redirect(redirectTo, 302), {
    noStore: true,
  });
}

function hasValidWatcherSecret(request: Request, env: Env): "ok" | "not_configured" | "unauthorized" {
  const expected = env.WATCHER_SECRET?.trim();
  if (!expected) {
    return "not_configured";
  }
  const auth = request.headers.get("Authorization")?.trim() ?? "";
  const prefix = "Bearer ";
  if (
    !auth.startsWith(prefix) ||
    !constantTimeEqual(auth.slice(prefix.length).trim(), expected)
  ) {
    return "unauthorized";
  }
  return "ok";
}

function hasValidStudioBrainToken(
  request: Request,
  env: Env,
): "ok" | "not_configured" | "unauthorized" {
  const expected = env.STUDIO_BRAIN_API_TOKEN?.trim();
  if (!expected) {
    return "not_configured";
  }
  const auth = request.headers.get("Authorization")?.trim() ?? "";
  const prefix = "Bearer ";
  if (
    !auth.startsWith(prefix) ||
    !constantTimeEqual(auth.slice(prefix.length).trim(), expected)
  ) {
    return "unauthorized";
  }
  return "ok";
}

export const defaultHandler: ExportedHandler<Env> = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health" && request.method === "GET") {
      return jsonResponse({
        ok: true,
        service: "hirahmat-brain",
        transport: "streamable-http",
      });
    }

    if (url.pathname === "/internal/inbox/unread" && request.method === "GET") {
      const authStatus = hasValidWatcherSecret(request, env);
      if (authStatus === "not_configured") {
        return jsonResponse({ error: "watcher_not_configured" }, 503);
      }
      if (authStatus === "unauthorized") {
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      const messages = await listMessages(env.BRAIN_DB, {
        to: "agy",
        unread_only: true,
        limit: 20,
      });
      return jsonResponse({
        ok: true,
        count: messages.length,
        messages,
      });
    }

    if (url.pathname === "/internal/inbox/send" && request.method === "POST") {
      const authStatus = hasValidWatcherSecret(request, env);
      if (authStatus === "not_configured") {
        return jsonResponse({ error: "watcher_not_configured" }, 503);
      }
      if (authStatus === "unauthorized") {
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      const body = (await request.json().catch(() => null)) as {
        from?: unknown;
        to?: unknown;
        topic?: unknown;
        body_md?: unknown;
        ref_slug?: unknown;
      } | null;
      const from = body?.from;
      const to = body?.to;
      const topic = typeof body?.topic === "string" ? body.topic.trim() : "";
      const bodyMd = typeof body?.body_md === "string" ? body.body_md : "";
      const refSlug =
        typeof body?.ref_slug === "string" ? body.ref_slug.trim() : undefined;

      if (
        (from !== "gemini" && from !== "agy" && from !== "manual") ||
        (to !== "gemini" && to !== "agy" && to !== "all") ||
        !topic ||
        topic.length > 160 ||
        !bodyMd ||
        bodyMd.length > 50_000
      ) {
        return jsonResponse({ error: "invalid_payload" }, 400);
      }

      const message = await sendMessage(env.BRAIN_DB, {
        from,
        to,
        topic,
        body_md: bodyMd,
        ref_slug: refSlug,
      });
      const ping = await sendEmailPing(env, message);
      return jsonResponse({
        ok: true,
        message,
        email_ping: ping.status,
        ...(ping.emailId ? { email_id: ping.emailId } : {}),
        ...(ping.reason ? { email_ping_reason: ping.reason } : {}),
      });
    }

    if (
      url.pathname === "/internal/memories" &&
      request.method === "GET"
    ) {
      const authStatus = hasValidStudioBrainToken(request, env);
      if (authStatus === "not_configured") {
        return jsonResponse({ error: "studio_brain_token_not_configured" }, 503);
      }
      if (authStatus === "unauthorized") {
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      const tag = url.searchParams.get("tag")?.trim() || undefined;
      const memories = await listMemories(env.BRAIN_DB, { tag });
      return jsonResponse({
        ok: true,
        count: memories.length,
        memories,
      });
    }

    if (url.pathname.startsWith("/internal/memories/")) {
      const authStatus = hasValidStudioBrainToken(request, env);
      if (authStatus === "not_configured") {
        return jsonResponse({ error: "studio_brain_token_not_configured" }, 503);
      }
      if (authStatus === "unauthorized") {
        return jsonResponse({ error: "unauthorized" }, 401);
      }

      const rawKey = url.pathname.slice("/internal/memories/".length);
      let key = "";
      try {
        key = decodeURIComponent(rawKey).trim();
      } catch {
        return jsonResponse({ error: "invalid_key" }, 400);
      }
      if (!key || rawKey.includes("/") || !MEMORY_KEY_PATTERN.test(key)) {
        return jsonResponse({ error: "invalid_key" }, 400);
      }

      if (request.method === "GET") {
        const memory = await getMemory(env.BRAIN_DB, key);
        if (!memory) {
          return jsonResponse({ error: "not_found" }, 404);
        }
        return jsonResponse({ ok: true, memory });
      }

      if (request.method === "PUT") {
        const body = (await request.json().catch(() => null)) as {
          title?: unknown;
          content_md?: unknown;
          tags?: unknown;
          expected_version?: unknown;
        } | null;

        const title = typeof body?.title === "string" ? body.title.trim() : "";
        const contentMd =
          typeof body?.content_md === "string" ? body.content_md : null;

        if (!title || title.length > 200 || contentMd === null || contentMd.length > 100_000) {
          return jsonResponse({ error: "invalid_payload" }, 400);
        }

        let tags: string[] | undefined;
        if (body?.tags !== undefined) {
          if (!Array.isArray(body.tags) || body.tags.length > 20) {
            return jsonResponse({ error: "invalid_tags" }, 400);
          }
          const cleanedTags: string[] = [];
          for (const rawTag of body.tags) {
            if (typeof rawTag !== "string") {
              return jsonResponse({ error: "invalid_tags" }, 400);
            }
            const trimmed = rawTag.trim();
            if (!trimmed || trimmed.length > 48) {
              return jsonResponse({ error: "invalid_tags" }, 400);
            }
            cleanedTags.push(trimmed);
          }
          tags = cleanedTags;
        }

        let expectedVersion: number | undefined;
        if (body?.expected_version !== undefined) {
          if (
            typeof body.expected_version !== "number" ||
            !Number.isSafeInteger(body.expected_version) ||
            body.expected_version < 0
          ) {
            return jsonResponse({ error: "invalid_expected_version" }, 400);
          }
          expectedVersion = body.expected_version;
        }

        const result = await upsertMemory(env.BRAIN_DB, {
          key,
          title,
          content_md: contentMd,
          tags,
          expected_version: expectedVersion,
          source: "manual",
        });

        if (!result.ok) {
          return jsonResponse(
            {
              ok: false,
              conflict: true,
              error: result.message,
              current: result.current,
            },
            409,
          );
        }

        return jsonResponse({
          ok: true,
          created: result.created,
          memory: result.record,
        });
      }

      return jsonResponse({ error: "method_not_allowed" }, 405);
    }

    if (url.pathname === "/internal/mcp" && request.method === "POST") {
      const authStatus = hasValidWatcherSecret(request, env);
      if (authStatus === "not_configured") {
        return jsonResponse({ error: "watcher_not_configured" }, 503);
      }
      if (authStatus === "unauthorized") {
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      return handleMcpRequest(request, env, {
        login: env.ALLOWED_GITHUB_LOGIN,
        githubId: env.ALLOWED_GITHUB_ID,
        name: "Rahmat Hidayatullah (Local MCP)",
      });
    }

    if (url.pathname === "/authorize" && request.method === "GET") {
      return handleAuthorize(request, env);
    }

    if (url.pathname === "/callback" && request.method === "GET") {
      return handleCallback(request, env);
    }

    if (url.pathname === "/" && request.method === "GET") {
      return jsonResponse({
        service: "hirahmat-brain",
        mcp: new URL("/mcp", request.url).toString(),
        auth: "OAuth 2.1 + PKCE (GitHub owner allowlist)",
      });
    }

    return jsonResponse({ error: "not_found" }, 404);
  },
};
