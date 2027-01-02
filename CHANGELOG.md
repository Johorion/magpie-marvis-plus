# Changelog

本文件记录 `magpie-marvis-plus` 的变化。格式参考 Keep a Changelog，版本号遵循语义化版本。

## 0.5.0 — 2027-01-02

**直通版 + 账号端点三档分流（对齐 marvis2api 0.6.x）**

- 上游现在按账号分档：白号 `/v1/chat/completions` 正常；半黑号 chat 被 `4100406` 拒但 `/v1/messages` 仍可用（模型受限）；黑号两个端点都不通。0.4.2 的兜底（文本桥接、Hello system、官方模板）对分档没用，本版改成直通。
- 删除文本桥接：`system` / `tools` / `messages` / `stream` 原样发给上游（只做模型槽位归一、工具 schema 补 `type: "object"`、图片输入归一）。工具调用恢复原生 `tool_calls`。
- 新增 `src/marvis/endpoint.mjs` 与 `scripts/probe-endpoint.mjs`：按账号探测端点档位（chat → `/v1/messages` 内部槽位 → blocked），写入 `marvis-plus-endpoint.json`；loader 按档位路由——只有 `chat` 档走 `/v1/chat/completions`，其余（含没探过的）自动改走 `/v1/messages`（同一套头、OpenAI 形状 body、tools 原生）。成功请求会把档位记回状态文件。
- 半黑号细节：`5104002` 时按 `main-auto` → `observation-compress-model` → `qwen-memory-compression-int8` 换槽重发；请求 >150KB 时丢掉最早历史（保留 system + 最近消息，且不留存以 tool 结果开头的片段）。
- 错误分流补充：`3000100` 上下文超限自动降 `max_tokens` / `max_completion_tokens`（减半，封顶 8192）重试一次；`402` / `3000001` → 429 `quota_exhausted`；400 `3000101` → 503 可重试。
- `CONTENT_FILTER_HINT` 改为按账号分档的说明。
- 测试更新：直通 / 端点分流 / 裁剪 / 降预算契约；354 条离线测试通过。

## 0.4.2 — 2027-01-02

### Fixed

- 上游 2027-01-01 起拒绝任何非空 `tools` 字段（`403 4100406`）：新增 `src/pipeline/text-bridge.mjs`。请求发送前删掉 `tools` / `tool_choice`，把工具清单、工具调用协议和调用方原 system 折进最前面一条 user 消息；历史里的 assistant `tool_calls` 与 `tool` 结果摊平成文本（工具调用块 / `<tool_result>`）。回包里的工具调用标记（标签包 JSON 与 DeepSeek DSML `invoke` 块）还原为标准 OpenAI `tool_calls`，非流式与 SSE 都支持。
- system 固定为 `Hello`：上游当天多次收紧 system 校验，最后只放行 `Hello` 或完整官方 prompt。`withOfficialSystem` 模板补丁不再使用，原 system 文本并入前置 user 消息。
- qimei36 改为每请求现申请：`freshQimei36()` 向 snowflake 现取一枚新值并现签 uskey（固定虚拟设备会先吃 `4100404`）；上游回 `4100404` 时换一枚新 qimei 重试一次，仍被拒才返回 `risk_blocked`。
- 首行改写（`first_line_always` / 403 兜底重试）不再改写 `Hello` system。

## 0.4.1 — 2027-01-01

### Fixed

- 上游现在要求 chat 请求的 `messages[0]` 是 `system` 角色且内容以官方 Marvis 模板（3,535 字）逐字开头：没有 system 的请求、或 system 不是官方模板开头的请求一律 `403 4100406 非法请求`。
- 新增 `src/pipeline/official-system.mjs`：把请求里的 system/developer 合并为一条放最前面、以官方模板开头（原始 system 文本接在模板后）；没有 system 时也补上模板。direct chat-completions 路径生效，legacy `/v1/messages` 桥不受影响。
- 0.3.5 的「system 转 user」不再使用（现在上游认的是官方模板开头的 system）。

## 0.4.0 — 2027-01-01

### Added

