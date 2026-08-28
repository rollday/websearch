import { createMcpHandler } from "agents/mcp/server";
import { createServer, type ServerEnv } from "./server.js";

// ────────────────────────── 环境变量 ──────────────────────────
export interface Env extends ServerEnv {
  MCP_API_KEY?: string;
  CORS_ORIGIN?: string;
  ALLOWED_HOSTS?: string;
}

// 部署后固定使用的自定义域名（用于 Host 校验；改域名时需同步改这里与 wrangler.jsonc）
const CUSTOM_HOSTNAME = "websearch.rollday.site";

const SERVER_NAME = "websearch";
const SERVER_VERSION = "1.0.0";
const MCP_ROUTE = "/mcp";

const TOOLS = [
  {
    name: "read_webpage",
    description: "Read the full text of a single known URL and return clean Markdown (web pages and PDFs).",
  },
  {
    name: "web_search",
    description: "Search the web with Exa: semantic search, deep reasoning, country filtering, and highlights/summary/full-text options.",
  },
];

// ────────────────────────── 鉴权辅助 ──────────────────────────

/**
 * 常数时间字符串比较，避免时序攻击。
 * 长度不同会提前返回（会泄露长度信息，但 API Key 长度并非敏感信息）；
 * 长度相同时按位异或，耗时与内容无关。
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) {
    diff |= left[i]! ^ right[i]!;
  }
  return diff === 0;
}

/** 从请求头提取客户端 API Key：Authorization: Bearer <key>（大小写不敏感）或 X-API-Key: <key>。 */
export function extractApiKey(request: Request): string {
  const authorization = request.headers.get("authorization");
  const bearer = /^bearer\s+/i.exec(authorization ?? "");
  if (bearer) {
    return authorization!.slice(bearer[0].length).trim();
  }
  const xApiKey = request.headers.get("x-api-key");
  return xApiKey?.trim() ?? "";
}

function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

function allowedHostnames(env: Env): string[] {
  const hosts = ["localhost", "127.0.0.1", CUSTOM_HOSTNAME];
  for (const raw of (env.ALLOWED_HOSTS ?? "").split(",")) {
    const host = raw.trim();
    if (host) hosts.push(host);
  }
  return hosts;
}

/**
 * 由 CORS_ORIGIN 推导 Origin 校验白名单：
 * - 默认/`*`：保持开放（鉴权由 MCP_API_KEY 负责），返回 "*"
 * - 具体来源（如 https://app.example.com）：只放行该 hostname 的浏览器 Origin
 */
function allowedOriginHostnames(env: Env): string[] | "*" {
  const origin = env.CORS_ORIGIN?.trim();
  if (!origin || origin === "*") return "*";
  try {
    const host = new URL(origin).hostname;
    if (host) return [host];
  } catch {
    // 非法值回退为开放
  }
  return "*";
}

// ────────────────────────── Worker 入口 ──────────────────────────

// 每个 isolate 只告警一次「未配置鉴权」
let warnedNoAuth = false;

const worker = {
  fetch(request: Request, env: Env, ctx: unknown) {
    const url = new URL(request.url);

    const mcpApiKey = env.MCP_API_KEY?.trim() ?? "";
    if (!mcpApiKey && !warnedNoAuth) {
      warnedNoAuth = true;
      console.warn(
        "[websearch] MCP_API_KEY is not configured; /mcp is open to everyone. Set the secret in production!",
      );
    }

    // 健康检查
    if (url.pathname === "/health") {
      return json({ status: "ok", name: SERVER_NAME, version: SERVER_VERSION });
    }

    // 服务信息 / 客户端连接指引
    if (url.pathname === "/") {
      return json({
        name: SERVER_NAME,
        version: SERVER_VERSION,
        mcpEndpoint: MCP_ROUTE,
        transport: "streamable-http",
        tools: TOOLS,
        authRequired: Boolean(mcpApiKey),
      });
    }

    // MCP 端点
    if (url.pathname === MCP_ROUTE) {
      // CORS 预检不要求鉴权
      if (request.method !== "OPTIONS" && mcpApiKey) {
        const provided = extractApiKey(request);
        if (!provided || !constantTimeEqual(provided, mcpApiKey)) {
          return json(
            { error: "Unauthorized: missing or invalid API key" },
            401,
            { "WWW-Authenticate": "Bearer" },
          );
        }
      }

      const handler = createMcpHandler(() => createServer(env), {
        route: MCP_ROUTE,
        corsOptions: { origin: env.CORS_ORIGIN || "*" },
        allowedHostnames: allowedHostnames(env),
        allowedOriginHostnames: allowedOriginHostnames(env),
      });
      // 类型上：本地测试(Node/undici)与 workerd(workers-types) 的 Request 结构略有差异，
      // 运行时完全兼容，这里用 any 桥接两个全局类型体系。
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return handler(request as any, env as any, ctx as any);
    }

    return json({ error: "Not Found" }, 404);
  },
};

export default worker;

