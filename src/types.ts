export type AgentSource = "gemini" | "agy" | "manual";
export type ArticleLocale = "id" | "en";
export type ArticleCategory = "Blog" | "Jurnal Proyek";
export type ArticleStatus = "published" | "draft";
export type MessageRecipient = "gemini" | "agy" | "all";
export type MessageStatus = "unread" | "acked";

export interface AuthUserProps {
  login: string;
  githubId: string;
  name: string;
}

export interface Env {
  BRAIN_DB: D1Database;
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: {
    parseAuthRequest(request: Request): Promise<AuthRequestInfo>;
    lookupClient(clientId: string): Promise<OAuthClientInfo | null>;
    completeAuthorization(options: {
      request: AuthRequestInfo;
      userId: string;
      metadata: Record<string, unknown>;
      scope: string[];
      props: AuthUserProps;
    }): Promise<{ redirectTo: string }>;
  };
  GITHUB_OWNER: string;
  GITHUB_REPO: string;
  GITHUB_BRANCH: string;
  ALLOWED_GITHUB_LOGIN: string;
  ALLOWED_GITHUB_ID: string;
  ALLOWED_ORIGINS?: string;
  ALLOWED_REDIRECT_URIS?: string;
  PUBLIC_ORIGIN?: string;
  GITHUB_OAUTH_CLIENT_ID: string;
  GITHUB_OAUTH_CLIENT_SECRET: string;
  GITHUB_CONTENT_TOKEN: string;
  WATCHER_SECRET?: string;
  ENABLE_EMAIL_PING?: string;
  NOTIFY_EMAIL_FROM?: string;
  NOTIFY_EMAIL_TO?: string;
  POSTILON_API_KEY?: string;
  POSTILON_BASE_URL?: string;
  STUDIO_BASE_URL?: string;
  STUDIO_BRAIN_API_TOKEN?: string;
}

export interface AuthRequestInfo {
  responseType: string;
  clientId: string;
  redirectUri: string;
  scope: string[];
  state: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
}

export interface OAuthClientInfo {
  clientId: string;
  clientName?: string;
  redirectUris: string[];
}

export interface MemorySummary {
  key: string;
  title: string;
  tags: string[];
  version: number;
  updated_by: string;
  updated_at: string;
}

export interface MemoryRecord extends MemorySummary {
  content_md: string;
}

export interface ArticleFrontmatter {
  slug: string;
  title: string;
  desc: string;
  cover: string;
  coverAlt: string;
  category: ArticleCategory;
  status: ArticleStatus;
  publishedOn: string;
  updatedOn: string;
}

export interface DraftSummary {
  slug: string;
  title: string;
  desc: string;
  lang: ArticleLocale;
  category: ArticleCategory;
  status: ArticleStatus;
  sha: string;
  path: string;
  publishedOn: string;
  updatedOn: string;
}

export interface DraftRecord extends DraftSummary {
  content_md: string;
  notes: string;
  notes_updated_by: string;
  notes_updated_at: string;
}

export interface MessageRecord {
  id: string;
  sender: string;
  recipient: MessageRecipient;
  topic: string;
  body_md: string;
  ref_slug: string;
  status: MessageStatus;
  reply_md: string;
  acked_by: string;
  acked_at: string;
  created_at: string;
}