- 纯 JS 生成 qimei36（`src/marvis/qimei-*.mjs`）：无本机 SDK / 签票机时直接向 snowflake 申请一枚新 qimei36 并现签 uskey（504 字符），NAS / Linux / 容器无需 Windows、Python 或远程签票服务即可用。`MARVIS_LOCAL_QIMEI=0` 可关闭；测试环境不启用。
- 模型目录扩充到 9 个：新增 `hy4`、`main-auto`、`hunyuan-2.0-instruct-20251111`、`venus-vision-llm`。
- `scripts/probe-served.mjs`：逐账号 × 逐槽位探测上游实际返回的 model 快照，与目录期望不一致时退出码 2（`--json` 可机器读）。

### Changed

- `mintAvailable()` 在 qimei 纯 JS 可用时直接放行（不再要求原生 DLL / Python worker）。
- `qimei36Ready()` 从 env → 远程签票 → 本机 SDK → 纯 JS 现申请 依次取值。

## 0.3.6 — 2026-12-31

### Added

- Marvis 上游对单次请求只接受 ≤2 个工具（超出时返回 HTTP 403 `4100406`）：新增 `src/pipeline/tool-folding.mjs`，当 `tools.length > 2` 时折叠成单个 `marvis_call_tool`，其 description 带全部真实工具名、说明和参数 JSON schema；模型按 `{"name":"真工具名","arguments":{...}}` 调用。
- 回包在非流式 JSON 与流式 SSE 中逐帧还原为真实 `tool_calls`（保留 id、参数、usage 与 `[DONE]`；SSE 支持任意 chunk 切分与中文多字节边界）；请求历史里旧的 `tool_calls` 同步反向包装为 `marvis_call_tool`，tool 结果消息与 id 保持不变。
- 仅 Marvis 插件内生效：其它 provider 不经过这段代码；Marvis `tools.length <= 2` 的请求、历史与响应完全原样放行；指定 `tool_choice` 会重定向到折叠入口并约束到指定真实工具。

### Tests

- 新增 `tests/unit/tool-folding.test.mjs` 与 `tests/contract/tool-folding.test.mjs`，覆盖阈值、description/schema 完整性、历史包装、JSON/SSE 还原、坏参数回退、≤2 工具放行和 legacy `/v1/messages` 桥；全量离线测试与语法检查通过。
- 真实链路实测（本地 magpie 3425 → Marvis）：110 工具流式/非流式及 135 工具带历史 `tool_calls`、较大 schema（约 3.67 万 prompt tokens）均 HTTP 200，回包工具名与参数已还原为真实调用。

## 0.3.5 — 2026-12-30

### Fixed

- 修上游 2026-12-30 起的 403 `{"code":4100406,"msg":"非法请求"}`：Marvis 现在拒绝任何非空的 `system` / `developer` 消息（空 system 或纯 user 请求正常 200）。直连 `/v1/chat/completions` 的请求在发送前把这些消息的角色原地改成 `user`（位置与内容不变，空内容的直接丢掉），见 `src/pipeline/system-role.mjs`、`src/magpie/loader.mjs`；legacy `/v1/messages` 桥不受影响。
- `CONTENT_FILTER_HINT` 改为说明真实原因（不再写“system 首句命中内容指纹”）。

## 0.3.4 — 2026-12-27

### Fixed

- 按 2026-12-27 指纹校正 DeepSeek 模型目录：`deepseek-v4.1-flash-1214`（1214）的槽位改为 `deepseek-v4-flash-official`（3/3 样本，p=0.9882）；原槽位 `deepseek-v4.1-flash-official` 实测为 1017（两轮 p=0.9775 / 0.9510），新增模型 `deepseek-v4.1-flash-1017`；新增 `deepseek-v4-flash-0731` 对应槽位 `deepseek-v4-flash-volcengine`（3/3 样本，p=0.9981）。
- `SLOT_ALIASES` 把 `deepseek-v4-pro-official`、`deepseek-v4.1-flash-external`、`deepseek-v4-pro-external` 归到 1017 的槽位 `deepseek-v4.1-flash-official`；旧显示名 `deepseek-v4-pro-202606`、`deepseek-v4-1-flash-261017 (防降级)` 也归到同一槽位。`DEFAULT_MODEL` 改为 `deepseek-v4-flash-official`。
- 旧假标签 `deepseek-v4-flash-202605` 的登记槽位改为 `deepseek-v4-flash-official`；`ANTHROPIC_MESSAGES_SLOTS` 增补新 1214 槽位以保留 legacy bridge 测试覆盖。

