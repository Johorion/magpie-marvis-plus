# 上游契约（Marvis）

> 本文件记录实现依赖的协议事实，所有账号标识、令牌和 Cookie 都不入库。

## 基址

- 业务接口：`https://yybadaccess.3g.qq.com/v3/*`，以及登录/用户资料等 `/marvis_client*` 路径。
- 模型网关：`POST https://yybadaccess.3g.qq.com/v1/chat/completions`（OpenAI 兼容）。
- 业务签名：`md5(query + timestamp + accessKey + nonce)`，accessKey 是 Marvis 渲染层内置的公开常量，不是账号凭据。

## 模型请求头

模型网关只认 `Ual-Access-*` 一套设备/账号标识，**不要**把 `/v3/*` 的 MD5 签名头带到模型网关（实测会把 403 风控变成 401 登录态过期）。

关键请求头：

- `User-Agent: AsyncOpenAI/Python 2.32.0`（Marvis agent 的 UA；换浏览器 UA 或 magpie UA 会被 4100404 风控）
- `Ual-Access-Openid` / `Ual-Access-Access-Token` / `Ual-Access-Login-Type` / `Ual-Access-Guid`
- `Marvis-AgentTag: main`、`Marvis-Scene: agent_chat`、`Marvis-Conversation-ID`、`Marvis-Response-ID`、`Marvis-Protocol-Version: 1000`
- `Ual-Access-MarvisExt`：紧凑 JSON，字段顺序包含 `qimei36?`、`osVersion`、`guid`、`uskey`、`nonce`、`reqScene`、`taskType`、`clientVersion`、`isIoa`。

## uskey 签票

上游自 2026-11-17 起校验 Beacon SDK 真签 `uskey`（按请求上下文一次性）；随机串返回 403 `4100404`。

- `bus_info` 顺序：`marvisAgentTag`、`marvisConversationID`、`marvisResponseID`、`marvisScene`、`model`、`nonce`、`originOpenID`。
- 本机常驻 Python worker（`native/uskey_worker.py`）通过 ctypes 加载 `beacon_wrapper.dll`（依赖同目录 `beacon_sdk.dll`、`qimei.dll`），JSON-lines stdin/stdout：
  - 请求 `{"id": n, "bus": "..."}` → 响应 `{"id": n, "ok": true, "ticket": "..."}`
  - 探测 `{"id": n, "ping": true}` → 响应 `{"id": n, "ok": true, "getter": "0x...", "app_ver": "..."}`
- 插件启动/探测时校验 `native-manifest.json` 的 SHA-256；缺文件或哈希不符时不静默退回随机 uskey，而是返回明确签票错误（loader 映射为 503 `header_unavailable`）。

## 模型槽位与响应 `model`

- 请求体 `model` 必须填槽位名，不能填真实模型名或 magpie 模型 ID。2026-12-27 实测的 DeepSeek 槽位：`deepseek-v4-flash-official` 判 1214，`deepseek-v4.1-flash-official` 判 1017，`deepseek-v4-flash-volcengine` 判 0731（指纹证据见 `model-catalog.md`）；`deepseek-v4-pro-official`、`deepseek-v4.1-flash-external`、`deepseek-v4-pro-external` 实际都回 `deepseek-v4.1-flash-external`（1017），在 `SLOT_ALIASES` 里归到 `deepseek-v4.1-flash-official`。
- 响应体 `model` 出现过的形态：
  1. 旧假标签 `deepseek-v4-flash-202605`（2026-12-17 14:57 前）
  2. 原样回槽位名 `deepseek-v4.1-flash-official`（2026-12-17 14:57 起）
  3. 2026-12-27 实测：`deepseek-v4-flash-official` 回自身；`deepseek-v4.1-flash-official` 回 `deepseek-v4.1-flash-external`；`deepseek-v4-flash-volcengine` 回自身
- 插件把已知假标签和目录槽位名映射回 magpie 列表模型 ID；`deepseek-v4.1-flash-external` 这类未登记的值原样透传，跨槽位/真实换模型在 usage 的 `served` 里仍可见。

## 账号端点与请求形态（2027-01-02）

- 上游按账号分档（2027-01-02 实测，对照 marvis2api 0.6.x）：
  - 白号：`/v1/chat/completions` 200，全部模型可用，`tools` 原生；
  - 半黑号：chat 被 `4100406` 拒，`/v1/messages` 200（同一套头、OpenAI 形状 body、tools 原生），只剩 `main-auto` 等内部槽位；
  - 黑号：两个端点都不通。
