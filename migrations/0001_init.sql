-- Shared personal memories with optimistic locking (version)
CREATE TABLE IF NOT EXISTS memories (
  key TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  content_md TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  version INTEGER NOT NULL DEFAULT 1,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memories_updated_at ON memories(updated_at DESC);

-- Asynchronous agent-to-agent inbox (Gemini Cloud <-> Antigravity / T3)
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  sender TEXT NOT NULL,
  recipient TEXT NOT NULL,
  topic TEXT NOT NULL,
  body_md TEXT NOT NULL,
  ref_slug TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'unread',
  reply_md TEXT NOT NULL DEFAULT '',
  acked_by TEXT NOT NULL DEFAULT '',
  acked_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_recipient_status ON messages(recipient, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_created_at ON messages(created_at DESC);

-- Editorial notes per (slug, lang) kept outside hirahmat.dev MDX frontmatter
CREATE TABLE IF NOT EXISTS draft_notes (
  slug TEXT NOT NULL,
  lang TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (slug, lang)
);
