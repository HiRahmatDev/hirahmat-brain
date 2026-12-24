import type {
  AgentSource,
  MessageRecipient,
  MessageRecord,
  MessageStatus,
} from "./types.ts";

interface MessageRow {
  id: string;
  sender: string;
  recipient: string;
  topic: string;
  body_md: string;
  ref_slug: string;
  status: string;
  reply_md: string;
  acked_by: string;
  acked_at: string;
  created_at: string;
}

function toRecord(row: MessageRow): MessageRecord {
  const recipient: MessageRecipient =
    row.recipient === "gemini" || row.recipient === "agy" ? row.recipient : "all";
  const status: MessageStatus = row.status === "acked" ? "acked" : "unread";
  return {
    id: row.id,
    sender: row.sender,
    recipient,
    topic: row.topic,
    body_md: row.body_md,
    ref_slug: row.ref_slug || "",
    status,
    reply_md: row.reply_md || "",
    acked_by: row.acked_by || "",
    acked_at: row.acked_at || "",
    created_at: row.created_at,
  };
}

export interface SendMessageInput {
  from: AgentSource;
  to: MessageRecipient;
  topic: string;
  body_md: string;
  ref_slug?: string;
}

export async function sendMessage(
  db: D1Database,
  input: SendMessageInput,
  nowIso = new Date().toISOString(),
  id = crypto.randomUUID(),
): Promise<MessageRecord> {
  await db
    .prepare(
      `INSERT INTO messages (id, sender, recipient, topic, body_md, ref_slug, status, reply_md, acked_by, acked_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'unread', '', '', '', ?)`,
    )
    .bind(
      id,
      input.from,
      input.to,
      input.topic.trim(),
      input.body_md,
      (input.ref_slug ?? "").trim(),
      nowIso,
    )
    .run();

  const row = await db
    .prepare("SELECT * FROM messages WHERE id = ?")
    .bind(id)
    .first<MessageRow>();

  if (!row) {
    throw new Error(`Failed to reload message "${id}"`);
  }
  return toRecord(row);
}

export interface ListMessagesOptions {
  to?: MessageRecipient;
  unread_only?: boolean;
  limit?: number;
}

export async function listMessages(
  db: D1Database,
  options: ListMessagesOptions = {},
): Promise<MessageRecord[]> {
  const clauses: string[] = [];
  const binds: (string | number)[] = [];

  if (options.to && options.to !== "all") {
    clauses.push("(recipient = ? OR recipient = 'all')");
    binds.push(options.to);
  }
  if (options.unread_only) {
    clauses.push("status = 'unread'");
  }

  const limit = Math.min(Math.max(options.limit ?? 20, 1), 50);
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const sql = `SELECT * FROM messages ${where} ORDER BY created_at DESC LIMIT ?`;

  const result = await db
    .prepare(sql)
    .bind(...binds, limit)
    .all<MessageRow>();

  return (result.results ?? []).map(toRecord);
}

export interface AckMessageInput {
  id: string;
  acked_by: AgentSource;
  reply_md?: string;
}

export async function ackMessage(
  db: D1Database,
  input: AckMessageInput,
  nowIso = new Date().toISOString(),
): Promise<MessageRecord | null> {
  const existing = await db
    .prepare("SELECT * FROM messages WHERE id = ?")
    .bind(input.id)
    .first<MessageRow>();

  if (!existing) return null;

  const nextReply =
    typeof input.reply_md === "string" ? input.reply_md : existing.reply_md;

  await db
    .prepare(
      `UPDATE messages
       SET status = 'acked', reply_md = ?, acked_by = ?, acked_at = ?
       WHERE id = ?`,
    )
    .bind(nextReply, input.acked_by, nowIso, input.id)
    .run();

  const updated = await db
    .prepare("SELECT * FROM messages WHERE id = ?")
    .bind(input.id)
    .first<MessageRow>();

  return updated ? toRecord(updated) : null;
}
