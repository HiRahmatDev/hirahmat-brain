# hirahmat-brain

Private **Shared Remote MCP Server** (Cloudflare Workers + D1 + KV + GitHub Contents API) connecting **Gemini Cloud Custom Connectors** (`gemini.google.com`) and **Antigravity / T3 Code** over **MCP Streamable HTTP** (`/mcp`) with **OAuth 2.1 + PKCE (`S256`) + DCR**.

## Architecture

- **Endpoint:** single Streamable HTTP endpoint `POST / GET /mcp` (no legacy SSE).
- **Auth:** `@cloudflare/workers-oauth-provider` (RFC 9728 `/.well-known/oauth-protected-resource`, RFC 8414 metadata, RFC 7591 DCR with strict redirect URI allowlist) backed by GitHub OAuth restricted to single owner (`ALLOWED_GITHUB_ID` + `ALLOWED_GITHUB_LOGIN`).
- **Storage:**
  - **Cloudflare D1 (`BRAIN_DB`):**
    - `memories` — shared personal knowledge (`writing_style`, `content_strategy`, ideas) with integer optimistic locking (`version`).
    - `messages` — asynchronous inbox between `gemini` and `agy` (`message_send`, `message_list`, `message_ack`).
    - `draft_notes` — per-`(slug, lang)` editorial notes outside MDX frontmatter.
  - **GitHub `HiRahmatDev/hirahmat.dev` (`content/articles/`):**
    - Single source of truth with `studio.hirahmat.dev`. `draft_list`, `draft_get`, and `draft_upsert` read/write `content/articles/<slug>.mdx` (`id`) and `content/articles/<slug>.en.mdx` (`en`) directly.
    - Writes are **always locked to `status: "draft"`** and **refuse to overwrite `published` articles**; publishing stays strictly in `studio.hirahmat.dev`.
  - **Cloudflare KV (`OAUTH_KV`):** OAuth DCR clients, tokens, and short-lived GitHub OAuth login state.

## MCP Tools (9)

1. `memory_list({ tag? })`
2. `memory_get({ key })`
3. `memory_upsert({ key, title, content_md, tags?, expected_version?, source })`
4. `draft_list({ status?, lang? })`
5. `draft_get({ slug, lang? })`
6. `draft_upsert({ slug, title, desc?, lang, category?, content_md, notes?, expected_sha?, source })`
7. `message_send({ from, to, topic, body_md, ref_slug? })`
8. `message_list({ to?, unread_only?, limit? })`
9. `message_ack({ id, acked_by, reply_md? })`

## Setup & Deploy (Cloudflare Workers)

1. **Create D1 database & KV namespace** (on personal Cloudflare account):
   ```bash
   pnpm exec wrangler d1 create hirahmat-brain
   pnpm exec wrangler kv namespace create OAUTH_KV
   ```
   Copy the returned `database_id` and KV `id` into `wrangler.jsonc`.

2. **Apply D1 migration & seed initial memories (`writing_style`, `content_strategy`):**
   ```bash
   pnpm db:migrate:remote
   pnpm db:seed:remote
   ```

3. **Create a dedicated GitHub OAuth App** (callback URL: `https://<your-worker-domain>/callback`) and set Worker secrets:
   ```bash
   pnpm exec wrangler secret put GITHUB_OAUTH_CLIENT_ID
   pnpm exec wrangler secret put GITHUB_OAUTH_CLIENT_SECRET
   pnpm exec wrangler secret put GITHUB_CONTENT_TOKEN
   ```
   `GITHUB_CONTENT_TOKEN` should be a Fine-Grained PAT scoped strictly to `HiRahmatDev/hirahmat.dev` (`Contents: Read and write` only).

4. **Deploy:**
   ```bash
   pnpm deploy
   ```

## Connect Clients

### Gemini Cloud (`gemini.google.com`)
1. Open **Sesuaikan → Konektor → `+ Kustom` → Terhubung ke server MCP**.
2. Enter `https://<your-worker-domain>/mcp`.
3. Complete the GitHub OAuth sign-in when prompted.

### Antigravity / T3 Code
Add to `~/.gemini/config/mcp_config.json` (or via `t3_mcp_server_update` in T3 Code):
```json
{
  "mcpServers": {
    "hirahmat-brain": {
      "url": "https://<your-worker-domain>/mcp"
    }
  }
}
```
Then authenticate via `/mcp` or the Antigravity Plugins → MCP Servers UI.

## Local Verification

```bash
pnpm typecheck
pnpm test
pnpm exec wrangler deploy --dry-run
```