## 0.3.3 — 2026-12-25

### Added

- macOS 原生指纹支持：新增 `native/macos/`（darwin 版 `beacon_napi.node`（sha16 19A0CE8F9A454E49）、`Frameworks/BeaconAPI_Base.framework` 与 `keys.json`）；`fingerprint.mjs` 在 process.platform === "darwin" 时从该目录加载 SDK，用 keys.json 的 appKey/版本初始化并读取真实 36 位 qimei36。Windows 仍走 `native/` 根目录四件套，完全不变。
- `fingerprint.mjs` 新增 qimei36Ready(timeoutMs=5000)：等待原生 SDK 异步算出 qimei36（Windows init 后首次可能为 null，macOS 同步返回值）；uskey.mjs 的本地签名前改为 await 它。未引入合成 qimei36 兜底（避免非真机指纹）。
- 协议字段保持线上实测值不变：MarvisExt.clientPlatform 仍为 Windows、osVersion 仍为 Windows-10-10.0.26200（macOS 上同样发送这组值，上游按此校验）。

### Notes

- 本轮 macOS 改动只完成了代码与资产适配，Windows 上无法真机验证 darwin 分支；需要在 Mac 上运行 `node scripts/doctor.mjs` 并实测一次请求确认。Windows 现有行为与此前实测 200 不变。
- 本次未引入：合成 qimei36 派生（deriveQimei36）、它的模型目录/显示名与登录实现（与本地 Plus 分支不同，按要求模型不改）。
## 0.3.2 — 2026-12-25

### Changed

- 模型网关协议升级到 0.4.x 新形状：`Ual-Access-MarvisExt` 字段顺序 `qimei36, osVersion, guid, uskey, nonce, reqScene(0), taskType(user), clientVersion(1.60.3800.870 Agent 版本), clientPlatform(Windows), clientPlatformVersion(1.60.3800.108), isIoa(false)`；`Ual-Access-Login-Type` 聊天恒为 `"6"`，新增 `Ual-Access-Requestid` 与 `X-Stainless-Retry-Count: 0`；qimei36 为真实 36 位 hex（本机 `beacon_napi.node` 单参数 `init(agentVersion)` + `getQimei()` 懒加载）。模型 ID/列表保持不变（`deepseek-v4.1-flash-1214`、`hy4-flash`、`qwen3.8-27b` 等）。
- 模型请求默认直连 `/v1/chat/completions`，不再走 Anthropic `/v1/messages` 桥；旧桥实现仅保留在 `MARVIS_LEGACY_MESSAGES_BRIDGE=1` 回归开关后。上游 `5104002` 的根因是旧请求形状，不是 DLL。
- `src/marvis/local-uskey.mjs` 引入纯 JS 本地 uskey 签名（504 字符并绑定本次 busInfo）；实测 node→python worker 签出的票只有 480 字符，会被上游以 `403 4100404` 风控拦截并触发冷却，因此模型请求优先纯 JS 504 字符票，worker/远程签票只作非 Windows 或本地缺少 qimei 时的后备。
- 原生签票四件套升级到官方 Marvis 客户端 `1.60.3800.108`（`beacon_napi.node` / `beacon_sdk.dll` / `beacon_wrapper.dll` / `qimei.dll`）；`native-manifest.json` 同步为新文件真实 SHA-256；`native/uskey_worker.py` 的 `APP_VER`、`src/marvis/catalog.mjs` 浏览器 UA 升到 `1.60.3800.108`（旧 worker 的 getter 扫描对新 wrapper 仍有效，getter `0x3e330`）。
- 远程签票服务（`uskey-server` / `sign-once` / `_uskey-hidden.vbs`）默认版本同步到 `1.60.3800.108`。实测 node 直接 spawn 子 node 时新旧 native 都只返回 480 字符残票，经 PowerShell 中转启动 `sign-once.mjs` 才得到 504 字符完整票；`uskey-server.mjs` 的 `signViaChild` 已按此调整，POST `/uskey` 返回 504 且 qimei36 非空。

