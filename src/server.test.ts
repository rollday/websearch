import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import {
  buildJinaHeaders,
  buildExaPayload,
  formatExaResponse,
  getJinaBaseUrl,
  parseTargetUrl,
  buildSummaryPrompt,
  summarizeResults,
  summarizeText,
  createServer,
  isUsableSummary,
} from "./server.js";
import { constantTimeEqual, extractApiKey } from "./worker.js";

const JINA_KEY = "test-jina-key";

// ───────────────────────── 纯函数：buildJinaHeaders ─────────────────────────
describe("buildJinaHeaders", () => {
  it("无可选参数时只带 Authorization", () => {
    const h = buildJinaHeaders({ url: "https://a.com" }, JINA_KEY);
    assert.deepEqual(h, { Authorization: `Bearer ${JINA_KEY}` });
  });

  it("匿名模式（空 key）不带 Authorization，但保留可选参数", () => {
    const h = buildJinaHeaders({ url: "x", format: "text" }, "");
    assert.equal("Authorization" in h, false);
    assert.equal(h["X-Respond-With"], "text");
  });

  it("字符串参数映射到正确的 X-Header", () => {
    const h = buildJinaHeaders(
      { url: "x", format: "text", targetSelector: "article", engine: "browser" },
      JINA_KEY,
    );
    assert.equal(h["X-Respond-With"], "text");
    assert.equal(h["X-Target-Selector"], "article");
    assert.equal(h["X-Engine"], "browser");
  });

  it("布尔 true 转成字符串 'true'，false 被跳过", () => {
    const h = buildJinaHeaders(
      { url: "x", withLinksSummary: true, noCache: false },
      JINA_KEY,
    );
    assert.equal(h["X-With-Links-Summary"], "true");
    assert.equal("X-No-Cache" in h, false);
  });
});

// ───────────────────────── 纯函数：parseTargetUrl ─────────────────────────
describe("parseTargetUrl", () => {
  it("接受 http/https", () => {
    assert.equal(parseTargetUrl("https://a.com/x")?.href, "https://a.com/x");
    assert.equal(parseTargetUrl("http://a.com/x")?.href, "http://a.com/x");
  });

  it("拒绝非 http(s) 协议", () => {
    assert.equal(parseTargetUrl("ftp://a.com"), null);
    assert.equal(parseTargetUrl("file:///etc/passwd"), null);
  });

  it("拒绝携带 userinfo 的 URL", () => {
    assert.equal(parseTargetUrl("https://user:pass@a.com"), null);
  });

  it("拒绝无法解析的输入", () => {
    assert.equal(parseTargetUrl("not a url"), null);
  });

  it("拒绝超长 URL", () => {
    assert.equal(parseTargetUrl(`https://a.com/${"x".repeat(2100)}`), null);
  });

  it("拒绝私网/回环/链路本地/本机地址", () => {
    assert.equal(parseTargetUrl("http://127.0.0.1"), null);
    assert.equal(parseTargetUrl("http://10.0.0.1"), null);
    assert.equal(parseTargetUrl("http://172.16.0.1"), null);
    assert.equal(parseTargetUrl("http://192.168.1.1"), null);
    assert.equal(parseTargetUrl("http://169.254.169.254"), null);
    assert.equal(parseTargetUrl("http://0.0.0.0"), null);
    assert.equal(parseTargetUrl("http://localhost"), null);
    assert.equal(parseTargetUrl("http://[::1]"), null);
    assert.equal(parseTargetUrl("http://2130706433"), null); // 127.0.0.1 十进制
    assert.equal(parseTargetUrl("http://0x7f000001"), null); // 127.0.0.1 十六进制
    assert.equal(parseTargetUrl("http://[::ffff:7f00:1]"), null); // IPv4-mapped 127.0.0.1
    assert.equal(parseTargetUrl("http://[::7f00:1]"), null); // IPv4-compatible 127.0.0.1
    assert.equal(parseTargetUrl("http://[::ffff:127.0.0.1]"), null);
  });

  it("放行公网地址", () => {
    assert.equal(parseTargetUrl("http://8.8.8.8")?.href, "http://8.8.8.8/");
    assert.equal(parseTargetUrl("https://example.com")?.href, "https://example.com/");
  });
});

// ───────────────────────── 纯函数：buildExaPayload ─────────────────────────
describe("buildExaPayload", () => {
  it("未指定 contents 时兜底取 2000 字符全文", () => {
    const p = buildExaPayload({ query: "hi" });
    assert.deepEqual(p["contents"], { text: { maxCharacters: 2000 } });
  });

  it("已指定 contents 时不覆盖", () => {
    const custom = { highlights: { maxCharacters: 4000 } };
    const p = buildExaPayload({ query: "hi", contents: custom });
    assert.deepEqual(p["contents"], custom);
  });

  it("显式 contents:false 不被覆盖", () => {
    const p = buildExaPayload({ query: "hi", contents: false });
    assert.equal(p["contents"], false);
  });
});

