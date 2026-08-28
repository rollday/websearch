import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// ────────────────────────── Env ──────────────────────────
/** Minimal shape of the Workers AI binding used for summarization. */
export interface AiLike {
  run(model: string, inputs: unknown): Promise<{ response?: string }>;
}

export interface ServerEnv {
  EXA_API_KEY?: string;
  JINA_API_KEY?: string;
  JINA_BASE_URL?: string;
  /** Upstream request timeout in ms. Default 60000. */
  FETCH_TIMEOUT_MS?: string | number;
  /** Bring-your-own-key LLM config (OpenAI-compatible). Optional. */
  LLM_API_KEY?: string;
  LLM_BASE_URL?: string;
  LLM_MODEL?: string;
  /** Workers AI binding. Optional; preferred (free) summarizer, falls back to BYOK LLM when configured. */
  AI?: AiLike;
}

export function getJinaBaseUrl(env: ServerEnv): string {
  return (env.JINA_BASE_URL?.trim() || "https://r.jina.ai").replace(/\/+$/, "");
}

function fetchTimeout(env: ServerEnv): number {
  const raw = env.FETCH_TIMEOUT_MS;
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 60_000;
}

/** Local cap on Jina markdown length (1M chars ~ well within Worker response limits). */
const MAX_RESPONSE_CHARS = 1_000_000;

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

/**
 * Expand an IPv6 address into 8 groups (handles "::"). Returns null when invalid.
 */
function ipv6ToGroups(ip: string): string[] | null {
  const parts = ip.split("::");
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(":") : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  const groups = [...left, ...new Array<string>(missing).fill("0"), ...right];
  return groups.length === 8 ? groups : null;
}

/**
 * Detect IPv4-mapped (::ffff:a.b.c.d) / IPv4-compatible (::a.b.c.d) IPv6 forms whose
 * embedded IPv4 is blocked (loopback/link-local/private/etc). URL parsing normalizes
 * these to hex (e.g. ::ffff:7f00:1), so a dotted-decimal check alone is not enough.
 */
