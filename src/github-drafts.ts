import {
  getArticleRepoPath,
  isValidSlug,
  normalizeCategoryInput,
  parseArticleFilename,
  parseArticleMdx,
  serializeArticleMdx,
} from "./frontmatter.ts";
import type {
  AgentSource,
  ArticleCategory,
  ArticleFrontmatter,
  ArticleLocale,
  ArticleStatus,
  DraftRecord,
  DraftSummary,
} from "./types.ts";

const GITHUB_API_BASE = "https://api.github.com";

export interface GithubDraftsConfig {
  owner: string;
  repo: string;
  branch: string;
  token: string;
  fetchImpl?: typeof fetch;
}

interface GithubDirEntry {
  name: string;
  path: string;
  sha: string;
  type: string;
}

interface GithubFileResponse {
  path: string;
  sha: string;
  content?: string;
  encoding?: string;
}

interface DraftNotesRow {
  slug: string;
  lang: string;
  notes: string;
  updated_by: string;
  updated_at: string;
}

function encodeBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function decodeBase64Utf8(base64: string): string {
  const binary = atob(base64.replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

function buildGithubHeaders(token: string): Record<string, string> {
  if (!token.trim()) {
    throw new Error("GITHUB_CONTENT_TOKEN is not configured.");
  }
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "hirahmat-brain-mcp",
  };
}

async function readGithubFile(
  cfg: GithubDraftsConfig,
  repoPath: string,
): Promise<{ path: string; sha: string; content: string } | null> {
  const fetchFn = cfg.fetchImpl ?? fetch;
  const encodedPath = repoPath.split("/").map(encodeURIComponent).join("/");
  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${encodedPath}?ref=${encodeURIComponent(cfg.branch)}`;

  const res = await fetchFn(url, { headers: buildGithubHeaders(cfg.token) });
  if (res.status === 404) return null;
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`GitHub read failed (${res.status}): ${detail.slice(0, 200)}`);
  }

  const json = (await res.json()) as GithubFileResponse;
  const content =
    json.encoding === "base64" && json.content
      ? decodeBase64Utf8(json.content)
      : "";
  return {
    path: json.path || repoPath,
    sha: json.sha,
    content,
  };
}

async function readDraftNotes(
  db: D1Database,
  slug: string,
  lang: ArticleLocale,
): Promise<DraftNotesRow | null> {
  return db
    .prepare(
      "SELECT slug, lang, notes, updated_by, updated_at FROM draft_notes WHERE slug = ? AND lang = ?",
    )
    .bind(slug, lang)
    .first<DraftNotesRow>();
}

async function upsertDraftNotes(
  db: D1Database,
  slug: string,
  lang: ArticleLocale,
  notes: string,
  source: AgentSource,
  nowIso: string,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO draft_notes (slug, lang, notes, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(slug, lang) DO UPDATE SET
         notes = excluded.notes,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`,
    )
    .bind(slug, lang, notes, source, nowIso)
    .run();
}

export interface ListDraftsOptions {
  status?: ArticleStatus | "all";
  lang?: ArticleLocale;
}

