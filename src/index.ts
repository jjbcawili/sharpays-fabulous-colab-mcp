import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

interface Env {
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_REFRESH_TOKEN?: string;
  GOOGLE_REFRESH_TOKEN_2?: string;
  COLAB_QUOTA_PROJECT?: string;
}

type AccountKey = "primary" | "backup";

const COLAB_MCP_URL = "https://colaboratory.googleapis.com/mcp";
const COLAB_API_BASE = "https://colaboratory.googleapis.com/v1beta";

const accountSchema = z
  .enum(["primary", "backup"])
  .optional()
  .describe("Google account to use: 'primary' (default) or 'backup' (GOOGLE_REFRESH_TOKEN_2).");

function readEnv(value: string | undefined): { raw: string; trimmed: string } {
  const raw = typeof value === "string" ? value : "";
  return { raw, trimmed: raw.trim() };
}

async function getAccessToken(env: Env, account: AccountKey = "primary"): Promise<string> {
  const clientId = readEnv(env.GOOGLE_CLIENT_ID);
  const clientSecret = readEnv(env.GOOGLE_CLIENT_SECRET);
  const rawRefresh = account === "backup" ? env.GOOGLE_REFRESH_TOKEN_2 : env.GOOGLE_REFRESH_TOKEN;
  const refreshToken = readEnv(rawRefresh);

  if (!clientId.trimmed || !clientSecret.trimmed || !refreshToken.trimmed) {
    throw new Error(
      `Missing secret(s) for account=${account}: id=${!!clientId.trimmed}, secret=${!!clientSecret.trimmed}, refresh=${!!refreshToken.trimmed}`,
    );
  }

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId.trimmed,
      client_secret: clientSecret.trimmed,
      refresh_token: refreshToken.trimmed,
      grant_type: "refresh_token",
    }),
  });

  const data = (await res.json()) as {
    access_token?: string;
    error?: string;
    error_description?: string;
  };

  if (!res.ok || !data.access_token) {
    const diag =
      `account=${account}, idLen=${clientId.trimmed.length}(raw=${clientId.raw.length},okSuffix=${clientId.trimmed.endsWith(".apps.googleusercontent.com")}), ` +
      `secretLen=${clientSecret.trimmed.length}(raw=${clientSecret.raw.length},okPrefix=${clientSecret.trimmed.startsWith("GOCSPX-")}), ` +
      `refreshLen=${refreshToken.trimmed.length}(raw=${refreshToken.raw.length})`;
    const reason = data.error_description ?? data.error ?? "No OAuth error details returned";
    throw new Error(`OAuth refresh failed (${res.status}): ${reason} | ${diag}`);
  }

  return data.access_token;
}

async function colabHeaders(
  env: Env,
  account: AccountKey = "primary",
): Promise<Record<string, string>> {
  const token = await getAccessToken(env, account);
  const project = readEnv(env.COLAB_QUOTA_PROJECT);

  if (!project.trimmed) {
    throw new Error(
      `Missing COLAB_QUOTA_PROJECT secret (rawLength=${project.raw.length}, trimmedLength=0).`,
    );
  }

  return {
    Authorization: `Bearer ${token}`,
    "x-goog-user-project": project.trimmed,
    "Content-Type": "application/json",
  };
}

async function callColabMcp(
  env: Env,
  method: string,
  params: Record<string, unknown> = {},
  account: AccountKey = "primary",
) {
  const headers = await colabHeaders(env, account);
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

  const responseText = await res.text();
  if (!res.ok) {
    throw new Error(`Colab MCP error (${res.status}) [account=${account}]; response body omitted from diagnostic.`);
  }
  return responseText;
}

function createServer(env: Env) {
  const server = new McpServer({
    name: "Sharpay's Fabulous Colab MCP Bridge",
    version: "1.1.0",
  });

  server.registerTool(
    "colab_mcp_list_tools",
    {
      description: "List all available tools exposed by Google's hosted Colab MCP endpoint.",
      inputSchema: z.object({
        account: accountSchema,
      }),
    },
    async ({ account }) => {
      const selected = account ?? "primary";
      const result = await callColabMcp(env, "tools/list", {}, selected);
      return { content: [{ type: "text", text: result }] };
    },
  );

  server.registerTool(
    "colab_mcp_call",
    {
      description:
        "Call any tool on Google's hosted Colab MCP endpoint (use colab_mcp_list_tools first to inspect tool names and schemas).",
      inputSchema: z.object({
        tool_name: z.string().describe("Exact tool name from colab_mcp_list_tools"),
        arguments_json: z
          .string()
          .optional()
          .describe("JSON string of arguments object, e.g. '{}'"),
        account: accountSchema,
      }),
    },
    async ({ tool_name, arguments_json, account }) => {
      let args: Record<string, unknown> = {};
      if (arguments_json && arguments_json.trim()) {
        args = JSON.parse(arguments_json.trim()) as Record<string, unknown>;
      }
      const result = await callColabMcp(
        env,
        "tools/call",
        {
          name: tool_name,
          arguments: args,
        },
        account ?? "primary",
      );
      return { content: [{ type: "text", text: result }] };
    },
  );

  server.registerTool(
    "colab_list_runtimes",
    {
      description: "List active Google Colab runtimes via the Colab REST API.",
      inputSchema: z.object({
        account: accountSchema,
      }),
    },
    async ({ account }) => {
      const selected = account ?? "primary";
      const headers = await colabHeaders(env, selected);
      const res = await fetch(`${COLAB_API_BASE}/runtimes`, { headers });
      const responseText = await res.text();
      if (!res.ok) {
        throw new Error(`Colab REST error (${res.status}) [account=${selected}]; response body omitted from diagnostic.`);
      }
      return { content: [{ type: "text", text: responseText }] };
    },
  );

  return server;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return createMcpHandler(() => createServer(env))(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
