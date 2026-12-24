import OAuthProvider from "@cloudflare/workers-oauth-provider";

import { defaultHandler } from "./github-oauth.ts";
import { handleMcpRequest } from "./mcp-server.ts";
import { isAllowedRedirectUri, normalizePublicRequest } from "./security.ts";
import type { AuthUserProps, Env } from "./types.ts";

const mcpApiHandler: Required<Pick<ExportedHandler<Env>, "fetch">> = {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    return handleMcpRequest(
      request,
      env,
      ctx.props as AuthUserProps | undefined,
    );
  },
};

function createOAuthProvider(request: Request, env: Env) {
  const origin = new URL(request.url).origin;
  const resourceUrl = `${origin}/mcp`;

  return new OAuthProvider({
    apiRoute: "/mcp",
    apiHandler: mcpApiHandler,
    defaultHandler,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    scopesSupported: ["brain:read", "brain:write"],
    requiredScopes: ["brain:read", "brain:write"],
    resourceMetadata: {
      resource: resourceUrl,
      resource_name: "hirahmat-brain MCP Server",
      bearer_methods_supported: ["header"],
    },
    clientRegistrationCallback: ({ clientMetadata }) => {
      const uris = clientMetadata.redirect_uris;
      if (!Array.isArray(uris) || uris.length === 0) {
        return {
          code: "invalid_redirect_uri",
          description: "redirect_uris must be a non-empty array.",
          status: 400,
        };
      }
      for (const uri of uris) {
        if (
          typeof uri !== "string" ||
          !isAllowedRedirectUri(uri, env.ALLOWED_REDIRECT_URIS)
        ) {
          console.warn("[hirahmat-brain] DCR rejected redirect_uri:", String(uri));
          return {
            code: "invalid_redirect_uri",
            description: `Redirect URI "${String(uri)}" is not allowed by hirahmat-brain policy.`,
            status: 400,
          };
        }
      }
    },
  });
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const normalized = normalizePublicRequest(request, env.PUBLIC_ORIGIN);
    const provider = createOAuthProvider(normalized, env);
    return provider.fetch(normalized, env, ctx);
  },
} satisfies ExportedHandler<Env>;
