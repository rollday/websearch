import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// ────────────────────────── 环境配置 ──────────────────────────
export interface ServerEnv {
  EXA_API_KEY?: string;
  JINA_API_KEY?: string;
  JINA_BASE_URL?: string;
  /** 上游请求超时（毫秒），默认 60000 */
  FETCH_TIMEOUT_MS?: string | number;
}

export function getJinaBaseUrl(env: ServerEnv): string {
  return (env.JINA_BASE_URL?.trim() || "https://r.jina.ai").replace(/\/+$/, "");
}

function fetchTimeout(env: ServerEnv): number {
  const raw = env.FETCH_TIMEOUT_MS;
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 60_000;
}

/** Jina 返回正文的本地最大字符数（防超大页面耗尽 Free 计划 CPU/内存）。 */
const MAX_RESPONSE_CHARS = 200_000;

// read_webpage 的可选参数 → Jina Reader X-Header 映射表
const JINA_HEADER_MAP: Record<string, string> = {
  format: "X-Respond-With",
  targetSelector: "X-Target-Selector",
  removeSelector: "X-Remove-Selector",
  waitForSelector: "X-Wait-For-Selector",
  withLinksSummary: "X-With-Links-Summary",
  noCache: "X-No-Cache",
  engine: "X-Engine",
  tokenBudget: "X-Token-Budget",
};

// Exa 结果字段的类型（只声明我们用到的部分）
interface ExaResultItem {
  title?: string;
  url?: string;
  text?: string;
  highlights?: string[] | string;
  summary?: string | Record<string, unknown>;
  author?: string;
  publishedDate?: string;
}

interface ExaResponse {
  resolvedQuery?: string;
  answer?: string | Record<string, unknown>;
  results?: ExaResultItem[];
}

// ────────────────────────── 纯函数（便于测试） ──────────────────────────

/** 判断 host 是否为私网/回环/链路本地等不应让 Jina 代取的目标。 */
function isBlockedHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  // 十进制/十六进制整数形式的 IPv4（如 2130706433、0x7f000001）
  if (/^(0x[0-9a-f]+|\d+)$/i.test(h)) return true;

  // IPv4 字面量
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const nums = v4.slice(1).map(Number);
    if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) {
      return true; // 非法八位组
    }
    const a = nums[0]!;
    const b = nums[1]!;
    const c = nums[2]!;
    const d = nums[3]!;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10/8
    if (a === 127) return true; // 127/8 回环
    if (a === 169 && b === 254) return true; // 169.254/16 link-local
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
    if (a === 192 && b === 168) return true; // 192.168/16
    if (a >= 224) return true; // 组播/保留
    return false;
  }

  // IPv6 字面量（hostname 可能带方括号，先去掉）
  if (h.includes(":")) {
    const ip6 = h.replace(/^\[|\]$/g, "");
    const v6map = /::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip6);
    if (v6map) return isBlockedHost(v6map.slice(1).join("."));
    return (
      ip6 === "::" ||
      ip6 === "::1" ||
      ip6.startsWith("fe80:") ||
      ip6.startsWith("fc") ||
      ip6.startsWith("fd")
    );
  }
  return false;
}

/**
 * 校验 read_webpage 的 url：
 * - 必须能解析为 URL
 * - 仅允许 http:/https:
 * - 拒绝携带 userinfo（user:pass@）
 * - 拒绝私网/回环/链路本地/本机等目标（防经 Jina 的内网 SSRF）
 * - 长度上限 2048
 * 通过后返回规范化 URL，失败返回 null。
 */
