import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildJinaHeaders,
  buildExaPayload,
  formatExaResponse,
  getJinaBaseUrl,
  createServer,
} from "./server.js";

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
});

// ───────────────────────── 纯函数：formatExaResponse ─────────────────────────
describe("formatExaResponse", () => {
  it("展示 resolvedQuery 与 answer", () => {
    const t = formatExaResponse({ resolvedQuery: "q", answer: "42" });
    assert.match(t, /Exa 解析查询/);
    assert.match(t, /Exa 深度回答/);
  });

  it("格式化结果列表", () => {
    const t = formatExaResponse({
      results: [{ title: "标题A", url: "https://a.com", text: "正文" }],
    });
    assert.match(t, /搜索结果/);
    assert.match(t, /标题A/);
    assert.match(t, /正文/);
  });

  it("空结果且无 answer 时给出兜底提示", () => {
    const t = formatExaResponse({ results: [] });
    assert.match(t, /没有找到相关网页结果/);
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

// ───────────────────────── Server 工厂 ─────────────────────────
describe("createServer", () => {
  it("能创建 SDK v2 McpServer 实例", () => {
    const server = createServer({});
    assert.ok(server);
    assert.equal(typeof server.registerTool, "function");
  });
});