export async function listDrafts(
  cfg: GithubDraftsConfig,
  options: ListDraftsOptions = {},
): Promise<DraftSummary[]> {
  const fetchFn = cfg.fetchImpl ?? fetch;
  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/content/articles?ref=${encodeURIComponent(cfg.branch)}`;
  const res = await fetchFn(url, { headers: buildGithubHeaders(cfg.token) });

  if (res.status === 404) return [];
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`GitHub list failed (${res.status}): ${detail.slice(0, 200)}`);
  }

  const entries = (await res.json()) as GithubDirEntry[];
  const matchedFiles = entries
    .filter((entry) => entry.type === "file")
    .map((entry) => {
      const parsed = parseArticleFilename(entry.name);
      return parsed ? { entry, ...parsed } : null;
    })
    .filter(
      (item): item is { entry: GithubDirEntry; slug: string; locale: ArticleLocale } =>
        item !== null && (!options.lang || item.locale === options.lang),
    );

  const loaded = await Promise.all(
    matchedFiles.map(async ({ entry, slug, locale }): Promise<DraftSummary | null> => {
      const file = await readGithubFile(cfg, entry.path);
      if (!file) return null;
      const { frontmatter } = parseArticleMdx(file.content, slug);
      return {
        slug: frontmatter.slug || slug,
        title: frontmatter.title,
        desc: frontmatter.desc,
        lang: locale,
        category: frontmatter.category,
        status: frontmatter.status,
        sha: file.sha,
        path: file.path,
        publishedOn: frontmatter.publishedOn,
        updatedOn: frontmatter.updatedOn,
      };
    }),
  );

  const statusFilter = options.status ?? "draft";
  return loaded
    .filter((item): item is DraftSummary => item !== null)
    .filter((item) => statusFilter === "all" || item.status === statusFilter)
    .sort((a, b) => {
      const timeDiff =
        (Date.parse(b.updatedOn || b.publishedOn) || 0) -
        (Date.parse(a.updatedOn || a.publishedOn) || 0);
      if (timeDiff !== 0) return timeDiff;
      return a.slug.localeCompare(b.slug);
    });
}

export async function getDraft(
  cfg: GithubDraftsConfig,
  db: D1Database,
  slug: string,
  lang: ArticleLocale = "id",
): Promise<DraftRecord | null> {
  if (!isValidSlug(slug)) {
    throw new Error(`Invalid slug "${slug}". Use lowercase kebab-case.`);
  }
  const repoPath = getArticleRepoPath(slug, lang);
  const [file, noteRow] = await Promise.all([
    readGithubFile(cfg, repoPath),
    readDraftNotes(db, slug, lang),
  ]);
  if (!file) return null;

  const { frontmatter, body } = parseArticleMdx(file.content, slug);
  return {
    slug: frontmatter.slug || slug,
    title: frontmatter.title,
    desc: frontmatter.desc,
    lang,
    category: frontmatter.category,
    status: frontmatter.status,
    sha: file.sha,
    path: file.path,
    publishedOn: frontmatter.publishedOn,
    updatedOn: frontmatter.updatedOn,
    content_md: body,
    notes: noteRow?.notes ?? "",
    notes_updated_by: noteRow?.updated_by ?? "",
    notes_updated_at: noteRow?.updated_at ?? "",
  };
}

export interface UpsertDraftInput {
  slug: string;
  title: string;
  desc?: string;
  lang: ArticleLocale;
  category?: string;
  content_md: string;
  notes?: string;
  expected_sha?: string;
  source: AgentSource;
}

export type UpsertDraftResult =
  | { ok: true; created: boolean; record: DraftRecord; commit_sha: string }
  | {
      ok: false;
      conflict?: true;
      protected_published?: true;
      message: string;
      current: DraftRecord | null;
    };

export async function upsertDraft(
  cfg: GithubDraftsConfig,
  db: D1Database,
  input: UpsertDraftInput,
  nowIso = new Date().toISOString(),
): Promise<UpsertDraftResult> {
  if (!isValidSlug(input.slug)) {
    throw new Error(
      `Invalid slug "${input.slug}". Use lowercase kebab-case (a-z, 0-9, hyphens).`,
    );
  }

  const repoPath = getArticleRepoPath(input.slug, input.lang);
  const existing = await getDraft(cfg, db, input.slug, input.lang);

  // Safety guard: never allow MCP draft writes to overwrite a published article
  if (existing && existing.status === "published") {
    return {
      ok: false,
      protected_published: true,
      message: `Refused to overwrite published article "${input.slug}" (${input.lang}). Edit published posts in studio.hirahmat.dev instead.`,
      current: existing,
    };
  }

  if (!existing && input.expected_sha && input.expected_sha.trim() !== "") {
    return {
      ok: false,
      conflict: true,
      message: `Conflict on draft "${input.slug}" (${input.lang}): expected_sha "${input.expected_sha}" was supplied, but the file does not exist yet.`,
      current: null,
    };
  }

  if (
    existing &&
    input.expected_sha &&
    input.expected_sha.trim() !== "" &&
    existing.sha !== input.expected_sha.trim()
  ) {
    return {
      ok: false,
      conflict: true,
      message: `SHA conflict on draft "${input.slug}" (${input.lang}): expected "${input.expected_sha}", but latest GitHub SHA is "${existing.sha}". Review latest content before retrying.`,
      current: existing,
    };
  }

  const category: ArticleCategory = input.category
    ? normalizeCategoryInput(input.category)
    : existing?.category ?? "Blog";

  const todayDate = nowIso.slice(0, 10);
  const frontmatter: ArticleFrontmatter = {
    slug: input.slug,
    title: input.title.trim(),
    desc:
      typeof input.desc === "string"
        ? input.desc.trim()
        : existing?.desc ?? "",
    cover: "",
    coverAlt: "",
    category,
    // Always lock status to "draft" — publishing stays strictly in studio.hirahmat.dev
    status: "draft",
    publishedOn: existing?.publishedOn || todayDate,
    updatedOn: nowIso,
  };

  // Preserve existing cover / coverAlt when updating an existing draft
  if (existing) {
    const rawFile = await readGithubFile(cfg, repoPath);
    if (rawFile) {
      const parsed = parseArticleMdx(rawFile.content, input.slug);
      frontmatter.cover = parsed.frontmatter.cover;
      frontmatter.coverAlt = parsed.frontmatter.coverAlt;
    }
  }

  const serialized = serializeArticleMdx(frontmatter, input.content_md);
  const fetchFn = cfg.fetchImpl ?? fetch;
  const encodedPath = repoPath.split("/").map(encodeURIComponent).join("/");
  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${encodedPath}`;

  const body: Record<string, string> = {
    message: existing
      ? `content(draft): update ${input.slug} (${input.lang}) via ${input.source}`
      : `content(draft): add ${input.slug} (${input.lang}) via ${input.source}`,
    content: encodeBase64Utf8(serialized),
    branch: cfg.branch,
  };
  if (existing) {
    body.sha = input.expected_sha?.trim() || existing.sha;
  }

  const res = await fetchFn(url, {
    method: "PUT",
    headers: {
      ...buildGithubHeaders(cfg.token),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (res.status === 409 || res.status === 422) {
    const latest = await getDraft(cfg, db, input.slug, input.lang);
    return {
      ok: false,
      conflict: true,
      message: `GitHub SHA conflict while saving draft "${input.slug}" (${input.lang}). Reload latest content and retry.`,
      current: latest,
    };
  }

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`GitHub write failed (${res.status}): ${detail.slice(0, 200)}`);
  }

  const json = (await res.json()) as {
    content?: { sha?: string; path?: string };
    commit?: { sha?: string };
  };

  if (typeof input.notes === "string") {
    await upsertDraftNotes(db, input.slug, input.lang, input.notes, input.source, nowIso);
  }

  const noteRow = await readDraftNotes(db, input.slug, input.lang);
  const record: DraftRecord = {
    slug: frontmatter.slug,
    title: frontmatter.title,
    desc: frontmatter.desc,
    lang: input.lang,
    category: frontmatter.category,
    status: "draft",
    sha: json.content?.sha || "",
    path: json.content?.path || repoPath,
    publishedOn: frontmatter.publishedOn,
    updatedOn: frontmatter.updatedOn,
    content_md: input.content_md.replace(/\r\n/g, "\n").trim(),
    notes: noteRow?.notes ?? "",
    notes_updated_by: noteRow?.updated_by ?? "",
    notes_updated_at: noteRow?.updated_at ?? "",
  };

  return {
    ok: true,
    created: !existing,
    record,
    commit_sha: json.commit?.sha || "",
  };
}