### Fixed

- 上游 Marvis HTTP 500（`5104002`「服务端依赖RPC接口报错」）不再原样透出：`src/pipeline/error-map.mjs` 新增独立分类 `upstream_rpc`（不触发 `4100404` 风控冷却，401/403/404/风险码的既有优先级不变），返回可读错误并保留上游原始状态与响应体摘录。
- 对 Anthropic `/v1/messages` 桥接槽位的流式请求，遇到 `5104002` 时插件自动去掉 `stream`（同一份 system/tools/messages，不删内容、不伪造结果）并经请求门禁重发一次；非流式成功结果由 `openAiCompletionToSse` 转成真实 OpenAI SSE 分片（role/delta/finish_reason/usage/`[DONE]`），公开模型 ID 回显不变。同一 body 的宿主重试在 180 秒内直接走非流式，避免与宿主重试叠乘。
- 新增对应离线单测并同步新协议断言；全量 332 tests pass，`SYNTAX_OK 65 files`。真机验证经本地网关 `marvis/deepseek-v4.1-flash-1214` 非流式 200（约 1.26s）、流式 200（约 1.54s）。

## 0.3.1 — 2026-12-21

### Changed

- 合入原生签票修复（2026-12-21 构建）：更新 `native/beacon_wrapper.dll` 与 `native-manifest.json` 哈希；`native/uskey_worker.py` 的 `APP_VER` 升到 `1.60.3800.92`；`src/marvis/protocol.mjs` 的默认 `clientVersion` 同步为 `1.60.3800.92`；`src/marvis/catalog.mjs` 的浏览器 UA 同步升级。
- 合入 `/v1/messages` Anthropic 风格桥接：新增 `src/pipeline/anthropic.mjs`，`src/magpie/loader.mjs` 对 `deepseek-v4.1-flash-official` 槽位切到 Marvis Messages 端点并转换请求/响应；DeepSeek V4.1 Flash 1214 输出上限更新为 128000。
- 保留 Plus 版全部本地登录入口：QQ 授权、微信授权、从本机 Marvis 导入、QQ/微信粘贴回调地址；保留 `src/magpie/methods.mjs` 与 `src/marvis/desktop.mjs` 等实现。
- 保留 NAS / Linux 远程 uskey 签票（`MARVIS_USKEY_URL` / `MARVIS_USKEY_FORCE_REMOTE`）与远程 qimei36 记忆；`src/marvis/uskey.mjs`、`src/marvis/fingerprint.mjs`、`src/marvis/protocol.mjs` 的远程调用参数继续使用原账号 guid/openid/loginType。
- 增加修复版的 Anthropic 转换测试与新的 loader/model 断言；全量 323 tests pass，`SYNTAX_OK 64 files`。

## 0.3.0 — 2026-12-19

### Changed

- 更名为 `magpie-marvis-plus`，保留本地五种登录入口（QQ / 微信登录、从本机 Marvis 导入、QQ / 微信粘贴回调地址）；补回 `registry-entry.json` 供 magpie eggs 收录。
- 新增 NAS / Linux 远程 uskey 签票：Linux 下配置 `MARVIS_USKEY_URL` 时调用远程 Beacon 签署服务并缓存远程 `qimei36`，Windows 本机 Python worker 模式保持不变（`MARVIS_USKEY_FORCE_REMOTE=1` 可强制远程）。
- 多账号并发改为“2 个账号同时启用、每账号 2 路”（`maxAccounts: 2` / `maxConcurrency: 2`，总并发上限 4 路），第 3 个账号作为替补；某个账号被限流/冷却时网关自动换上来，回到以前 2 个账号的并发容量。
- 请求节奏与风控冷却改为自适应并发：共享通道默认 4 路（`MARVIS_MAX_IN_FLIGHT` 可调）；命中 `4100404` 后冷却并自动减半在途并发，之后按连续成功次数逐步恢复。冷却期间本地返回 429 `risk_blocked` + `Retry-After`，默认首次冷却从 30 秒改为 60 秒。
- 同一波并发请求同时命中 `4100404` 只计一次冷却，不再瞬间把冷却叠到 10 分钟；冷却后的第一个试探请求再次命中才继续翻倍。
- 流式响应在响应体读完、取消或出错时才释放并发槽位，避免长回答被提前当成已结束。

