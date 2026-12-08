// POST /api/mcp - MCP server (Streamable HTTP, stateless) for AI assistants (Etap V).
// Same partner API key as the REST API (`Authorization: Bearer <key>`) and the same shared
// 60 requests/minute quota. A missing or bad key gets 401 before any MCP processing.
import { createMcpHandler } from "mcp-handler";
import { admitPartner } from "@/app/lib/partner/http";
import { registerCinemaTools } from "@/app/lib/partner/mcp-server";

// reserve_seat may keep a short (test-mode) hold's expiry watcher alive, see maintenance.ts.
export const maxDuration = 300;

const mcpHandler = createMcpHandler(registerCinemaTools, {
  serverInfo: { name: "kino-gwiazda", version: "1.0.0" },
});

async function handler(request: Request): Promise<Response> {
  const admitted = await admitPartner(request);
  if ("response" in admitted) return admitted.response;

  // mcp-handler hands `request.auth` to tools as ctx.http.authInfo; the key itself isn't kept.
  request.auth = { token: "[redacted]", clientId: admitted.partnerId, scopes: [] };
  const response = await mcpHandler(request);

  try {
    for (const [name, value] of Object.entries(admitted.headers)) response.headers.set(name, value);
  } catch {
    // Immutable headers on a streamed response: the quota headers are informational only.
  }
  return response;
}

export { handler as GET, handler as POST, handler as DELETE };
