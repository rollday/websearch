import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// ────────────────────────── Env ──────────────────────────
export interface ServerEnv {
  EXA_API_KEY?: string;
  JINA_API_KEY?: string;
  JINA_BASE_URL?: string;
  /** Upstream request timeout in ms. Default 60000. */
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

/** Local cap on Jina markdown length (protects Free-plan CPU/memory on huge pages). */
const MAX_RESPONSE_CHARS = 200_000;

// read_webpage optional params -> Jina Reader X-Header map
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

// Exa result fields we use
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
  results?: ExaResultItem[];
  /** Structured answer produced when outputSchema is provided. */
  output?: {
    content?: string | Record<string, unknown>;
    grounding?: unknown;
  };
}

// ────────────────────────── Pure helpers ──────────────────────────

/** True for private/loopback/link-local/localhost/numeric-IP hosts that Jina should not fetch. */
function isBlockedHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  // Decimal/hex integer IPv4 forms (e.g. 2130706433, 0x7f000001)
  if (/^(0x[0-9a-f]+|\d+)$/i.test(h)) return true;

  // IPv4 literal
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const nums = v4.slice(1).map(Number);
    if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) {
      return true;
    }
    const a = nums[0]!;
    const b = nums[1]!;
    const c = nums[2]!;
    const d = nums[3]!;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10/8
    if (a === 127) return true; // 127/8 loopback
    if (a === 169 && b === 254) return true; // 169.254/16 link-local
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
    if (a === 192 && b === 168) return true; // 192.168/16
    if (a >= 224) return true; // multicast/reserved
    return false;
  }

  // IPv6 literal (hostname may include brackets)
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
 * Validate a read_webpage url:
 * - must parse as a URL
 * - http:/https: only
 * - no userinfo (user:pass@)
 * - reject private/loopback/link-local/localhost targets (SSRF guard via Jina)
 * - length <= 2048
 * Returns the normalized URL, or null when invalid.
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
 * Map AI-chosen optional params to Jina request headers.
 * Only set when provided; boolean false / null / omitted are skipped (Jina default off).
 * Without a jinaApiKey no Authorization header is sent (anonymous mode).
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
 * Build the Exa request body: pass through AI-chosen params verbatim.
 * When contents is omitted, fall back to the first 2000 chars of text so results are readable.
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
 * Format an Exa response into text for the LLM:
 * result list (title/url/text/highlights/summary/author/published) plus,
 * when outputSchema was used, the structured output with grounding.
 */
export function formatExaResponse(data: ExaResponse): string {
  let resultText = "";

  if (Array.isArray(data.results) && data.results.length > 0) {
    const formattedResults = data.results
      .map((item: ExaResultItem, index: number) => {
        let snippet = "";
        if (item.text) snippet += `\n[Text]: ${item.text}`;
        if (item.highlights) {
          snippet += `\n[Highlights]: ${
            Array.isArray(item.highlights)
              ? item.highlights.join("\n")
              : JSON.stringify(item.highlights)
          }`;
        }
        if (item.summary) {
          snippet += `\n[Summary]: ${
            typeof item.summary === "string"
              ? item.summary
              : JSON.stringify(item.summary)
          }`;
        }
        if (item.author) snippet += `\n[Author]: ${item.author}`;
        if (item.publishedDate) {
          snippet += `\n[Published]: ${item.publishedDate}`;
        }

        return `[${index + 1}] Title: ${item.title || "Untitled"}\nURL: ${
          item.url || ""
        }${snippet}`;
      })
      .join("\n\n");

    resultText += `Search results:\n${formattedResults}`;
  } else {
    resultText += "No relevant web results found.\n";
  }

  if (data.output) {
    const content = data.output.content;
    resultText += `\n[Structured output]: ${
      typeof content === "string" ? content : JSON.stringify(content ?? data.output)
    }\n`;
    if (data.output.grounding !== undefined) {
      resultText += `[Grounding]: ${JSON.stringify(data.output.grounding)}\n`;
    }
  }

  return resultText.trimEnd();
}

// ────────────────────────── MCP Server factory (SDK v2) ──────────────────────────

