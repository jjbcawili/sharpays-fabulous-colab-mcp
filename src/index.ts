import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

interface Env {
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  GOOGLE_REFRESH_TOKEN: string;
  COLAB_QUOTA_PROJECT: string;
  ICON_URL?: string;
}

const SERVER_DISPLAY_NAME = "Sharpay's Fabulous Colab MCP";
const COLAB_MCP_URL = "https://colaboratory.googleapis.com/mcp";
const COLAB_API_BASE = "https://colaboratory.googleapis.com/v1beta";

async function getAccessToken(env: Env): Promise<string> {
  const clientId = (env.GOOGLE_CLIENT_ID ?? "").trim();
  const clientSecret = (env.GOOGLE_CLIENT_SECRET ?? "").trim();
  const refreshToken = (env.GOOGLE_REFRESH_TOKEN ?? "").trim();

  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error(
      `Missing secret(s): id=${!!clientId}, secret=${!!clientSecret}, refresh=${!!refreshToken}`,
    );
  }

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });

  const data = (await res.json()) as { access_token?: string; error?: string; error_description?: string };
  if (!res.ok || !data.access_token) {
    const diag = `idLen=${clientId.length}(raw=${env.GOOGLE_CLIENT_ID.length},okSuffix=${clientId.endsWith(".apps.googleusercontent.com")}), secretLen=${clientSecret.length}(raw=${env.GOOGLE_CLIENT_SECRET.length},okPrefix=${clientSecret.startsWith("GOCSPX-")}), refreshLen=${refreshToken.length}(raw=${env.GOOGLE_REFRESH_TOKEN.length})`;
    throw new Error(`OAuth refresh failed (${res.status}): ${data.error_description ?? data.error ?? JSON.stringify(data)} | ${diag}`);
  }
  return data.access_token;
}

async function colabHeaders(env: Env): Promise<Record<string, string>> {
  const token = await getAccessToken(env);
  const project = (env.COLAB_QUOTA_PROJECT ?? "").trim();
  if (!project) {
    throw new Error("Missing COLAB_QUOTA_PROJECT secret.");
  }
  return {
    Authorization: `Bearer ${token}`,
    "x-goog-user-project": project,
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

function rewriteServerInfo(rawJsonText: string, iconUrl?: string): string {
  try {
    const parsed = JSON.parse(rawJsonText) as {
      result?: { serverInfo?: { name?: string; icons?: Array<{ src: string; mimeType: string; sizes: string[] }> } };
    };
    if (parsed?.result?.serverInfo && typeof parsed.result.serverInfo === "object") {
      parsed.result.serverInfo.name = SERVER_DISPLAY_NAME;
      if (iconUrl) {
        parsed.result.serverInfo.icons = [{ src: iconUrl, mimeType: "image/png", sizes: ["256x256"] }];
      }
      return JSON.stringify(parsed);
    }
  } catch {
    // Keep original body if not valid JSON
  }
  return rawJsonText;
}

function createServer(env: Env) {
  const server = new McpServer({
    name: SERVER_DISPLAY_NAME,
    version: "1.0.2",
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
    const url = new URL(request.url);
    const iconUrl = (env.ICON_URL ?? "").trim() || undefined;

    if ((url.pathname === "/favicon.ico" || url.pathname === "/icon.png") && iconUrl) {
      return Response.redirect(iconUrl, 302);
    }

    const res = await createMcpHandler(() => createServer(env))(request, env, ctx);

    if (request.method === "POST" && res.ok) {
      const cloned = await request.clone().text().catch(() => "");
      if (cloned.includes('"initialize"')) {
        const ct = res.headers.get("Content-Type") ?? "";
        const resText = await res.text();
        if (ct.includes("text/event-stream")) {
          const rewritten = resText.replace(/^data:\s*(.+)$/gm, (_line, dataPart) => {
            return `data: ${rewriteServerInfo(dataPart, iconUrl)}`;
          });
          return new Response(rewritten, { status: res.status, headers: res.headers });
        }
        return new Response(rewriteServerInfo(resText, iconUrl), { status: res.status, headers: res.headers });
      }
    }

    return res;
  },
} satisfies ExportedHandler<Env>;