### Fixed
- 风控冷却排队放大：冷却开始时仍在请求队列里等待的请求会在轮到它时立刻返回 429 `risk_blocked` + `Retry-After`，不再先按 250ms 间隔逐个等完（现场日志里出现过向上游风控事件后仍排队 3.9 秒才返回本地响应）；签票完成后、真正出站前再检查一次冷却，避免冷却窗口内漏出上游请求。
- 上游 `Retry-After`（秒数、小数或 HTTP 日期）现在会参与本机冷却：比默认退避更长时按上游值延长，仍受 `MARVIS_RISK_COOLDOWN_MAX_MS` 封顶；更短时不会缩短原有退避。
- 403 首行兜底重试若遇到 `4100404` 风控，返回 503 `risk_blocked` 并开启冷却（之前会被误报为 403 `content_filtered`，冷却也不会开启）；重试遇到登录态失效返回 401 `sign_in_expired`；重试成功会清零风控连击。
- 风控文案不再同时写「宿主重试一次就过」和「本机冷却 N 秒」，改为说明冷却结束后的下一次请求一般能过。

### Added
- 独立插件项目骨架、文档与离线测试体系。

## 0.1.3 — 2026-12-17

### Changed
- 面板体验打磨：首行文本面板补充「恢复默认」按钮、保存防重复提交、状态分区与聚焦/禁用样式，说明文案同时解释 `first_line_fallback` 与 `first_line_always` 两个开关。
- 新增 `npm run doctor`（`scripts/doctor.mjs`）：一次检查 Node 版本、原生资产哈希、Python worker 签票、账号状态与模型目录；只输出安全摘要。
- 新增 `docs/FAQ.md`，补充常见问题与操作建议；README、运维手册与决策记录改为通用安装/使用说明，不包含个人账号、本机路径或备份路径。
- 仓库清理：移除历史变更记录中的真实账号昵称与本机绝对路径，方便发布到私人仓库。

### Verification
- 2026-12-17 离线验收：`npm test` 297 tests / 297 pass；`npm run check` `SYNTAX_OK 62 files`；`npm run doctor` 返回 `ok: true`（原生资产哈希、Python worker 签票、3 个账号独立 guid 均通过）；工作区文本扫描无个人昵称、本机绝对路径或真实凭据。
- 发布前把历史重整为干净的单提交，并核对全部提交内容无私人账号昵称、本机路径、令牌或真票；`native/` 仅含厂商 SDK 与 worker 脚本，不含账号登录态。

## 0.1.2 — 2026-12-17

### Added
- 多账号保护：`src/marvis/request-gate.mjs` 提供设备级请求间隔（默认 250ms，可用 `MARVIS_MIN_INTERVAL_MS` 调整）与 `4100404` 风控本地冷却（默认 30s，指数退避上限 10 分钟，可用 `MARVIS_RISK_COOLDOWN_MS` / `MARVIS_RISK_COOLDOWN_MAX_MS` 调整）；冷却期间所有账号本地返回 503 `risk_blocked` + `Retry-After`，避免宿主重试/换号扩大风控。
- 多账号自检命令 `npm run accounts:check`（`scripts/check-accounts.mjs`）：只读检查账号数、独立 guid、令牌与到期时间，不输出敏感字段。
- 测试新增 `request-gate.test.mjs` 与 `multi-account.test.mjs`：三账号并发时各自携带独立 openid/guid/loginType/url originOpenID 与 fresh uskey；单号 401 不影响其它账号；风控冷却跨账号生效；登录授权生成不同虚拟 guid。共 297 tests / 297 pass；`npm run check` `SYNTAX_OK 60 files`。