function ipv6HasBlockedEmbeddedIpv4(ip: string): boolean {
  const groups = ipv6ToGroups(ip);
  if (!groups) return false;
  const prefixOk =
    groups[0] === "0" &&
    groups[1] === "0" &&
    groups[2] === "0" &&
    groups[3] === "0" &&
    groups[4] === "0" &&
    (groups[5] === "0" || groups[5] === "ffff");
  if (!prefixOk) return false;
  const hi = Number.parseInt(groups[6]!, 16);
  const lo = Number.parseInt(groups[7]!, 16);
  if (!Number.isFinite(hi) || !Number.isFinite(lo)) return false;
  const ipv4 = `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  return isBlockedHost(ipv4);
}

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
    if (ipv6HasBlockedEmbeddedIpv4(ip6)) return true;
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
  if (payload.contents === undefined) {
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

// ────────────────────────── Summarization helpers ──────────────────────────

/** Default Workers AI model used for the overall summary (free-plan friendly). */
const SUMMARIZE_MODEL_DEFAULT = "@cf/google/gemma-4-26b-a4b-it";

const SUMMARIZE_SYSTEM =
  "You are a senior research analyst. Write a DETAILED, fact-dense brief of the web search results below. " +
  "Requirements: " +
  "1) Cover what happened, who is involved (organizations/people), when (use the exact dates or periods in the results), how (key mechanism/evidence), and any impact or follow-up actions. " +
  "2) Keep concrete facts from the results: dates, numbers, names, products, amounts. Do NOT omit specific details. " +
  "3) Do not invent facts that are not in the results; skip missing details. " +
  "4) Format as a short brief: 1 lead sentence plus 4-8 bullet points, or 6-10 sentences. Prefer substance over brevity. " +
  "5) End with a \"Sources:\" line listing the main source domains from the results.";

function snippetOf(item: ExaResultItem, max = 1500): string {
  const s = item.highlights
    ? (Array.isArray(item.highlights) ? item.highlights.join(" | ") : String(item.highlights))
    : item.summary
      ? (typeof item.summary === "string" ? item.summary : JSON.stringify(item.summary))
      : (item.text ?? "");
  const t = s.trim().replace(/\s+/g, " ");
  return t.length > max ? t.slice(0, max) + "…" : t;
}

/** Build the user prompt for summarization from the Exa result list. */
export function buildSummaryPrompt(results: ExaResultItem[], maxResults = 8): string {
  const lines = results.slice(0, maxResults).map((r, i) => {
    const title = (r.title || "").trim() || "Untitled";
    const snip = snippetOf(r);
    return (i + 1) + ". " + title + " - " + (r.url ?? "") + "\n   " + (snip || "(no content)");
  });
  return lines.length ? lines.join("\n\n") : "(no results)";
}

/**
 * Generate an overall summary of the search results.
 * Priority: Workers AI binding (free-plan gemma) first, then a bring-your-own-key
 * OpenAI-compatible endpoint as fallback.
 * Returns the summary text, or null when no summarizer is configured or the call fails.
 */
/** Simpler prompt used when gemma stops early (retry). */
const SUMMARIZE_RETRY_SYSTEM =
  "Write a complete, detailed brief (5-10 sentences) of the content below. " +
  "Include key facts: dates, numbers, names, organizations. End with a Sources line. " +
  "Do not stop early - finish the whole brief.";

/** True when an LLM summary looks complete enough to use (not truncated). */
export function isUsableSummary(text: string, finish?: string, minLength = 60): boolean {
  const t = text.trim();
  if (!t) return false;
  if (finish === "length") return false;
  if (t.length < minLength) return false;
  // must end with sentence-final punctuation or a list marker, not cut off mid-sentence
  return /[.!?…"\]}»]$/.test(t) || /[•*\-–]\s*$/.test(t) || t.endsWith(":");
}

/**
 * Run an LLM chat completion. Priority: Workers AI binding (free-plan gemma) first,
 * then fall back to the bring-your-own-key OpenAI-compatible endpoint.
 * Returns trimmed text, or null on failure / no config.
 */
async function runLLM(
  env: ServerEnv,
  messages: { role: string; content: string }[],
): Promise<string | null> {
  if (env.AI) {
    const aiBinding = env.AI;
    try {
      const model = SUMMARIZE_MODEL_DEFAULT;
      const runOnce = async (msgs: { role: string; content: string }[]) => {
        const out = (await aiBinding.run(model, {
          messages: msgs,
          max_completion_tokens: 1200,
        })) as {
          response?: string;
          result?: string;
          choices?: { message?: { content?: string }; finish_reason?: string }[];
        };
        const raw =
          out?.response ??
          out?.result ??
          out?.choices?.[0]?.message?.content;
        return {
          text: typeof raw === "string" ? raw.trim() : "",
          finish: out?.choices?.[0]?.finish_reason,
        };
      };

      let { text, finish } = await runOnce(messages);
      // gemma sometimes stops right after a heading or mid-sentence; retry once
      // with a shorter, more explicit prompt before falling back to BYOK.
      if (!isUsableSummary(text, finish)) {
        const retryMessages = messages.map((m) =>
          m.role === "system"
            ? { role: "system", content: SUMMARIZE_RETRY_SYSTEM }
            : m,
        );
        const retried = await runOnce(retryMessages);
        text = retried.text;
        finish = retried.finish;
      }
      if (isUsableSummary(text, finish)) return text;
      throw new Error("Workers AI summary truncated or too short");
    } catch (e) {
      console.error("[websearch] Workers AI summarize failed, falling back to BYOK:", e);
    }
  }

  if (env.LLM_API_KEY && env.LLM_BASE_URL) {
    try {
      const model = env.LLM_MODEL || "gpt-4o-mini";
      const base = env.LLM_BASE_URL.replace(/\/+$/, "");
      const resp = await fetch(
        base + "/v1/chat/completions",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + env.LLM_API_KEY,
          },
          body: JSON.stringify({ model, messages, max_tokens: 1200 }),
          signal: AbortSignal.timeout(fetchTimeout(env)),
          // avoid hanging on redirect loops; any 3xx is treated as a failure below
          redirect: "manual",
        },
      );
      if (!resp.ok) throw new Error("LLM request failed: " + resp.status);
      const data = (await resp.json()) as {
        choices?: { message?: { content?: unknown }; finish_reason?: string }[];
      };
      const text = data?.choices?.[0]?.message?.content;
      if (typeof text === "string" && text.trim()) {
        const finish = data?.choices?.[0]?.finish_reason;
        if (!isUsableSummary(text, finish, 0)) throw new Error("BYOK output truncated or degenerate");
        return text.trim();
      }
    } catch (e) {
      console.error("[websearch] BYOK summarize failed:", e);
    }
  }

  return null;
}

export async function summarizeResults(
  env: ServerEnv,
  results: ExaResultItem[],
): Promise<string | null> {
  const prompt = buildSummaryPrompt(results);
  return runLLM(env, [
    { role: "system", content: SUMMARIZE_SYSTEM },
    { role: "user", content: prompt },
  ]);
}

/** System prompt for summarizing a single webpage. */
const PAGE_SUMMARIZE_SYSTEM =
  "You are a reading assistant. Write a DETAILED brief (4-8 sentences) of the following webpage content: " +
  "cover the main topic, key points, and any specific facts in the text (dates, numbers, names). " +
  "Do not invent facts that are not in the text.";
/** Input cap for page summarization: feed the whole page (up to MAX_RESPONSE_CHARS) so the summary covers the full text. */
const PAGE_SUMMARIZE_MAX_CHARS = 1_000_000;

/** Summarize the text of a single webpage. Returns null when no LLM is configured or on failure. */
export async function summarizeText(
  env: ServerEnv,
  text: string,
): Promise<string | null> {
  const t = text.trim();
  if (!t) return null;
  const input =
    t.length > PAGE_SUMMARIZE_MAX_CHARS ? t.slice(0, PAGE_SUMMARIZE_MAX_CHARS) + "…" : t;
  return runLLM(env, [
    { role: "system", content: PAGE_SUMMARIZE_SYSTEM },
    { role: "user", content: "Webpage content:\n\n" + input },
  ]);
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
        "Fetch a single known URL's content as clean Markdown (supports web pages and PDFs); " +
        "response text is capped at 1,000,000 characters. " +
        "Use this when you already have an exact URL and want its content; otherwise use web_search first. " +
        "Optional parameters let you narrow or reformat the page (details below). " +
        "For very long pages, use targetSelector or removeSelector; tokenBudget rejects oversized pages with an error - it does not truncate.",
      inputSchema: z.object({
        url: z.string().min(1).max(2048).describe(
          "Full URL to read. Must use the http:// or https:// scheme, must not contain user:pass credentials, " +
            "must not target an internal, loopback, or link-local host, and must be at most 2048 characters. " +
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
        tokenBudget: z.number().int().min(1).max(1_000_000).optional().describe(
          "Max token budget for the page. If exceeded, the request is rejected with an error (it does NOT truncate the result). " +
            "Use to guard very long pages. Default: no limit.",
        ),
        summarize: z.boolean().optional().describe(
          "Append a short AI summary of the page at the end, generated by an LLM " +
            "(Workers AI by default, fallback to a configured bring-your-own LLM key). Default true; set false to skip. Adds latency and cost.",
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
              text: "Invalid url: only http:// or https:// URLs up to 2048 characters are allowed (no user:pass credentials, no internal/loopback hosts).",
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

        let pageText = markdownContent;
        if (args.summarize !== false) {
          const summary = await summarizeText(env, pageText);
          pageText += summary
            ? "\n\n[Page summary]: " + summary
            : "\n\n[Page summary]: (unavailable - no LLM summarizer configured or it failed)";
        }

        return { content: [{ type: "text", text: pageText }] };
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
          "Two-letter ISO country code for country-specific results (uppercase preferred). Examples: 'US', 'CN'.",
        ),
        numResults: z.number().int().min(1).max(100).optional().describe(
          "Number of results, 1-100. Default 10. Results beyond 10 incur extra API cost.",
        ),
        category: z
          .enum(["company", "publication", "news", "personal site", "financial report", "people"])
          .optional()
          .describe(
            "Restrict results to a category. Note: 'company' and 'people' do not support date filters; 'people' also does not support excludeDomains.",
          ),
        includeDomains: z.array(z.string().max(253)).max(20).optional().describe(
          "Only search within these domains. Supports 'example.com', 'example.com/path', and '*.example.com'. Max 20 entries.",
        ),
        excludeDomains: z.array(z.string().max(253)).max(20).optional().describe(
          "Exclude these domains from results. Not supported with category 'company' or 'people'.",
        ),
        startPublishedDate: z.string().max(20).optional().describe(
          "Only include results published on or after this date (ISO 8601, max 20 chars). " +
            "Examples: '2025-01-01', '2025-01-01T00:00:00Z'. Ignored when category is 'company' or 'people'.",
        ),
        endPublishedDate: z.string().max(20).optional().describe(
          "Only include results published on or before this date (ISO 8601, max 20 chars). " +
            "Ignored when category is 'company' or 'people'.",
        ),
        contents: z.json().optional().describe(
          "Control how much page content to fetch (maxCharacters is a character limit, not tokens; costs rise with content):\n" +
            '1. highlights (recommended, ~10x cheaper): {"highlights": {"maxCharacters": 4000}}\n' +
            '2. summary (per-result AI summary, extra cost): {"summary": {"query": "key points"}}\n' +
            '3. text (full text, most expensive): {"text": {"maxCharacters": 2000}}\n' +
            "If omitted, the server defaults to {\"text\": {\"maxCharacters\": 2000}}.",
        ),
        outputSchema: z.json().optional().describe(
          "Pass a JSON Schema to get a structured answer; works with all search types and adds ~2s latency. " +
            "The answer is rendered in the response text as a '[Structured output]' section (JSON) plus '[Grounding]' citations, " +
            "not returned as a separate structured result. " +
            "Example: {\"type\":\"object\",\"properties\":{\"name\":{\"type\":\"string\"},\"title\":{\"type\":\"string\"}},\"required\":[\"name\"]}.",
        ),
        summarize: z.boolean().optional().describe(
          "Append an overall summary of all results at the end, generated by an LLM " +
            "(Workers AI by default, or a configured bring-your-own LLM key). Default true; set false to skip. Adds latency and cost.",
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

        let finalText = resultText;
        if (args.summarize !== false) {
          const summary = await summarizeResults(env, data.results ?? []);
          finalText += summary
            ? "\n\n[Overall summary]: " + summary
            : "\n\n[Overall summary]: (unavailable - no LLM summarizer configured or it failed)";
        }

        return {
          // Echo the params used so the caller can verify what was actually sent
          content: [
            {
              type: "text",
              text: "Params used: " + JSON.stringify(payload) + "\n\n---\n\n" + finalText,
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