export function createServer(env: ServerEnv = {}): McpServer {
  const jinaApiKey = env.JINA_API_KEY ?? "";
  const exaApiKey = env.EXA_API_KEY ?? "";
  const timeoutMs = fetchTimeout(env);

  const server = new McpServer({
    name: "websearch",
    version: "1.0.0",
  });

  // ── Tool 1: read_webpage (Jina Reader) ──
  server.registerTool(
    "read_webpage",
    {
      description:
        "Fetch the content of a single known URL and return clean Markdown (supports web pages and PDFs); " +
        "response text is capped at 200,000 characters. " +
        "Use this when you already have an exact URL and want its content; if you don't know where to look, use web_search first. " +
        "Optional parameters let you narrow or reformat the page (details below). " +
        "For very long pages, narrow the content with targetSelector or removeSelector; tokenBudget rejects pages that exceed it with an error - it does not truncate.",
      inputSchema: z.object({
        url: z.string().min(1).max(2048).describe(
          "Full URL to read. Must include the scheme (http:// or https://), must be a public address (internal/loopback hosts are rejected), " +
            "must not contain user:pass credentials, and must be at most 2048 characters. " +
            "Example: 'https://en.wikipedia.org/wiki/Artificial_intelligence'.",
        ),
        format: z
          .enum(["markdown", "text", "html", "readerlm-v2", "frontmatter"])
          .optional()
          .describe(
            "Output format. Default 'markdown' (best for reading). " +
              "'text' (inner text, fewer tokens) | 'html' (raw HTML) | " +
              "'readerlm-v2' (LLM-based conversion of complex pages, higher quality but ~3x slower and more expensive) | " +
              "'frontmatter' (YAML title/description/url/publishedTime).",
          ),
        targetSelector: z.string().max(1000).optional().describe(
          "CSS selector; only the matching elements are returned, reducing noise and tokens. " +
            "Example: 'article' or '.main-content, #post-body'.",
        ),
        removeSelector: z.string().max(1000).optional().describe(
          "CSS selector; matching elements (nav, footer, ads, etc.) are removed before extraction. " +
            "Example: 'nav, footer, .sidebar, #ads'.",
        ),
        waitForSelector: z.string().max(1000).optional().describe(
          "Wait for this CSS selector to appear before returning (useful for JS-rendered pages). " +
            "Example: '.article-body'.",
        ),
        withLinksSummary: z.boolean().optional().describe(
          "If true, append a deduplicated list of page links at the end so you can decide what to read next. Default false.",
        ),
        noCache: z.boolean().optional().describe(
          "If true, bypass Jina's cache and fetch the latest content (slower). Default false.",
        ),
        engine: z
          .enum(["auto", "browser", "curl", "cf-browser-rendering"])
          .optional()
          .describe(
            "Rendering engine: 'auto' (default, chooses automatically) | " +
              "'browser' (headless Chrome, executes JS, most accurate) | " +
              "'curl' (fast, no JS) | 'cf-browser-rendering' (experimental Cloudflare rendering).",
          ),
        tokenBudget: z.number().int().min(1).max(100_000).optional().describe(
          "Max token budget for the page. If exceeded, the request is rejected with an error (it does NOT truncate the result). " +
            "Use to guard very long pages. Default: no limit.",
        ),
      }),
    },
    async (args) => {
      // URL validation (open-proxy / internal SSRF / userinfo guard)
      const targetUrl = parseTargetUrl(args.url);
      if (!targetUrl) {
        return {
          content: [
            {
              type: "text",
              text: "Invalid url: only public http:// or https:// URLs up to 2048 characters are allowed (no user:pass credentials, no internal/loopback hosts).",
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
            `Jina Reader request failed: ${response.status} - ${errText}`,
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
              text: `Webpage read failed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            },
          ],
          isError: true,
        };
      }
    },
  );

  // ── Tool 2: web_search (Exa) ──
  server.registerTool(
    "web_search",
    {
      description:
        "Search the web with Exa. Use this when you don't know the exact URL yet; if you already have a URL and want its content, use read_webpage instead. " +
        "Combine parameters as needed: type='deep-reasoning' for complex multi-step research, userLocation for country-specific results, " +
        "contents to choose highlights (cheapest), summary, or full text. " +
        "The response also echoes the params used (as JSON) so you can verify the call.",
      inputSchema: z.object({
        query: z.string().min(1).max(500).describe(
          "Natural-language search query (max 500 characters). Examples: '2024 AI agent trends' or 'how to deploy a remote MCP server'.",
        ),
        type: z
          .enum(["instant", "fast", "auto", "deep-lite", "deep", "deep-reasoning"])
          .optional()
          .describe(
            "Search type, trading latency vs depth: " +
              "'instant' (~250ms, real-time) | 'fast' (~450ms) | 'auto' (default, ~1s) | " +
              "'deep-lite' (~4s, light synthesis) | 'deep' (~4-15s, multi-step research + synthesis) | " +
              "'deep-reasoning' (~12-40s, strongest reasoning). Deep variants incur higher API cost.",
          ),
        systemPrompt: z.string().max(2000).optional().describe(
          "Extra instructions guiding synthesis and search planning. Most effective with the deep variants, summary, or outputSchema. " +
            "Example: 'Prefer official sources and avoid duplicate results.'",
        ),
        userLocation: z.string().max(10).optional().describe(
          "Two-letter ISO country code (uppercase) for country-specific results. Examples: 'US', 'CN'.",
        ),
        numResults: z.number().int().min(1).max(100).optional().describe(
          "Number of results, 1-100. Default 10. Results beyond 10 incur extra API cost.",
        ),
        category: z
          .enum(["company", "publication", "news", "personal site", "financial report", "people"])
          .optional()
          .describe(
            "Restrict results to a category. Note: 'company' and 'people' do not support date filters or excludeDomains.",
          ),
        includeDomains: z.array(z.string().max(253)).max(20).optional().describe(
          "Only search within these domains. Supports 'example.com', 'example.com/path', and '*.example.com'. Max 20 entries.",
        ),
        excludeDomains: z.array(z.string().max(253)).max(20).optional().describe(
          "Exclude these domains from results. Not supported with category 'company' or 'people'.",
        ),
        startPublishedDate: z.string().max(20).optional().describe(
          "Only include results published on or after this date (ISO 8601). " +
            "Examples: '2025-01-01', '2025-01-01T00:00:00.000Z'. Ignored when category is 'company' or 'people'.",
        ),
        endPublishedDate: z.string().max(20).optional().describe(
          "Only include results published on or before this date (ISO 8601). Ignored when category is 'company' or 'people'.",
        ),
        contents: z.json().optional().describe(
          "Control how much page content to fetch (directly affects token cost; maxCharacters is a character limit, not tokens):\n" +
            '1. highlights (recommended, ~10x cheaper): {"highlights": {"maxCharacters": 4000}}\n' +
            '2. summary (per-result AI summary, extra cost): {"summary": {"query": "key points"}}\n' +
            '3. text (full text, most expensive): {"text": {"maxCharacters": 2000}}\n' +
            "If omitted, the server defaults to {\"text\": {\"maxCharacters\": 2000}}.",
        ),
        outputSchema: z.json().optional().describe(
          "Pass a JSON Schema to get a structured answer; works with all search types and adds ~2s latency. " +
            "The answer is embedded in the response text as JSON (an 'output' field with content and per-field grounding citations), " +
            "not returned as a separate structured result. " +
            "Example: {\"type\":\"object\",\"properties\":{\"name\":{\"type\":\"string\"},\"title\":{\"type\":\"string\"}},\"required\":[\"name\"]}.",
        ),
      }),
    },
    async (args) => {
      if (!exaApiKey) {
        return {
          content: [
            {
              type: "text",
              text: "EXA_API_KEY is not configured on the server; web_search is unavailable.",
            },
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
          throw new Error(`Exa API request failed: ${response.status} - ${errText}`);
        }

        const data = (await response.json()) as ExaResponse;
        const resultText = formatExaResponse(data);

        return {
          // Echo the params used so the caller can verify what was actually sent
          content: [
            {
              type: "text",
              text: `Params used: ${JSON.stringify(payload)}\n\n---\n\n${resultText}`,
            },
          ],
        };
      } catch (error: unknown) {
        return {
          content: [
            {
              type: "text",
              text: `Search failed: ${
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
