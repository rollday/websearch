import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import worker from "./worker.js";
import type { Env } from "./worker.js";

// ───────────────────────── 测试环境 ─────────────────────────
const env: Env = {
  EXA_API_KEY: "test-exa-key",
  JINA_API_KEY: "test-jina-key",
  JINA_BASE_URL: "https://r.jina.ai",
  MCP_API_KEY: "top-secret",
  CORS_ORIGIN: "*",
};

const envNoExa: Env = { ...env, EXA_API_KEY: "" };
const BASE = "https://websearch.rollday.site";
const originalFetch = globalThis.fetch;

function post(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
  envOverride: Env = env,
) {
  return worker.fetch(
    new Request(`${BASE}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        host: "websearch.rollday.site",
        ...headers,
      },
      body: JSON.stringify(body),
    }),
    envOverride,
    {} as unknown,
  );
}

/** 从 SSE 响应中提取最后一个 data: 的 JSON。 */
async function sseJson(res: Response): Promise<any> {
  const text = await res.text();
  const dataLines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim());
  assert.ok(dataLines.length > 0, `SSE 中没有 data 行: ${text.slice(0, 200)}`);
  return JSON.parse(dataLines[dataLines.length - 1]!);
}

// ───────────────────────── 端点测试 ─────────────────────────
describe("websearch worker endpoints", () => {
  it("GET /health 返回 ok", async () => {
    const res = await worker.fetch(new Request(`${BASE}/health`), env, {} as unknown);
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.equal(body.status, "ok");
    assert.equal(body.name, "websearch");
  });

  it("GET / 返回工具与端点信息", async () => {
    const res = await worker.fetch(new Request(`${BASE}/`), env, {} as unknown);
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.equal(body.mcpEndpoint, "/mcp");
    assert.equal(body.tools.length, 2);
    assert.equal(body.authRequired, true);
  });

  it("未知路径返回 404", async () => {
    const res = await worker.fetch(new Request(`${BASE}/nope`), env, {} as unknown);
    assert.equal(res.status, 404);
  });

  it("/mcp/ 尾斜杠返回 404", async () => {
    const res = await post("/mcp/", { jsonrpc: "2.0", id: 1, method: "initialize" });
    assert.equal(res.status, 404);
  });
});

// ───────────────────────── 鉴权测试 ─────────────────────────
describe("auth", () => {
  const initializeBody = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0.0" },
    },
  };

  it("缺少 Key 时被拒（401）", async () => {
    const res = await post("/mcp", initializeBody);
    assert.equal(res.status, 401);
  });

  it("错误 Key 时被拒（401）", async () => {
    const res = await post("/mcp", initializeBody, { Authorization: "Bearer wrong" });
    assert.equal(res.status, 401);
  });

  it("正确 Bearer Key 可通过（并支持 X-API-Key）", async () => {
    const res = await post("/mcp", initializeBody, { Authorization: "Bearer top-secret" });
    assert.equal(res.status, 200);
    const res2 = await post("/mcp", initializeBody, { "X-API-Key": "top-secret" });
    assert.equal(res2.status, 200);
  });

  it("错误 X-API-Key 被拒（401）", async () => {
    const res = await post("/mcp", initializeBody, { "X-API-Key": "wrong" });
    assert.equal(res.status, 401);
    assert.match(res.headers.get("www-authenticate") ?? "", /Bearer/i);
  });

  it("带 query 的 /mcp 同样要求鉴权", async () => {
    const res = await post("/mcp?v=1", initializeBody);
    assert.equal(res.status, 401);
  });

  it("HEAD /mcp 无鉴权被拒（401）", async () => {
    const res = await worker.fetch(
      new Request(`${BASE}/mcp`, { method: "HEAD", host: "websearch.rollday.site" } as any),
      env,
      {} as unknown,
    );
    assert.equal(res.status, 401);
  });

  it("未配置 MCP_API_KEY 时开放模式可通过", async () => {
    const openEnv: Env = { ...env, MCP_API_KEY: "" };
    const res = await post("/mcp", initializeBody, {}, openEnv);
    assert.equal(res.status, 200);
  });

  it("OPTIONS 预检不要求鉴权", async () => {
    const res = await worker.fetch(
      new Request(`${BASE}/mcp`, {
        method: "OPTIONS",
        headers: { Origin: "https://app.example.com", "Access-Control-Request-Method": "POST", host: "websearch.rollday.site" },
      }),
      env,
      {} as unknown,
    );
    assert.equal(res.status, 200);
  });
});

// ───────────────────────── MCP 往返 ─────────────────────────
describe("MCP tool calls (mocked external network)", () => {
  before(() => {
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("https://api.exa.ai/")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ results: [{ title: "T", url: "https://r.com" }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        ) as Promise<Response>;
      }
      // Jina Reader：直接返回 Markdown 正文
      return Promise.resolve(new Response("# 页面正文", { status: 200 })) as Promise<Response>;
    }) as typeof fetch;
  });

  after(() => {
    globalThis.fetch = originalFetch;
  });

  it("tools/list 返回两个工具", async () => {
    const res = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, { Authorization: "Bearer top-secret" });
    assert.equal(res.status, 200);
    const body = await sseJson(res);
    assert.equal(body.result.tools.length, 2);
    const names = body.result.tools.map((t: any) => t.name).sort();
    assert.deepEqual(names, ["read_webpage", "web_search"]);
  });

  it("callTool(read_webpage) 返回抓取正文", async () => {
    const res = await post(
      "/mcp",
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "read_webpage", arguments: { url: "https://a.com", summarize: false } } },
      { Authorization: "Bearer top-secret" },
    );
    assert.equal(res.status, 200);
    const body = await sseJson(res);
    assert.equal(body.result.content[0].text, "# 页面正文");
  });

  it("callTool(read_webpage) 拒绝非法协议 URL", async () => {
    const res = await post(
      "/mcp",
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "read_webpage", arguments: { url: "ftp://a.com" } } },
      { Authorization: "Bearer top-secret" },
    );
    const body = await sseJson(res);
    assert.equal(body.result.isError, true);
    assert.match(body.result.content[0].text, /Invalid url/);
  });

  it("callTool(web_search) 返回格式化结果", async () => {
    const res = await post(
      "/mcp",
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "web_search", arguments: { query: "Anthropic Claude", numResults: 2, summarize: false } } },
      { Authorization: "Bearer top-secret" },
    );
    assert.equal(res.status, 200);
    const body = await sseJson(res);
    assert.match(body.result.content[0].text, /Params used/);
    assert.match(body.result.content[0].text, /Title: T/);
    assert.doesNotMatch(body.result.content[0].text, /\[Overall summary\]/);
  });

  it("缺少 EXA_API_KEY 时 web_search 返回 isError", async () => {
    const res = await post(
      "/mcp",
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "web_search", arguments: { query: "hi" } } },
      { Authorization: "Bearer top-secret" },
      envNoExa,
    );
    const body = await sseJson(res);
    assert.equal(body.result.isError, true);
    assert.match(body.result.content[0].text, /EXA_API_KEY/);
  });

  it("上游 5xx 时返回 isError", async () => {
    const mock5xx = (() => {
      globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.startsWith("https://api.exa.ai/")) {
          return Promise.resolve(
            new Response("boom", { status: 500, headers: { "content-type": "text/plain" } }),
          ) as Promise<Response>;
        }
        return Promise.resolve(new Response("boom", { status: 502 })) as Promise<Response>;
      }) as typeof fetch;
    }) as () => void;

    try {
      mock5xx();
      const res = await post(
        "/mcp",
        { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "web_search", arguments: { query: "hi" } } },
        { Authorization: "Bearer top-secret" },
      );
      const body = await sseJson(res);
      assert.equal(body.result.isError, true);
      assert.match(body.result.content[0].text, /Exa API request failed: 500/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("callTool(read_webpage) 拒绝 screenshot 格式", async () => {
    const res = await post(
      "/mcp",
      { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "read_webpage", arguments: { url: "https://a.com", format: "screenshot" } } },
      { Authorization: "Bearer top-secret" },
    );
    const body = await sseJson(res);
    assert.equal(body.result.isError, true);
    assert.match(body.result.content[0].text, /Invalid option|Invalid arguments/i);
  });

  it("callTool(read_webpage) 拒绝私网 URL", async () => {
    const res = await post(
      "/mcp",
      { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "read_webpage", arguments: { url: "http://127.0.0.1" } } },
      { Authorization: "Bearer top-secret" },
    );
    const body = await sseJson(res);
    assert.equal(body.result.isError, true);
    assert.match(body.result.content[0].text, /Invalid url/);
  });

  it("web_search 默认生成整体摘要 (不传 summarize)", async () => {
    const saved = globalThis.fetch;
    try {
      globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.startsWith("https://api.exa.ai/")) {
          return Promise.resolve(
            new Response(JSON.stringify({ results: [{ title: "T", url: "https://r.com" }] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          ) as Promise<Response>;
        }
        return Promise.resolve(
          new Response(JSON.stringify({ choices: [{ message: { content: "Overall: T is relevant." } }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ) as Promise<Response>;
      }) as typeof fetch;

      const llmEnv: Env = { ...env, LLM_API_KEY: "k", LLM_BASE_URL: "https://api.example.com", LLM_MODEL: "m" };
      const res = await post(
        "/mcp",
        { jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "web_search", arguments: { query: "hi" } } },
        { Authorization: "Bearer top-secret" },
        llmEnv,
      );
      const body = await sseJson(res);
      assert.match(body.result.content[0].text, /\[Overall summary\]: Overall: T is relevant\./);
    } finally {
      globalThis.fetch = saved;
    }
  });

  it("web_search summarize=true 生成整体摘要 (BYOK)", async () => {
    const saved = globalThis.fetch;
    try {
      globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.startsWith("https://api.exa.ai/")) {
          return Promise.resolve(
            new Response(JSON.stringify({ results: [{ title: "T", url: "https://r.com" }] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          ) as Promise<Response>;
        }
        return Promise.resolve(
          new Response(JSON.stringify({ choices: [{ message: { content: "Overall: T is relevant." } }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ) as Promise<Response>;
      }) as typeof fetch;

      const llmEnv: Env = { ...env, LLM_API_KEY: "k", LLM_BASE_URL: "https://api.example.com", LLM_MODEL: "m" };
      const res = await post(
        "/mcp",
        { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "web_search", arguments: { query: "hi", summarize: true } } },
        { Authorization: "Bearer top-secret" },
        llmEnv,
      );
      const body = await sseJson(res);
      assert.match(body.result.content[0].text, /\[Overall summary\]: Overall: T is relevant\./);
    } finally {
      globalThis.fetch = saved;
    }
  });

  it("web_search summarize=true 未配置 LLM 时提示 unavailable", async () => {
    const saved = globalThis.fetch;
    try {
      globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.startsWith("https://api.exa.ai/")) {
          return Promise.resolve(
            new Response(JSON.stringify({ results: [{ title: "T", url: "https://r.com" }] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          ) as Promise<Response>;
        }
        return Promise.resolve(new Response("# 页面正文", { status: 200 })) as Promise<Response>;
      }) as typeof fetch;

      const res = await post(
        "/mcp",
        { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "web_search", arguments: { query: "hi", summarize: true } } },
        { Authorization: "Bearer top-secret" },
      );
      const body = await sseJson(res);
      assert.match(body.result.content[0].text, /unavailable/);
    } finally {
      globalThis.fetch = saved;
    }
  });

  it("read_webpage 默认生成页面摘要 (不传 summarize)", async () => {
    const saved = globalThis.fetch;
    try {
      globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/v1/chat/completions")) {
          return Promise.resolve(
            new Response(JSON.stringify({ choices: [{ message: { content: "This page is about X." } }] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          ) as Promise<Response>;
        }
        return Promise.resolve(new Response("# 页面正文", { status: 200 })) as Promise<Response>;
      }) as typeof fetch;

      const llmEnv: Env = { ...env, LLM_API_KEY: "k", LLM_BASE_URL: "https://api.example.com", LLM_MODEL: "m" };
      const res = await post(
        "/mcp",
        { jsonrpc: "2.0", id: 14, method: "tools/call", params: { name: "read_webpage", arguments: { url: "https://a.com" } } },
        { Authorization: "Bearer top-secret" },
        llmEnv,
      );
      const body = await sseJson(res);
      assert.match(body.result.content[0].text, /\[Page summary\]: This page is about X\./);
    } finally {
      globalThis.fetch = saved;
    }
  });

  it("read_webpage summarize=true 追加页面摘要 (BYOK)", async () => {
    const saved = globalThis.fetch;
    try {
      globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/v1/chat/completions")) {
          return Promise.resolve(
            new Response(JSON.stringify({ choices: [{ message: { content: "This page is about X." } }] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          ) as Promise<Response>;
        }
        // Jina Reader
        return Promise.resolve(new Response("# 页面正文", { status: 200 })) as Promise<Response>;
      }) as typeof fetch;

      const llmEnv: Env = { ...env, LLM_API_KEY: "k", LLM_BASE_URL: "https://api.example.com", LLM_MODEL: "m" };
      const res = await post(
        "/mcp",
        { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "read_webpage", arguments: { url: "https://a.com", summarize: true } } },
        { Authorization: "Bearer top-secret" },
        llmEnv,
      );
      const body = await sseJson(res);
      assert.match(body.result.content[0].text, /\[Page summary\]: This page is about X\./);
    } finally {
      globalThis.fetch = saved;
    }
  });

  it("缺少必填参数时返回错误", async () => {
    const res = await post(
      "/mcp",
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "read_webpage", arguments: {} } },
      { Authorization: "Bearer top-secret" },
    );
    const body = await sseJson(res);
    assert.ok(body.error || body.result?.isError);
  });
});





