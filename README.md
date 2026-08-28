# websearch

> 一个部署在 **Cloudflare Workers** 上的无状态远程 MCP 服务端（Agents SDK v2 / Streamable HTTP）。
> 提供两个工具：**Jina Reader**（网页正文提取）与 **Exa Search**（全网搜索）。

## 特性

- **无状态 Streamable HTTP**：基于官方 Agents SDK `createMcpHandler` + `@modelcontextprotocol/server@2.0.0`，每次请求新建 Server，天然水平扩展；自带 legacy 兼容，老协议客户端（2024-11-05 等）可直接连接。
- **两个工具**：`read_webpage`（Jina Reader，支持 PDF/JS 渲染/去噪/链接汇总等，**默认附页面摘要**）与 `web_search`（Exa，支持 deep-reasoning、地域过滤、高亮/总结/全文，**默认附整体总结**）。两者均可 `summarize: false` 关闭。
- **可选 API Key 鉴权**：设置 `MCP_API_KEY` 后客户端须携带 `Authorization: Bearer <key>` 或 `X-API-Key: <key>`（常数时间比较）。
- **健康检查**：`GET /health`；**信息端点**：`GET /`。
- **可观测**：Workers Observability 已开启（`observability.enabled`）。

## 环境变量 / 密钥

| 变量 | 类型 | 说明 |
|---|---|---|
| `EXA_API_KEY` | Secret | Exa Search API Key（`web_search` 必需） |
| `JINA_API_KEY` | Secret | Jina Reader API Key（可选；不设置则匿名访问） |
| `MCP_API_KEY` | Secret | 客户端鉴权 Key（生产强烈建议设置） |
| `JINA_BASE_URL` | Var | Jina Reader 地址，默认 `https://r.jina.ai`，可改镜像如 `https://r.jinaai.cn` |
| `CORS_ORIGIN` | Var | 允许的 CORS 来源（单一值），默认 `*`；设为具体来源时其 hostname 也会进入 Origin 校验白名单 |
| `ALLOWED_HOSTS` | Var | 额外允许的 Host（逗号分隔） |
| `FETCH_TIMEOUT_MS` | Var | 上游(Jina/Exa)请求超时毫秒，默认 60000 |
| `LLM_API_KEY` | Secret | 可选：自带 Key 的整体摘要（OpenAI 兼容），设置后优先于 Workers AI（当前默认 mimo-v2.5） |
| `LLM_BASE_URL` | Var | 可选：BYOK 的 API 根地址，如 `https://api.openai.com` |
| `LLM_MODEL` | Var | 可选：BYOK 模型名（当前 `mimo-v2.5`）；未设 BYOK 时总结回退 Workers AI `@cf/google/gemma-4-26b-a4b-it` |

> 密钥不写入仓库：用 `wrangler secret put <NAME>` 设置。本地开发复制 `.env.example` 为 `.dev.vars`。

## 本地开发

```bash
pnpm install
cp .env.example .dev.vars   # 本地密钥，可选
pnpm dev                    # wrangler dev，默认 http://127.0.0.1:8787
pnpm test                   # 单元 + 集成测试（离线，模拟外部网络）
pnpm typecheck
```

## 部署

```bash
pnpm install
wrangler login              # 或使用已有登录
wrangler secret put EXA_API_KEY
wrangler secret put JINA_API_KEY
wrangler secret put MCP_API_KEY
wrangler deploy             # 部署并创建自定义域名 websearch.rollday.site
```

部署后验证：

```bash
curl https://websearch.rollday.site/health
curl https://websearch.rollday.site/
```

## 客户端连接

MCP 客户端配置模板见 `mcp-client-config.json.example`：

```json
{
  "mcpServers": {
    "websearch": {
      "url": "https://websearch.rollday.site/mcp",
      "headers": {
        "Authorization": "Bearer <MCP_API_KEY>"
      }
    }
  }
}
```

## 项目结构

```
src/
├── worker.ts        # Worker 入口：路由 /health、/、/mcp + 鉴权 + createMcpHandler
├── server.ts        # MCP Server 工厂（SDK v2）：read_webpage / web_search 工具实现 + 纯函数
├── server.test.ts   # 单元测试（纯函数）
└── integration.test.ts  # 集成测试（Node 直调 handler，模拟外部网络）
```

## 说明

- 本工程从 `mcp-web-agent-server`（Node/Express 版）迁移而来：改用 Workers 无状态模型，退役 Express/Docker/PM2，工具参数与行为保持一致。
- 未配置 `EXA_API_KEY` 时 `web_search` 返回错误；`JINA_API_KEY` 不设置则匿名访问 Jina。
- 测试通过 Node 直接调用 Worker handler（`agents` handler 依赖 Web 标准 API），无需启动 workerd。



## 线上验证（已部署）

- 地址：`https://websearch.rollday.site`（Worker `websearch`，自定义域名 + Workers Observability）。
- 已验证：`GET /health`、`GET /`、带 `MCP_API_KEY` 的 `initialize`/`tools/list`、`web_search`（真实 Exa 结果）、`read_webpage`（真实 Jina Markdown）。
- 鉴权：未携带 `Authorization: Bearer <MCP_API_KEY>` 或 `X-API-Key` 时返回 401。
- WAF：已在 `rollday.site` zone 为 `websearch.rollday.site` 添加 skip 规则（跳过 sbfm/ratelimit/firewall_managed 与安全级别/BIC 等），规避托管质询。
- 注意：该 zone 的 Bot 防护会对 `curl`/`python-requests` 等已知爬虫 UA 返回 403 托管质询（与 claude-cosplay 等既有域名一致）；真实 MCP 客户端（Codex/Claude/Cursor 的 UA）不受影响，测试时可用浏览器 UA 或直接接客户端。


