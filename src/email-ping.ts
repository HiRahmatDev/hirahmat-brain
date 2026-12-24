import type { Env, MessageRecord } from "./types.ts";

export type EmailPingStatus = "sent" | "skipped" | "failed";

export interface EmailPingResult {
  status: EmailPingStatus;
  emailId?: string;
  reason?: string;
}

export interface EmailPingOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_POSTILON_BASE_URL = "https://api.postilon.com";
const DEFAULT_TIMEOUT_MS = 5000;
const MAX_SNIPPET_CHARS = 300;

export function isEmailPingEnabled(rawValue: string | undefined): boolean {
  if (typeof rawValue !== "string" || rawValue.trim() === "") {
    return true;
  }
  const normalized = rawValue.trim().toLowerCase();
  return !["false", "0", "off", "no"].includes(normalized);
}

export function shouldSendEmailPing(message: MessageRecord, env: Env): boolean {
  if (!isEmailPingEnabled(env.ENABLE_EMAIL_PING)) {
    return false;
  }
  const targetsGemini =
    message.recipient === "gemini" || message.recipient === "all";
  const fromGemini = message.sender === "gemini";
  return targetsGemini && !fromGemini;
}

export function truncateSnippet(
  bodyMd: string,
  maxChars = MAX_SNIPPET_CHARS,
): string {
  const cleaned = bodyMd.trim();
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
}

export function buildEmailPingContent(message: MessageRecord): {
  subject: string;
  text: string;
} {
  const safeTopic = sanitizeHeaderValue(message.topic);
  const subject = `[hirahmat-brain] ${message.sender} -> ${message.recipient}: ${safeTopic}`;

  const lines = [
    `message_id: ${message.id}`,
    `from: ${message.sender}`,
    `to: ${message.recipient}`,
    `topic: ${safeTopic}`,
  ];
  if (message.ref_slug) {
    lines.push(`ref_slug: ${sanitizeHeaderValue(message.ref_slug)}`);
  }
  lines.push(`created_at: ${message.created_at}`);
  lines.push("");
  lines.push("snippet:");
  lines.push(truncateSnippet(message.body_md, MAX_SNIPPET_CHARS));
  lines.push("");
  lines.push("---");
  lines.push(
    "Read the full message in hirahmat-brain MCP (message_list / message_ack).",
  );

  return { subject, text: lines.join("\n") };
}

export async function sendEmailPing(
  env: Env,
  message: MessageRecord,
  options: EmailPingOptions = {},
): Promise<EmailPingResult> {
  if (!shouldSendEmailPing(message, env)) {
    return { status: "skipped", reason: "condition_not_met" };
  }

  const apiKey = env.POSTILON_API_KEY?.trim();
  const from = env.NOTIFY_EMAIL_FROM?.trim();
  const to = env.NOTIFY_EMAIL_TO?.trim();

  if (!apiKey || !from || !to) {
    return { status: "skipped", reason: "not_configured" };
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const baseUrl = (env.POSTILON_BASE_URL?.trim() || DEFAULT_POSTILON_BASE_URL).replace(
    /\/+$/,
    "",
  );
  const endpoint = `${baseUrl}/v1/emails`;
  const { subject, text } = buildEmailPingContent(message);

  try {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: [to],
        subject,
        text,
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (response.status === 200 || response.status === 201 || response.status === 202) {
      const data = (await response.json().catch(() => null)) as
        | { id?: unknown; data?: { id?: unknown } }
        | null;
      const emailId =
        typeof data?.id === "string" && data.id.length > 0
          ? data.id
          : typeof data?.data?.id === "string" && data.data.id.length > 0
            ? data.data.id
            : undefined;
      if (emailId) {
        console.info(
          `[hirahmat-brain] email_ping=sent message_id=${message.id} email_id=${emailId}`,
        );
        return { status: "sent", emailId };
      }
      console.error(
        `[hirahmat-brain] email_ping=failed message_id=${message.id} reason=missing_id status=${response.status}`,
      );
      return { status: "failed", reason: `missing_id_${response.status}` };
    }

    const errBody = (await response.json().catch(() => null)) as
      | { code?: unknown; error?: unknown; message?: unknown }
      | null;
    const rawDetail =
      typeof errBody?.message === "string"
        ? errBody.message
        : typeof errBody?.error === "string"
          ? errBody.error
          : typeof errBody?.code === "string"
            ? errBody.code
            : "";
    const safeDetail = rawDetail.replace(/\s+/g, " ").trim().slice(0, 140);
    const reason = safeDetail
      ? `http_${response.status}:${safeDetail}`
      : `http_${response.status}`;
    console.error(
      `[hirahmat-brain] email_ping=failed message_id=${message.id} reason=${reason}`,
    );
    return { status: "failed", reason };
  } catch (error) {
    const reason =
      error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError")
        ? "timeout"
        : "network_error";
    console.error(
      `[hirahmat-brain] email_ping=failed message_id=${message.id} reason=${reason}`,
    );
    return { status: "failed", reason };
  }
}