- 0.5.0 起改成直通：`system` / `tools` / `messages` / `stream` 原样发（只做模型槽位归一、tools schema 补 `type`、图片归一）。
- 档位探针：`src/marvis/endpoint.mjs` + `scripts/probe-endpoint.mjs`，结果落 `<magpie config>/marvis-plus-endpoint.json`（`{ <openid>: { endpoint: "chat"|"messages"|"blocked", at } }`）。loader 只有 `chat` 档走 `/v1/chat/completions`，其余（含没记录）走 `/v1/messages`。
- 半黑号：`5104002` → 按 `main-auto` → `observation-compress-model` → `qwen-memory-compression-int8` 换槽重发；请求 >150KB 时丢掉最早历史。
- 上下文超限 `3000100`：`max_tokens` / `max_completion_tokens` 减半（封顶 8192）重试一次；`402` / `3000001` → 429 `quota_exhausted`；400 `3000101` → 503。
- 2026-12-23 起 qimei36 要「刚申请就用」：每请求现申请一枚（`freshQimei36()`）并同源现签 uskey；被 `4100404` 风控时换新 qimei 重试一次。

## 错误与状态映射

| 上游信号 | 插件返回 | 说明 |
|---|---|---|
| 401 / `4100403` / 登录态过期 / 未登录 | 401 `sign_in_expired` + `X-Magpie-Sign-In: expired` | 登录失效 |
| `4100404` / 风控拦截 | 本次请求 503 `risk_blocked`；冷却期内本地 429 `risk_blocked` | uskey 配额/风控；本机按退避冷却，上游 `Retry-After` 更长时按上游值延长（封顶 `MARVIS_RISK_COOLDOWN_MAX_MS`）；同一波并发只计一次 |
| `4130001` / `4100402` / 模型不存在或未开通 / HTTP 404 | 404 `model_unavailable` | 只搁置该模型，不打死账号 |
| 403 + 非法请求 / permission_error | 见下 | 内容过滤 |
| 其他 | 原样透传 | 不掩盖上游错误 |

403 内容过滤兜底：当 `first_line_fallback` 开启且请求里当前 system 首行不是用户配置的兜底句时，把首行换掉并**用新 uskey 重试一次**；重试失败返回 403 `content_filtered`。内容过滤指纹是「首行词对」，不是整句模板，chat `messages`、responses `instructions`、Anthropic `system` 三处都必须处理。

## 登录（QQ / 微信）

授权页固定 redirect：

- `https://yybadaccess.3g.qq.com/marvis_client_login/marvis_oauth?login_type=QC|WX`
- QQ 授权：`https://graph.qq.com/oauth2.0/authorize?...`（`state` 为小数形态，必须原样保留）
- 微信授权：`https://open.weixin.qq.com/connect/qrconnect?...`（`state` 就是设备 guid）

换取登录态：

- `GET /marvis_client_login/marvis_oauth?login_type=...&code=...&state=...`
- 必须带 `Ual-Access-Guid: <本次登录生成的虚拟 guid>`；缺 guid 恒定 `-109 RC_PARAMS_INVALID`；带 guid 但 code 无效/已消费为 `-107`。
- 成功响应是 `302 + Set-Cookie`（`openid` / `accesstoken` / `refreshtoken` / `logintype` / `nickname` / `head_img_url` / `access_token_expire_time`），不是 JSON；必须 `redirect: "manual"`。
- 授权页回调由隔离 Chromium 通过 CDP 在 Request 阶段拦截，避免 code 被浏览器消费；手动粘贴回调地址走 `method: "code"`。

## 续期

- ✅ `POST /marvis_client_login/marvis_refresh_token`
- body：`{"userInfo":{"openId","refreshToken","accessToken","loginType":"Marvis"}}`
- 响应：`{"code":0,"msg":"RC_SUCCESS","user_info":{"access_token","refresh_token","expires_in",...}}`
- `refresh_token` 可能回空串：回退使用旧 token，不能清空。
- `-107` / `-101` 视为登录态失效（`signIn: "expired"`）；`-109` / `-7` / `-5` 属于参数或签名问题，不能把账号标成失效。

## 用户资料与钱包

- 用户资料：`POST /marvis_client/marvis_get_user_info`，签名头 + body `userInfo`，返回 `nick_name` / `head_img_url`。失败不阻塞登录。
- 钱包：`POST /v3/marvis_get_wallet`，签名头 + body `{}`，返回 `{total_tokens, used_tokens, frozen_tokens, avail_tokens, total_cost, status}`；额度按北京时间每天 0 点重置，响应不含重置时间，由插件推算。
