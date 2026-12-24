import type { Env } from "./types.ts";

export type AnalyticsRangeDays = 7 | 30 | 90;

const VALID_RANGES = new Set<number>([7, 30, 90]);
const DEFAULT_STUDIO_BASE_URL = "https://studio.hirahmat.dev";
const STUDIO_FETCH_TIMEOUT_MS = 8_000;

export interface StudioAnalyticsConfig {
  baseUrl: string;
  token: string;
}

function normalizeStudioBaseUrl(rawUrl: string | undefined): string | null {
  const candidate = (rawUrl?.trim() || DEFAULT_STUDIO_BASE_URL).replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const isLocal = host === "localhost" || host === "studio.localhost";
  if (parsed.protocol !== "https:" && !(isLocal && parsed.protocol === "http:")) {
    return null;
  }

  return parsed.origin;
}

export function getStudioAnalyticsConfig(env: Env): StudioAnalyticsConfig {
  return {
    baseUrl: normalizeStudioBaseUrl(env.STUDIO_BASE_URL) ?? "",
    token: env.STUDIO_BRAIN_API_TOKEN?.trim() ?? "",
  };
}

export type StudioAnalyticsResult =
  | { ok: true; report: Record<string, unknown> }
  | { ok: false; error: string; status?: number };

export async function fetchStudioAnalyticsSummary(
  cfg: StudioAnalyticsConfig,
  rangeDays: number = 30,
  fetchImpl: typeof fetch = fetch,
): Promise<StudioAnalyticsResult> {
  if (!VALID_RANGES.has(rangeDays)) {
    return {
      ok: false,
      error: "range_days must be 7, 30, or 90",
    };
  }

  if (!cfg.baseUrl || !cfg.token) {
    return {
      ok: false,
      error: "Studio analytics bridge is not configured",
    };
  }

  const url = `${cfg.baseUrl}/api/studio/analytics?range=${rangeDays}`;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        Accept: "application/json",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(STUDIO_FETCH_TIMEOUT_MS),
    });
  } catch {
    return {
      ok: false,
      error: "Failed to reach studio analytics endpoint",
    };
  }

  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      error: `Studio analytics returned HTTP ${response.status}`,
    };
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return {
      ok: false,
      error: "Studio analytics returned invalid JSON",
    };
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {
      ok: false,
      error: "Studio analytics returned unexpected payload shape",
    };
  }

  return {
    ok: true,
    report: body as Record<string, unknown>,
  };
}
