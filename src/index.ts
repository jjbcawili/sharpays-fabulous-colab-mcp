import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

interface Env {
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  GOOGLE_REFRESH_TOKEN: string;
  COLAB_QUOTA_PROJECT: string;
}

const COLAB_MCP_URL = "https://colaboratory.googleapis.com/mcp";
const COLAB_API_BASE = "https://colaboratory.googleapis.com/v1beta";

async function getAccessToken(env: Env): Promise<string> {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.GOOGLE_REFRESH_TOKEN) {
    throw new Error("Missing GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, or GOOGLE_REFRESH_TOKEN secret.");
  }

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: env.GOOGLE_REFRESH_TOKEN,
      grant_type: "refresh_token",
    }),
  });

  const data = (await res.json()) as { access_token?: string; error?: string; error_description?: string };
  if (!res.ok || !data.access_token) {
    throw new Error(`OAuth refresh failed (${res.status}): ${data.error_description ?? data.error ?? JSON.stringify(data)}`);
  }
  return data.access_token;
}

async function colabHeaders(env: Env): Promise<Record<string, string>> {
  const token = await getAccessToken(env);
  if (!env.COLAB_QUOTA_PROJECT) {
    throw new Error("Missing COLAB_QUOTA_PROJECT secret.");
  }
  return {
    Authorization: `Bearer ${token}`,
    "x-goog-user-project": env.COLAB_QUOTA_PROJECT,
    "Content-Type": "application/json",
  };
}

async function callColabMcp(env: Env, method: string, params: Record<string, unknown> = {}) {
  const headers = await colabHeaders(env);
  const res = await fetch(COLAB_MCP_URL, {
    method: "POST",
    headers: {
      ...headers,
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method,
      params,
    }),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Colab MCP error (${res.status}): ${text}`);
  }
  return text;
}

function createServer(env: Env) {
  const server = new McpServer({
    name: "Sharpay's Fabulous Colab MCP Bridge",
    version: "1.0.0",
  });

  server.registerTool(
    "colab_mcp_list_tools",
    {
      description: "List all available tools exposed by Google's hosted Colab MCP endpoint.",
      inputSchema: z.object({}),
    },
    async () => {
      const result = await callColabMcp(env, "tools/list", {});
      return { content: [{ type: "text", text: result }] };
    },
  );

  server.registerTool(
    "colab_mcp_call",
    {
      description: "Call any tool on Google's hosted Colab MCP endpoint (use colab_mcp_list_tools first to inspect tool names and schemas).",
      inputSchema: z.object({
        tool_name: z.string().describe("Exact tool name from colab_mcp_list_tools"),
        arguments_json: z
          .string()
          .optional()
          .describe("JSON string of arguments object, e.g. '{}'"),
      }),
    },
    async ({ tool_name, arguments_json }) => {
      let args: Record<string, unknown> = {};
      if (arguments_json && arguments_json.trim()) {
        args = JSON.parse(arguments_json) as Record<string, unknown>;
      }
      const result = await callColabMcp(env, "tools/call", {
        name: tool_name,
        arguments: args,
      });
      return { content: [{ type: "text", text: result }] };
    },
  );

  server.registerTool(
    "colab_list_runtimes",
    {
      description: "List active Google Colab runtimes via the Colab REST API.",
      inputSchema: z.object({}),
    },
    async () => {
      const headers = await colabHeaders(env);
      const res = await fetch(`${COLAB_API_BASE}/runtimes`, { headers });
      const text = await res.text();
      if (!res.ok) {
        throw new Error(`Colab REST error (${res.status}): ${text}`);
      }
      return { content: [{ type: "text", text }] };
    },
  );

  return server;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return createMcpHandler(() => createServer(env))(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
