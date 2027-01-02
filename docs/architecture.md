# 架构

## 目标

一个可独立测试、可版本管理、可回滚的 magpie `marvis` provider 插件：入口薄，纯转换层无状态，外部协议与宿主适配边界清楚。

## 分层

```text
index.mjs
  └─ MarvisAuthPlugin(input, options) 仅装配
      ├─ src/magpie/config.mjs     config 钩子与模型表合并
      ├─ src/magpie/auth.mjs       auth 对象装配（methods/options/refresh/loader/usage）
      └─ src/magpie/models.mjs     provider.models 钩子
          ├─ src/marvis/           领域层：协议、模型目录、签票、登录、续期、额度
          ├─ src/pipeline/         纯转换层：请求归一、首行、错误映射、SSE/回显、图片
          └─ src/infra/            脱敏、错误与通用工具
```

## 单一事实源

`src/marvis/catalog.mjs` 是唯一模型目录：

- `MODELS` 定义槽位 `slot`、magpie 模型 ID `id`、显示名、上下文与能力；
- `staticModels()` 生成 `config` 钩子的 quick 形状（`modalities` 数组、`tool_call`、`attachment`）；
- `providerModels()` 生成 `provider.models` 的 OpenCode 形状（五键 `capabilities` 对象、`toolcall`、`api.id`）；
- 槽位/显示名/旧数字下标归一、不可用名单、假标签表与插件选项都在同一文件导出。

任何新增模型先改 `MODELS`，再补 `docs/model-catalog.md` 的指纹证据；不要在钩子里手写模型字段。

## 请求路径

1. `loader.mjs` 接住 magpie 传给 provider 的 `fetch`，只处理 `/chat/completions`、`/messages`、`/responses` 三类补全路径；其余请求原样放行。
2. 解析 JSON body（直通：不改请求内容）：
   - 记录 `wantsStream` 与 `requestedModel`（请求模型 ID 经 `canonicalModelId` 归一后，以 `DISPLAY_BY_SLOT` 映射回 magpie 模型 ID）；
   - `tools` 递归补 `type: "object"`；
   - 图片 part 归一为 OpenAI `image_url` + base64 data URI，拒绝 SSRF 与静默丢图；
   - `first_line_always` 模式替换 system 首行（默认关，直通时 system 原样）；
   - `chatAvailable(openid)` 非真（不是白号）时，请求改发 `/v1/messages`；body 超过 150KB 时丢掉最早历史。
3. 本地挡掉明确不可用模型（`kimi-k2.5`），返回 404，不发请求。
4. 每次尝试都重新调用 `llmHeaders()` 现签一张 uskey；缺私有动态库或哈希不匹配时返回 503 `header_unavailable`，不出网。
5. 合并调用方请求头时按小写判重，避免 UA 重复触发风控；body 变化时去掉 `content-length` 与 `content-encoding`。
6. 成功响应经过 `rewriteServedModelResponse` 做 `model` 回显；其它字段、流式增量与 `[DONE]` 原样透传（`tools` 是原生 `tool_calls`，不做文本桥接）。
7. 非 2xx 响应按错误分类映射：`5104002`（非白号）换内部槽位重发；`3000100` 改小输出预算重试一次；`402` / `3000001` → 429 `quota_exhausted`；400 `3000101` → 503；登录态失效 → 401；风控 `4100404` → 503 + 本地冷却；403 → `content_filtered`；其余透传。

## 响应模型回显规则

- 只认完全相等的两种值：
  - 已知假标签（`FAKE_SERVED_MODEL_LABELS`）→ 请求对应的 magpie 模型 ID；
  - TABLE 槽位名（`DISPLAY_BY_SLOT` 的 key）→ 该槽位自己的 magpie 模型 ID。
- 跨槽位返回会映射成对方槽位的显示模型 ID，不把它伪装成请求模型；其它值透传，让 magpie 的 swapped 检测暴露真实变化。
- SSE 用按行 TransformStream，跨 chunk 的半行先缓存，保留 LF/CRLF、空行与事件顺序，不整段缓冲。

## 状态与并发

- 登录过程的 `state -> 虚拟设备 guid` 用一次性 `createDeviceRegistry` 保存，不用模块级当前账号变量，避免多账号串号。
- 令牌续期用 `createRefreshLock` 按账号键合并并发，并短时回放成功结果；失败不缓存。
- uskey worker 常驻 Python 子进程，逐条 JSON-lines 请求，按 id 匹配响应，超时/退出会清理等待队列。
- 账号端点档位（`marvis-plus-endpoint.json`，由 `scripts/probe-endpoint.mjs` 探测、成功请求回写）决定请求打 `/v1/chat/completions`（chat 档）还是 `/v1/messages`（其余）。

## 宿主兼容不变量

- `index.mjs` 只导出一个函数 `MarvisAuthPlugin` 与一个普通对象 `_internal`；其它导出函数会被 magpie 当成多个插件工厂。
- `config.models` 未登录时就必须非空。
- `auth.methods.authorize()` 立即返回；等待用户的操作放在 `callback()`。
- `auth.refresh(auth, provider)` 第一个参数是账号对象，返回合并语义。
- `auth.usage(getAuth)`, `auth.loader(getAuth)` 接收 getter。
- credentials 只存 magpie 的 `plugin-auth.json`；仓库、错误消息、日志不包含明文 token。