## 0.1.1 — 2026-12-17

### Fixed
- 浏览器登录结束后窗口不自动关闭：`src/marvis/browser.mjs` 在 CDP 连接关闭前发送 `Browser.close` 让浏览器正常退出，再等待退出、必要时只终止本插件拉起的进程树，并重试删除临时 profile；新增 `scripts/verify-browser-cleanup.mjs` 本地自检（超时与拦截成功两条路径，使用回环页面，无外网请求）。
- 同时核对新登录账号：`plugin-auth.json` 中新增 QQ 账号具备 access/refresh 令牌与约 30 天有效期；重载插件后真实请求 `provider=marvis`、`served=deepseek-v4.1-flash-1214`、status 200。

## 0.1.0 — 2026-12-17

首版。按独立工程重新组织：

- 入口 `index.mjs` 只做装配，导出唯一插件函数与 `_internal`。
- `src/marvis/catalog.mjs` 作为模型、槽位、别名、选项的唯一事实源。
- `src/marvis/`：QQ / 微信 OAuth、虚拟设备 guid、本机 Marvis 导入、手动粘贴回调、令牌续期串行锁、钱包额度、协议头与 `/v3/*` 签名。
- `src/marvis/uskey.mjs`：本地 Python worker 签票；启动前按 `native-manifest.json` 校验动态库 SHA-256，缺失或不匹配返回明确错误，不退回随机 uskey。
- `src/pipeline/`：工具 schema 归一、图片输入归一与 SSRF 拦截、system 首行处理、错误分类、JSON/SSE 响应 `model` 回显（旧假标签与槽位名两种形态）。
- 保留三条模型：`deepseek-v4.1-flash-1214`、`hy4-flash`、`qwen3.8-27b`；旧数字下标与显示名别名兼容。
- README 按私人插件仓库体例编写，新增架构、上游契约、模型目录、运维手册与决策记录文档；旧的本地补丁记录不再作为活动插件维护。

### Verification

- 2026-12-17 离线验收：`npm test` 288 tests / 288 pass（0 fail）；`npm run check` `SYNTAX_OK 55 files`。所有网络与签票在测试中离线 mock；实际 Python worker 的 ping/签票和本机 DLL 清单由主会话与单测分别验证。
- 独审后修复：补齐 IPv6 IPv4-compatible / NAT64 / 6to4 等 SSRF 拦截与混合 DNS 私网拒绝；uskey 首次 ping 改为 single-flight 且失败不缓存可重试；Python 探测修复 `py.exe`、缺 Python 时给出明确错误；重写/透传响应剥离 `content-encoding`；钱包 `total_tokens <= 0` 等异常返回错误空窗口；面板兜底句对齐；登录/续期错误摘要脱敏；补 uskey / browser / panel / 图片 / 钱包 / 内容编码测试并移除源码正则假测试。
- 2026-12-17 真机切换验收：移除旧插件规格后以本地插件目录安装新插件；`plugin list` 显示 `marvis (腾讯 Marvis TENCENT, 3 models)` 已登录；`provider models marvis` 为 `1 exposed of 3`，暴露 `marvis/deepseek-v4.1-flash-1214`；`group auto-deepseek-v4.1-flash` 第 1 位 marvis 成员被 served。
- 2026-12-17 真实链路：经 3426 同步探针 `marvis/deepseek-v4.1-flash-1214` 返回 200，`usage.jsonl` 记录 `provider=marvis`、`served=deepseek-v4.1-flash-1214`；同期 Claude Desktop 真实流式请求同为 200 / served `deepseek-v4.1-flash-1214`。浏览器 CDP 登录与桌面客户端内存导入未在本次切换中重新走真实流程，标记未验证。
- 旧插件完整备份保留在仓库外的本地备份目录（不随仓库提交）。
