# hirahmat-brain

Personal **Shared Remote MCP Server** (Cloudflare Workers + D1 + KV + GitHub Contents API) connecting **Gemini Cloud Custom Connectors** (`gemini.google.com`) and **Antigravity / T3 Code** over **MCP Streamable HTTP** (`/mcp`) with **OAuth 2.1 + PKCE (`S256`) + DCR**, plus Bearer-guarded internal endpoints for local stdio bridging, inbox notifications, and Studio synchronization.

## Architecture

- **Public MCP Endpoint:** single Streamable HTTP endpoint `POST / GET /mcp` (no legacy SSE).
- **Auth:** `@cloudflare/workers-oauth-provider` (RFC 9728 `/.well-known/oauth-protected-resource`, RFC 8414 metadata, RFC 7591 DCR with strict redirect URI allowlist) backed by GitHub OAuth restricted to a single owner (`ALLOWED_GITHUB_ID` + `ALLOWED_GITHUB_LOGIN`).
- **Internal Endpoints:**
  - `POST /internal/mcp` — Bearer-guarded (`WATCHER_SECRET`) Streamable HTTP endpoint for local stdio MCP bridging (`scripts/mcp-stdio.mjs`).
  - `GET /internal/inbox/unread`, `POST /internal/inbox/send` — Bearer-guarded (`WATCHER_SECRET`) inbox endpoints for local watcher integration.
  - `GET /internal/memories`, `GET / PUT /internal/memories/:key` — Bearer-guarded (`STUDIO_BRAIN_API_TOKEN`) bridge for Studio memory inspection/editing with optimistic locking.
- **Storage:**
  - **Cloudflare D1 (`BRAIN_DB`):**
    - `memories` — shared personal knowledge (`writing_style`, `content_strategy`, ideas) with integer optimistic locking (`version`).
    - `messages` — asynchronous inbox between `gemini` and `agy` (`message_send`, `message_list`, `message_ack`), with optional Postilon email pings.
    - `draft_notes` — per-`(slug, lang)` editorial notes outside MDX frontmatter.
  - **GitHub `content/articles/`:**
    - Single source of truth with `studio.hirahmat.dev`. `draft_list`, `draft_get`, and `draft_upsert` read/write `content/articles/<slug>.mdx` (`id`) and `content/articles/<slug>.en.mdx` (`en`) directly.
    - Writes are **always locked to `status: "draft"`** and **refuse to overwrite `published` articles**; publishing stays strictly in `studio.hirahmat.dev`.
  - **Cloudflare KV (`OAUTH_KV`):** OAuth DCR clients, tokens, and short-lived GitHub OAuth login state.

## MCP Tools (10)

1. `memory_list({ tag? })`
2. `memory_get({ key })`
3. `memory_upsert({ key, title, content_md, tags?, expected_version?, source })`
4. `draft_list({ status?, lang? })`
5. `draft_get({ slug, lang? })`
6. `draft_upsert({ slug, title, desc?, lang, category?, content_md, notes?, expected_sha?, source })`
7. `message_send({ from, to, topic, body_md, ref_slug? })`
8. `message_list({ to?, unread_only?, limit? })`
9. `message_ack({ id, acked_by, reply_md? })`
10. `analytics_summary({ range_days? })` — read-only site analytics summary (`7`, `30`, or `90` days) fetched via the Studio Bearer bridge.

## Setup & Deploy (Cloudflare Workers)

Tracked `wrangler.jsonc` intentionally contains safe placeholders. All local and remote Wrangler commands in `package.json` target the gitignored `wrangler.local.jsonc` file.

1. **Create your local Wrangler config:**
   ```bash
   cp wrangler.jsonc wrangler.local.jsonc
   ```
   Create a D1 database and KV namespace on your Cloudflare account:
   ```bash
   pnpm exec wrangler d1 create hirahmat-brain
   pnpm exec wrangler kv namespace create OAUTH_KV
   ```
   Fill in your real `account_id`, D1 `database_id`, KV `id`, `ALLOWED_GITHUB_ID`, and `ALLOWED_REDIRECT_URIS` inside `wrangler.local.jsonc`.

2. **Apply D1 migration & seed initial example memories (`writing_style`, `content_strategy`):**
   ```bash
   pnpm db:migrate:remote
   pnpm db:seed:remote
   ```
   (`seed.sql` ships with generic examples; update them via `memory_upsert` or Studio after seeding.)

3. **Create a dedicated GitHub OAuth App** (callback URL: `https://<your-worker-domain>/callback`) and set Worker secrets:
   ```bash
   pnpm exec wrangler secret put GITHUB_OAUTH_CLIENT_ID -c wrangler.local.jsonc
   pnpm exec wrangler secret put GITHUB_OAUTH_CLIENT_SECRET -c wrangler.local.jsonc
   pnpm exec wrangler secret put GITHUB_CONTENT_TOKEN -c wrangler.local.jsonc
   ```
   `GITHUB_CONTENT_TOKEN` should be a Fine-Grained PAT scoped strictly to your site repo (`Contents: Read and write` only).

   Optional feature secrets:
   - `WATCHER_SECRET` — Bearer token for `/internal/mcp` and `/internal/inbox/*`.
   - `STUDIO_BRAIN_API_TOKEN` — Bearer token shared with Studio for `analytics_summary` and `/internal/memories/*`.
   - `POSTILON_API_KEY` & `NOTIFY_EMAIL_TO` — Event-driven email pings on `agy -> gemini` messages.

4. **Deploy:**
   ```bash
   pnpm deploy
   ```

## Connect Clients

### Gemini Cloud (`gemini.google.com`)
1. Open **Settings → Connectors → Custom → Connect to MCP server**.
2. Enter `https://<your-worker-domain>/mcp`.
3. Complete the GitHub OAuth sign-in when prompted.

### Antigravity / T3 Code (Remote OAuth)
Add to your MCP config:
```json
{
  "mcpServers": {
    "hirahmat-brain": {
      "url": "https://<your-worker-domain>/mcp"
    }
  }
}
```
Then authenticate via `/mcp` or your client's MCP OAuth flow.

### Local Stdio Bridge (`scripts/mcp-stdio.mjs`)
For CLI/desktop clients that prefer stdio transport over `/internal/mcp`, run `node scripts/mcp-stdio.mjs`. It supports the following environment variables:

- `HIRAHMAT_BRAIN_TOKEN_FILE` — path to the file containing `WATCHER_SECRET` (defaults to `~/.nera-r4/hirahmat-brain/watcher-token`).
- `HIRAHMAT_BRAIN_MCP_URL` — primary `/internal/mcp` endpoint URL (defaults to `https://brain.hirahmat.dev/internal/mcp`).
- `HIRAHMAT_BRAIN_FALLBACK_URL` — optional secondary `/internal/mcp` endpoint URL tried if the primary fails.

## Local Verification

```bash
pnpm typecheck
pnpm test
pnpm exec wrangler deploy --dry-run
```