// ───────────────────────── 纯函数：formatExaResponse ─────────────────────────
describe("formatExaResponse", () => {
  it("输出 outputSchema 的结构化结果与 grounding", () => {
    const t = formatExaResponse({
      output: { content: "42", grounding: [{ field: "name", confidence: "high" }] },
    });
    assert.match(t, /Structured output/);
    assert.match(t, /Grounding/);
  });

  it("格式化结果列表", () => {
    const t = formatExaResponse({
      results: [{ title: "标题A", url: "https://a.com", text: "正文" }],
    });
    assert.match(t, /Search results/);
    assert.match(t, /Title: 标题A/);
    assert.match(t, /Text]: 正文/);
  });

  it("空结果且无 answer 时给出兜底提示", () => {
    const t = formatExaResponse({ results: [] });
    assert.match(t, /No relevant web results found/);
  });
});

// ───────────────────────── 配置辅助 ─────────────────────────
describe("getJinaBaseUrl", () => {
  it("默认官方地址，可被 env 覆盖", () => {
    assert.equal(getJinaBaseUrl({}), "https://r.jina.ai");
    assert.equal(
      getJinaBaseUrl({ JINA_BASE_URL: "https://r.jinaai.cn" }),
      "https://r.jinaai.cn",
    );
  });
});

// ───────────────────────── 鉴权辅助 ─────────────────────────
describe("auth helpers", () => {
  it("extractApiKey 支持 Bearer（大小写不敏感）与 X-API-Key", () => {
    const req: any = { headers: new Headers({ authorization: "Bearer abc" }) };
    assert.equal(extractApiKey(req), "abc");
    const req2: any = { headers: new Headers({ authorization: "bearer def" }) };
    assert.equal(extractApiKey(req2), "def");
    const req3: any = { headers: new Headers({ "x-api-key": "xyz" }) };
    assert.equal(extractApiKey(req3), "xyz");
  });

  it("constantTimeEqual 正确比较", () => {
    assert.equal(constantTimeEqual("secret", "secret"), true);
    assert.equal(constantTimeEqual("secret", "other"), false);
    assert.equal(constantTimeEqual("secret", "secretx"), false);
  });
});

// ───────────────────────── Server 工厂 ─────────────────────────
describe("createServer", () => {
  it("能创建 SDK v2 McpServer 实例", () => {
    const server = createServer({});
    assert.ok(server);
    assert.equal(typeof server.registerTool, "function");
  });
});

