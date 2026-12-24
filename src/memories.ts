import type { AgentSource, MemoryRecord, MemorySummary } from "./types.ts";

interface MemoryRow {
  key: string;
  title: string;
  content_md?: string;
  tags: string;
  version: number;
  updated_by: string;
  updated_at: string;
}

export const MEMORY_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,119}$/;

export function parseTags(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean);
    }
  } catch {
    // ignore invalid json
  }
  return [];
}

function toSummary(row: MemoryRow): MemorySummary {
  return {
    key: row.key,
    title: row.title,
    tags: parseTags(row.tags),
    version: Number(row.version),
    updated_by: row.updated_by,
    updated_at: row.updated_at,
  };
}

function toRecord(row: MemoryRow): MemoryRecord {
  return {
    ...toSummary(row),
    content_md: row.content_md ?? "",
  };
}

export async function listMemories(
  db: D1Database,
  options: { tag?: string } = {},
): Promise<MemorySummary[]> {
  const result = await db
    .prepare(
      "SELECT key, title, tags, version, updated_by, updated_at FROM memories ORDER BY updated_at DESC, key ASC",
    )
    .all<MemoryRow>();

  const rows = (result.results ?? []).map(toSummary);
  const filterTag = options.tag?.trim().toLowerCase();
  if (!filterTag) return rows;
  return rows.filter((row) =>
    row.tags.some((t) => t.toLowerCase() === filterTag),
  );
}

export async function getMemory(
  db: D1Database,
  key: string,
): Promise<MemoryRecord | null> {
  const row = await db
    .prepare(
      "SELECT key, title, content_md, tags, version, updated_by, updated_at FROM memories WHERE key = ?",
    )
    .bind(key)
    .first<MemoryRow>();

  return row ? toRecord(row) : null;
}

export interface UpsertMemoryInput {
  key: string;
  title: string;
  content_md: string;
  tags?: string[];
  expected_version?: number;
  source: AgentSource;
}

export type UpsertMemoryResult =
  | { ok: true; created: boolean; record: MemoryRecord }
  | { ok: false; conflict: true; message: string; current: MemoryRecord | null };

export async function upsertMemory(
  db: D1Database,
  input: UpsertMemoryInput,
  nowIso = new Date().toISOString(),
): Promise<UpsertMemoryResult> {
  if (!MEMORY_KEY_PATTERN.test(input.key)) {
    throw new Error(
      `Invalid memory key "${input.key}". Use lowercase letters, digits, ".", "_", or "-".`,
    );
  }

  const normalizedTags = Array.from(
    new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean)),
  );
  const tagsJson = JSON.stringify(normalizedTags);

  const existing = await getMemory(db, input.key);

  if (!existing) {
    if (
      typeof input.expected_version === "number" &&
      input.expected_version !== 0
    ) {
      return {
        ok: false,
        conflict: true,
        message: `Conflict on memory "${input.key}": expected version ${input.expected_version}, but the record does not exist yet.`,
        current: null,
      };
    }

    const inserted = await db
      .prepare(
        `INSERT INTO memories (key, title, content_md, tags, version, updated_by, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(key) DO NOTHING`,
      )
      .bind(
        input.key,
        input.title.trim(),
        input.content_md,
        tagsJson,
        input.source,
        nowIso,
      )
      .run();

    const changes = inserted.meta?.changes ?? 0;
    if (changes === 0) {
      const latest = await getMemory(db, input.key);
      return {
        ok: false,
        conflict: true,
        message: `Conflict on memory "${input.key}": record was created concurrently (now at version ${latest?.version ?? "unknown"}).`,
        current: latest,
      };
    }

    const record = await getMemory(db, input.key);
    if (!record) {
      throw new Error(`Failed to reload newly inserted memory "${input.key}"`);
    }
    return { ok: true, created: true, record };
  }

  if (
    typeof input.expected_version === "number" &&
    existing.version !== input.expected_version
  ) {
    return {
      ok: false,
      conflict: true,
      message: `Version conflict on memory "${input.key}": expected version ${input.expected_version}, but current version is ${existing.version}. Review latest content before retrying.`,
      current: existing,
    };
  }

  const targetVersion =
    typeof input.expected_version === "number"
      ? input.expected_version
      : existing.version;

  const updated = await db
    .prepare(
      `UPDATE memories
       SET title = ?, content_md = ?, tags = ?, version = version + 1, updated_by = ?, updated_at = ?
       WHERE key = ? AND version = ?`,
    )
    .bind(
      input.title.trim(),
      input.content_md,
      tagsJson,
      input.source,
      nowIso,
      input.key,
      targetVersion,
    )
    .run();

  const changes = updated.meta?.changes ?? 0;
  if (changes === 0) {
    const latest = await getMemory(db, input.key);
    return {
      ok: false,
      conflict: true,
      message: `Version conflict on memory "${input.key}": updated concurrently while saving (latest version is ${latest?.version ?? "unknown"}).`,
      current: latest,
    };
  }

  const record = await getMemory(db, input.key);
  if (!record) {
    throw new Error(`Failed to reload updated memory "${input.key}"`);
  }
  return { ok: true, created: false, record };
}
