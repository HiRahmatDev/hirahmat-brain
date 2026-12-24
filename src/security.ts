const DEFAULT_ALLOWED_ORIGINS = [
  "https://gemini.google.com",
  "https://antigravity.google",
  "https://studio.hirahmat.dev",
];

const DEFAULT_ALLOWED_REDIRECT_URIS = [
  "https://antigravity.google/oauth-callback",
  "https://antigravity.google/oauth/callback",
  "https://vertexaisearch.cloud.google.com/oauth-redirect",
  "https://gemini.google.com/oauth/callback",
];

const TRUSTED_GOOGLE_REDIRECT_PREFIXES = [
  "https://antigravity.google/oauth-callback",
  "https://antigravity.google/oauth/callback",
  "https://gemini.google.com/",
  "https://vertexaisearch.cloud.google.com/",
  "https://oauth-redirect.googleusercontent.com/r/",
  "https://oauth-redirect.googleusercontent.com/a/",
  "https://oauth-redirect-sandbox.googleusercontent.com/r/",
  "https://oauth-redirect-sandbox.googleusercontent.com/a/",
  "https://oauth-redirect-test.googleusercontent.com/r/",
  "https://oauth-redirect-test.googleusercontent.com/a/",
  "https://oauth-redirect-autopush.googleusercontent.com/r/",
  "https://oauth-redirect-autopush.googleusercontent.com/a/",
];

export function parseCsvList(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Validates the Origin header for MCP Streamable HTTP requests.
 * - Non-browser server/CLI clients often omit Origin; when absent, allow
 *   (Bearer OAuth token still authenticates the request).
 * - When Origin is present, it MUST match either the worker's own origin or
 *   an explicitly allowed origin; otherwise reject with 403 Forbidden.
 */
export function isAllowedMcpOrigin(
  originHeader: string | null,
  requestUrl: string,
  allowedOriginsCsv?: string,
): boolean {
  if (!originHeader) return true;

  let normalizedOrigin: string;
  try {
    normalizedOrigin = new URL(originHeader).origin;
  } catch {
    return false;
  }

  try {
    if (normalizedOrigin === new URL(requestUrl).origin) {
      return true;
    }
  } catch {
    // ignore malformed requestUrl
  }

  const configured = parseCsvList(allowedOriginsCsv);
  const allowlist = configured.length > 0 ? configured : DEFAULT_ALLOWED_ORIGINS;
  return allowlist.some((entry) => {
    try {
      return new URL(entry).origin === normalizedOrigin;
    } catch {
      return false;
    }
  });
}

/**
 * Validates OAuth redirect URIs for Dynamic Client Registration and /authorize.
 * Enforces HTTPS (except explicit loopback entries configured in env) and
 * rejects arbitrary third-party redirect targets.
 */
export function isAllowedRedirectUri(
  redirectUri: string,
  allowedRedirectUrisCsv?: string,
): boolean {
  if (!redirectUri || typeof redirectUri !== "string") return false;

  let parsed: URL;
  try {
    parsed = new URL(redirectUri);
  } catch {
    return false;
  }

  const configured = parseCsvList(allowedRedirectUrisCsv);
  const allowlist =
    configured.length > 0 ? configured : DEFAULT_ALLOWED_REDIRECT_URIS;

  if (allowlist.includes(redirectUri)) {
    return true;
  }

  // RFC 8252 Section 7.3: allow local CLI / IDE loopback OAuth callbacks.
  if (
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") &&
    parsed.port !== ""
  ) {
    return true;
  }

  if (parsed.protocol !== "https:") {
    return false;
  }

  return TRUSTED_GOOGLE_REDIRECT_PREFIXES.some((prefix) =>
    redirectUri.startsWith(prefix),
  );
}

export function withSecurityHeaders(
  response: Response,
  options: { noStore?: boolean } = {},
): Response {
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Frame-Options", "DENY");
  headers.set("X-Robots-Tag", "noindex, nofollow");
  if (options.noStore) {
    headers.set("Cache-Control", "no-store");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function constantTimeEqual(a: string, b: string): boolean {
  const aBytes = new TextEncoder().encode(a);
  const bBytes = new TextEncoder().encode(b);
  if (aBytes.length !== bBytes.length) return false;
  let diff = 0;
  for (let i = 0; i < aBytes.length; i++) {
    diff |= aBytes[i]! ^ bBytes[i]!;
  }
  return diff === 0;
}

export function isAllowedGithubUser(
  user: { id?: number | string; login?: string },
  env: { ALLOWED_GITHUB_ID?: string; ALLOWED_GITHUB_LOGIN?: string },
): boolean {
  const expectedId = env.ALLOWED_GITHUB_ID?.trim() || "";
  const expectedLogin = (env.ALLOWED_GITHUB_LOGIN?.trim() || "").toLowerCase();
  if (!expectedId || !expectedLogin) return false;

  const actualId = user.id !== undefined ? String(user.id).trim() : "";
  const actualLogin = (user.login ?? "").trim().toLowerCase();
  return (
    constantTimeEqual(actualId, expectedId) &&
    constantTimeEqual(actualLogin, expectedLogin)
  );
}

/**
 * When requests arrive via our Vercel edge proxy (https://brain.hirahmat.dev),
 * rewrite request.url to the configured PUBLIC_ORIGIN so RFC 9728 metadata,
 * OAuth issuer/endpoints, and GitHub callback URLs all advertise the clean
 * custom domain while keeping *.workers.dev functional during cutover.
 */
export function normalizePublicRequest(
  request: Request,
  configuredOrigin?: string,
): Request {
  const origin = configuredOrigin?.trim();
  if (!origin) return request;

  const forwardedOrigin = request.headers.get("x-brain-public-origin")?.trim();
  if (!forwardedOrigin || !constantTimeEqual(forwardedOrigin, origin)) {
    return request;
  }

  let incoming: URL;
  let target: URL;
  try {
    incoming = new URL(request.url);
    target = new URL(origin);
  } catch {
    return request;
  }

  if (incoming.origin === target.origin) return request;
  const rewritten = new URL(incoming.pathname + incoming.search, target);
  return new Request(rewritten.toString(), request);
}