// ───────────────────────── Summarization ─────────────────────────
describe("summarizeResults", () => {
  const results = [{ title: "A", url: "https://a.com", text: "hello world" }];
  const originalFetch = globalThis.fetch;

  after(() => {
    globalThis.fetch = originalFetch;
  });

  it("buildSummaryPrompt 包含标题与 URL", () => {
    const p = buildSummaryPrompt(results);
    assert.match(p, /A/);
    assert.match(p, /https:\/\/a\.com/);
  });

  it("无 LLM 配置时返回 null", async () => {
    assert.equal(await summarizeResults({}, results), null);
  });

  it("BYOK 模式调用 OpenAI 兼容端点并 trim", async () => {
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      assert.match(url, /\/v1\/chat\/completions$/);
      return Promise.resolve(
        new Response(JSON.stringify({ choices: [{ message: { content: "  A nice summary.  " } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ) as Promise<Response>;
    }) as typeof fetch;
    const s = await summarizeResults({ LLM_API_KEY: "k", LLM_BASE_URL: "https://api.example.com", LLM_MODEL: "m" }, results);
    assert.equal(s, "A nice summary.");
  });

  it("Workers AI 模式使用 AI binding", async () => {
    const ai = { run: async () => ({ response: "Artificial intelligence is transforming many industries. Key trends include faster models and wider adoption by businesses and researchers." }) };
    const s = await summarizeResults({ AI: ai }, results);
    assert.equal(s, "Artificial intelligence is transforming many industries. Key trends include faster models and wider adoption by businesses and researchers.");
  });

  it("isUsableSummary 判定完整/截断输出", () => {
    assert.equal(isUsableSummary("A complete summary. It covers all the key points and ends properly.", undefined), true);
    assert.equal(isUsableSummary("A complete summary. It covers all the key points and ends properly.", "stop"), true);
    assert.equal(isUsableSummary("Lead sentence.\\n\\n* Bullet one.\\n* Bullet two.\\n\\nSources: a.com, b.com", undefined), true);
    assert.equal(isUsableSummary("A complete summary. It covers all the key points and ends properly.", "length"), false);
    assert.equal(isUsableSummary("Brief: Open vs closed AI\nThe debate over open versus closed", undefined), false);
    assert.equal(isUsableSummary("short", undefined), false);
    assert.equal(isUsableSummary("", undefined), false);
  });

  it("Workers AI 输出截断时用简化提示词重试", async () => {
    let calls = 0;
    const ai = {
      run: async (_model: string, inputs: any) => {
        calls += 1;
        const sys = inputs.messages.find((m: any) => m.role === "system").content;
        if (calls === 1) return { response: "Brief: Open vs closed AI\nThe debate over open versus closed" };
        assert.match(sys, /Do not stop early/);
        return { response: "A complete retried summary. It covers all the key facts and ends with a period." };
      },
    };
    const s = await summarizeResults({ AI: ai }, results);
    assert.equal(s, "A complete retried summary. It covers all the key facts and ends with a period.");
    assert.equal(calls, 2);
  });

  it("Workers AI 重试后仍过短则回退 BYOK", async () => {
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify({ choices: [{ message: { content: "BYOK complete summary. It has enough detail to be usable." } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ) as Promise<Response>) as typeof fetch;
    const ai = { run: async () => ({ response: "Brief: X\nThe debate" }) };
    const s = await summarizeResults({ LLM_API_KEY: "k", LLM_BASE_URL: "https://api.example.com", AI: ai }, results);
    assert.equal(s, "BYOK complete summary. It has enough detail to be usable.");
  });

  it("两者都配置时 Workers AI 优先（不调用 BYOK）", async () => {
    let fetchCalled = false;
    globalThis.fetch = (() => {
      fetchCalled = true;
      return Promise.resolve(
        new Response(JSON.stringify({ choices: [{ message: { content: "BYOK" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ) as Promise<Response>;
    }) as typeof fetch;
    const ai = { run: async () => ({ response: "Artificial intelligence is transforming many industries. Key trends include faster models and wider adoption by businesses and researchers." }) };
    const s = await summarizeResults({ LLM_API_KEY: "k", LLM_BASE_URL: "https://api.example.com", AI: ai }, results);
    assert.equal(s, "Artificial intelligence is transforming many industries. Key trends include faster models and wider adoption by businesses and researchers.");
    assert.equal(fetchCalled, false);
  });

  it("BYOK 失败时回退到 Workers AI", async () => {
    globalThis.fetch = (() => Promise.resolve(new Response("boom", { status: 500 }))) as typeof fetch;
    const ai = { run: async () => ({ response: "Artificial intelligence is transforming many industries. Key trends include faster models and wider adoption by businesses and researchers." }) };
    const s = await summarizeResults({ LLM_API_KEY: "k", LLM_BASE_URL: "https://api.example.com", AI: ai }, results);
    assert.equal(s, "Artificial intelligence is transforming many industries. Key trends include faster models and wider adoption by businesses and researchers.");
  });

  it("BYOK 上游失败时返回 null", async () => {
    globalThis.fetch = (() => Promise.resolve(new Response("boom", { status: 500 }))) as typeof fetch;
    const s = await summarizeResults({ LLM_API_KEY: "k", LLM_BASE_URL: "https://api.example.com" }, results);
    assert.equal(s, null);
  });
  it("BYOK 输出被 max_tokens 截断时返回 null", async () => {
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "This summary got cut off at the max token limit and ends mid", finish_reason: "length" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ) as Promise<Response>) as typeof fetch;
    const s = await summarizeResults({ LLM_API_KEY: "k", LLM_BASE_URL: "https://api.example.com" }, results);
    assert.equal(s, null);
  });
});

// ───────────────────────── summarizeText ─────────────────────────
describe("summarizeText", () => {
  const originalFetch = globalThis.fetch;

  after(() => {
    globalThis.fetch = originalFetch;
  });

  it("无 LLM 配置时返回 null", async () => {
    assert.equal(await summarizeText({}, "some text"), null);
  });

  it("空文本返回 null", async () => {
    assert.equal(await summarizeText({ LLM_API_KEY: "k", LLM_BASE_URL: "https://api.example.com" }, "   "), null);
  });

  it("BYOK 模式返回页面摘要", async () => {
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify({ choices: [{ message: { content: "Page summary." } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )) as typeof fetch;
    const s = await summarizeText({ LLM_API_KEY: "k", LLM_BASE_URL: "https://api.example.com" }, "long content here");
    assert.equal(s, "Page summary.");
  });
});