export function parseTargetUrl(input: string): URL | null {
  if (!input || input.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (isBlockedHost(url.hostname)) return null;
  return url;
}

/**
 * 把 AI 选择的可选参数映射成 Jina 的请求头。
 * 仅在传了值时附加；布尔 false / null / 未传一律跳过（Jina 默认即关闭）。
 * 未提供 jinaApiKey 时不带 Authorization，走 Jina 匿名模式（不消耗额度，但有速率限制）。
 */
export function buildJinaHeaders(
  args: Record<string, unknown> | undefined,
  jinaApiKey: string,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (jinaApiKey) {
    headers.Authorization = `Bearer ${jinaApiKey}`;
  }
  for (const [param, headerName] of Object.entries(JINA_HEADER_MAP)) {
    const value = args?.[param];
    if (value !== undefined && value !== null && value !== false) {
      headers[headerName] = String(value);
    }
  }
  return headers;
}

/**
 * 构造发给 Exa 的请求体：AI 传来的参数直接透传，
 * 仅在未指定 contents 时兜底取前 2000 字符正文，保证有实际内容可读。
 */
export function buildExaPayload(
  args: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const payload: Record<string, unknown> = { ...args };
  if (!payload.contents) {
    payload.contents = { text: { maxCharacters: 2000 } };
  }
  return payload;
}

/**
 * 把 Exa 的 JSON 响应格式化成给 LLM 阅读的文本。
 * 处理深度回答(answer)、解析查询(resolvedQuery)、结果列表及各类片段。
 */
export function formatExaResponse(data: ExaResponse): string {
  let resultText = "";

  if (data.resolvedQuery) {
    resultText += `[💡 Exa 解析查询]: ${data.resolvedQuery}\n\n`;
  }
  if (data.answer) {
    resultText += `[🤖 Exa 深度回答]: ${
      typeof data.answer === "string"
        ? data.answer
        : JSON.stringify(data.answer, null, 2)
    }\n\n`;
  }

  if (Array.isArray(data.results) && data.results.length > 0) {
    const formattedResults = data.results
      .map((item: ExaResultItem, index: number) => {
        let snippet = "";
        if (item.text) snippet += `\n[正文/片段]: ${item.text}`;
        if (item.highlights) {
          snippet += `\n[高亮]: ${
            Array.isArray(item.highlights)
              ? item.highlights.join("\n")
              : JSON.stringify(item.highlights)
          }`;
        }
        if (item.summary) {
          snippet += `\n[总结]: ${
            typeof item.summary === "string"
              ? item.summary
              : JSON.stringify(item.summary)
          }`;
        }
        if (item.author) snippet += `\n[作者]: ${item.author}`;
        if (item.publishedDate) {
          snippet += `\n[发布日期]: ${item.publishedDate}`;
        }

        return `[${index + 1}] 标题: ${item.title || "无标题"}\nURL: ${
          item.url || ""
        }${snippet}`;
      })
      .join("\n\n");

    resultText += `搜索结果：\n${formattedResults}`;
  } else if (!data.answer) {
    resultText +=
      "没有找到相关网页结果。完整响应如下：\n" + JSON.stringify(data, null, 2);
  }

  return resultText;
}

// ────────────────────────── MCP Server 工厂（SDK v2） ──────────────────────────

export function createServer(env: ServerEnv = {}): McpServer {
  const jinaApiKey = env.JINA_API_KEY ?? "";
  const exaApiKey = env.EXA_API_KEY ?? "";
  const timeoutMs = fetchTimeout(env);

  const server = new McpServer({
    name: "websearch",
    version: "1.0.0",
  });

  // ── 工具 1: read_webpage (Jina Reader) ──
  server.registerTool(
    "read_webpage",
    {
      description:
        "读取【单个已知 URL】的正文，返回干净的 Markdown（支持网页和 PDF）。" +
        "当你已掌握明确网址、想获取其完整内容时用本工具；" +
        "如果你还不知道去哪里找、需要先在全网搜索，请改用 web_search。" +
        "可选参数让你自主控制抓取方式：只取正文、去除噪音、等待动态加载、更换输出格式等。",
      inputSchema: z.object({
        url: z.string().min(1).max(2048).describe(
          "要读取的完整 URL，必须包含协议头（http:// 或 https://），且不能是内网/本机地址。" +
            "例如 'https://en.wikipedia.org/wiki/Artificial_intelligence'。",
        ),
        format: z
          .enum(["markdown", "text", "html", "screenshot", "readerlm-v2"])
          .optional()
          .describe(
            "输出格式，默认 'markdown'（最适合阅读）。" +
              "'text'(纯文本，更省 token) | 'html'(原始 HTML) | " +
              "'readerlm-v2'(复杂页面高质量转换，慢且耗约 3x token)。" +
              "注意：'screenshot' 返回图片，无法以文本形式返回，请勿使用。",
          ),
        targetSelector: z.string().max(1000).optional().describe(
          "CSS 选择器，只提取页面指定部分，可大幅减少噪音与 token。" +
            "例如 'article' 或 '.main-content, #post-body'。",
        ),
        removeSelector: z.string().max(1000).optional().describe(
          "CSS 选择器，抓取前先移除这些元素（导航/广告/侧栏等）。" +
            "例如 'nav, footer, .sidebar, #ads'。",
        ),
        waitForSelector: z.string().max(1000).optional().describe(
          "等待这些元素出现后再抓取，用于 JS 动态加载的页面。例如 '.article-body'。",
        ),
        withLinksSummary: z.boolean().optional().describe(
          "为 true 时在结尾附上页面所有链接汇总，便于你判断下一步该读哪个 URL。默认 false。",
        ),
        noCache: z.boolean().optional().describe(
          "为 true 时绕过缓存、强制抓取最新内容（更慢）。需要实时数据时才开，默认 false。",
        ),
        engine: z.enum(["browser", "curl"]).optional().describe(
          "渲染引擎：'browser'(完整浏览器，应对 JS 重或反爬页面，最准) | " +
            "'curl'(纯 HTTP，最快)。默认自动选择，通常无需指定。",
        ),
        tokenBudget: z.number().int().min(1).max(100_000).optional().describe(
          "本次请求的 token 上限，超出则请求失败。用于给超长页面兜底、控制成本。",
        ),
      }),
    },
    async (args) => {
      // 图片格式无法以文本返回，直接提示
      if (args.format === "screenshot") {
        return {
          content: [
            {
              type: "text",
              text: "screenshot 格式返回图片，无法以文本形式返回，请改用 markdown / text / html / readerlm-v2。",
            },
          ],
          isError: true,
        };
      }

      // URL 校验（防开放代理 / 内网 SSRF / userinfo 注入）
      const targetUrl = parseTargetUrl(args.url);
      if (!targetUrl) {
        return {
          content: [
            {
              type: "text",
              text: "无效的 url：仅支持 http:// 或 https:// 的公网地址，且不能包含用户名/密码或指向内网/本机。",
            },
          ],
          isError: true,
        };
      }

      const headers = buildJinaHeaders(
        args as Record<string, unknown>,
        jinaApiKey,
      );

      try {
        const response = await fetch(`${getJinaBaseUrl(env)}/${targetUrl.href}`, {
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) {
          const errText = (await response.text()).slice(0, 500);
          throw new Error(
            `Jina Reader 请求失败: ${response.status} - ${errText}`,
          );
        }
        const markdownContent = (await response.text()).slice(
          0,
          MAX_RESPONSE_CHARS,
        );
        return { content: [{ type: "text", text: markdownContent }] };
      } catch (error: unknown) {
        return {
          content: [
            {
              type: "text",
              text: `网页读取失败: ${
                error instanceof Error ? error.message : String(error)
              }`,
            },
          ],
          isError: true,
        };
      }
    },
  );

  // ── 工具 2: web_search (Exa) ──
  server.registerTool(
    "web_search",
    {
      description:
        "全网搜索引擎（基于 Exa）。当你【不知道信息在哪个网址、需要先检索】时用本工具；" +
        "若已有明确 URL、只想读取其正文，请改用 read_webpage。" +
        "你可自主组合参数：复杂问题用 type='deep-reasoning' 深挖；" +
        "找特定国家的本地资讯传 userLocation；" +
        "用 contents 决定获取高亮片段(highlights，最省 token)、AI 总结(summary)还是全文(text)。",
      inputSchema: z.object({
        query: z.string().min(1).max(500).describe(
          "搜索查询词，支持自然语言。例如：'养小龙虾潮流'或'2024年 AI Agent 进展'",
        ),
        type: z.string().max(50).optional().describe(
          "搜索类型，按【延迟 ↔ 深度】权衡选择：" +
            "'auto'(默认, ~1s, 自动路由最优策略) | 'instant'(~250ms, 实时场景) | " +
            "'fast'(~450ms, 速度优先) | 'neural'(语义/embedding 搜索) | " +
            "'deep-lite'(~4s, 轻度深挖) | 'deep'(综合搜索+查询扩展) | " +
            "'deep-reasoning'(12-40s, 复杂问题深度推理, 最强但最慢)。",
        ),
        systemPrompt: z.string().max(2000).optional().describe(
          "仅对 deep 系列(deep / deep-reasoning)生效：指导搜索规划与结果综合的方向。" +
            "例如：'优先采用官方信源，避免重复结果'。",
        ),
        userLocation: z.string().max(10).optional().describe(
          "需要特定地域的结果时传入。两字母国家代码，例如 'CN', 'US'",
        ),
        numResults: z.number().int().min(1).max(50).optional().describe("返回的结果数量，默认 10"),
        category: z.string().max(50).optional().describe(
          "只搜特定类型的数据。可选值：'company', 'people', 'research paper', 'news', 'pdf', 'github', 'tweet', 'personal site', 'financial report'",
        ),
        includeDomains: z.array(z.string().max(253)).max(20).optional().describe(
          "仅在这些域名中搜索，例如 ['github.com', 'arxiv.org']",
        ),
        excludeDomains: z.array(z.string().max(253)).max(20).optional().describe(
          "从搜索结果中排除这些域名",
        ),
        startPublishedDate: z.string().max(20).optional().describe(
          "限制发布日期在此之后（ISO 8601格式，例如 '2024-01-01'）",
        ),
        endPublishedDate: z.string().max(20).optional().describe(
          "限制发布日期在此之前（ISO 8601格式）",
        ),
        contents: z.json().optional().describe(
          "控制如何获取网页内容，直接影响 token 消耗，按需选择：\n" +
            '1.（推荐）高亮片段，比全文省约 10x token: {"highlights": {"maxCharacters": 4000}}\n' +
            '2. AI 总结: {"summary": {"query": "提取核心观点"}}\n' +
            '3. 全文，最费 token、仅在确需通读时用: {"text": {"maxCharacters": 2000}}',
        ),
        outputSchema: z.json().optional().describe(
          "需要结构化结果时传入 JSON Schema，Exa 会按此结构在 output 字段返回综合答案（配合 deep 系列效果最佳）。" +
            '例如查 CEO: {"type":"object","properties":{"name":{"type":"string"},"title":{"type":"string"}},"required":["name"]}',
        ),
      }),
    },
    async (args) => {
      if (!exaApiKey) {
        return {
          content: [
            { type: "text", text: "服务端未配置 EXA_API_KEY，无法使用搜索功能。" },
          ],
          isError: true,
        };
      }

      const payload = buildExaPayload(args as Record<string, unknown>);

      try {
        const response = await fetch("https://api.exa.ai/search", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": exaApiKey,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (!response.ok) {
          const errText = (await response.text()).slice(0, 500);
          throw new Error(`Exa API 请求失败: ${response.status} - ${errText}`);
        }

        const data = (await response.json()) as ExaResponse;
        const resultText = formatExaResponse(data);

        return {
          // 把 AI 请求的原始 Payload 一并返回，方便在聊天记录里看清 AI 如何用参数
          content: [
            {
              type: "text",
              text: `已使用参数：${JSON.stringify(payload)}\n\n---\n\n${resultText}`,
            },
          ],
        };
      } catch (error: unknown) {
        return {
          content: [
            {
              type: "text",
              text: `搜索失败: ${
                error instanceof Error ? error.message : String(error)
              }`,
            },
          ],
          isError: true,
        };
      }
    },
  );

  return server;
}


