# 运维手册

## 目录与资产

- 项目目录：`<plugin-dir>`（独立 git 仓库，`package.json` 包名 `magpie-marvis`）。
- 私有动态库：随私人仓库放在 `native/`（方便一步安装），`native-manifest.json` 保存 SHA-256；插件在 worker 启动前自动校验。仓库不得公开或外传。
- 登录态：只保存在 magpie 的 `plugin-auth.json`；仓库与备份不包含凭据、真票或账号隐私。
- 旧插件/旧版本：切换前在仓库外保留整目录备份，确认新版本稳定后再归档；删除备份前单独确认。

## 离线检查

```powershell
npm test
npm run check
npm run doctor
npm run accounts:check
```

- `npm test`：离线单元/契约测试，不访问网络，不读取真实凭据。
- `npm run doctor`：检查 Node、原生资产哈希、Python worker 签票、账号摘要与模型目录；只输出安全摘要。
- `npm run accounts:check`：只读输出账号数、guid 是否唯一、令牌与到期时间，不输出令牌、openid 或 guid 明文。

## 账号端点档位探测

```powershell
node scripts/probe-endpoint.mjs          # 逐账号探测并写 marvis-plus-endpoint.json
node scripts/probe-endpoint.mjs --json   # 机器可读
```

- 探测顺序：`/v1/chat/completions` 200 → `chat`（白号）；否则依次试 `/v1/messages` 的 `main-auto` / `observation-compress-model` / `qwen-memory-compression-int8`，200 → `messages`（半黑）；否则 `blocked`。
- loader 读 `<magpie config>/marvis-plus-endpoint.json`：只有 `chat` 档走 `/v1/chat/completions`，其余（含没记录的账号）走 `/v1/messages`；成功请求会把档位记回状态文件。
- 一切正常但某账号持续 403：先重跑探测看档位是否变了。

## 私有资产替换/校验

```powershell
pwsh -File scripts/install-native.ps1 -SourceDir <私有资产目录>
```

输出 `NATIVE_ASSETS_VERIFIED` 才算通过；缺文件或哈希不匹配会 exit 非 0。

## 真实链路烟测（低频率，人工）

1. 确认 magpie 网关与本地 3426 shim 在跑；不要直连 3425。
2. 发一条最小请求：

```powershell
node scripts/probe-live.mjs marvis/deepseek-v4.1-flash-1214
node scripts/probe-live.mjs marvis/deepseek-v4.1-flash-1214 stream
```

3. 期望：HTTP 200，`bodyModel` 指向 `marvis/deepseek-v4.1-flash-1214`；该 id 现在走槽位 `deepseek-v4-flash-official`（1214）；`usage.jsonl` 最新 marvis 记录 `provider=marvis`、`model=deepseek-v4.1-flash-1214`，`served` 以上游回显为准（该槽位当前回 `deepseek-v4-flash-official`；回其它值说明可能被换模型，先查 `docs/model-catalog.md`）。
4. 一次烟测只发 1–2 条小请求（`max_tokens: 1`），不要高频试探上游。
5. 真实链路验证前先记录改前 `usage.jsonl` 偏移/最后时间，避免把旧记录误当新结果。

## 多账号自检与请求节奏

两个账号同时启用、每账号两路并发，provider 总并发上限 4 路；第 3 个账号作为替补，由 magpie 网关在某个账号被限流时自动换上：

- `maxConcurrency: 2`（每个账号同时在途请求数）
- `maxAccounts: 2`（同时启用的账号数）
- 两个值在 `auth.mjs` 与 `package.json` 的 `magpie` 段保持一致；用户在 magpie 供应商设置里填的值优先。

节奏与冷却由同一插件实例的所有账号共用一条通道（上游按设备 + 出口 IP 关联）。环境变量（在插件加载时读取，改动后需要重载插件）：

| 环境变量 | 默认 | 作用 |
|---|---|---|
| `MARVIS_MIN_INTERVAL_MS` | `250` | 两次上游请求开始时间的最小间隔 |
| `MARVIS_MAX_IN_FLIGHT` | `4` | 通道同时在途请求上限（对应 2 账号 × 2 路） |
| `MARVIS_RISK_COOLDOWN_MS` | `60000` | 命中 `4100404` 风控后的首次本地冷却 |
| `MARVIS_RISK_COOLDOWN_MAX_MS` | `600000` | 连续命中时指数退避上限 |
| `MARVIS_RECOVERY_SUCCESSES` | `3` | 冷却后连续成功多少次恢复一路并发 |
| `MARVIS_CEILING_RECOVER_MS` | `600000` | 冷却后多久没有新的风控才开始回升并发上限 |
| `MARVIS_STREAK_RESET_MS` | `1800000` | 多久没有新的风控就重新计算连击 |

冷却期间插件本地直接返回 429 `risk_blocked` + `Retry-After`，所有账号的请求都不发往上游；冷却结束后的第一个请求作为试探，成功才继续恢复正常并发。同一波并发请求同时命中 `4100404` 只算一次，避免把 60 秒一路叠到 10 分钟；冷却后的第一个试探请求如果再次命中，才继续翻倍并减半在途并发上限。上游返回更长的 `Retry-After` 时按上游值延长（封顶 `MARVIS_RISK_COOLDOWN_MAX_MS`）。冷却不替代上游限制，出现持续 `4100404` 时停手等待。

## 重载与切换

magpie 插件按目录/包名加载；同一包名不能在 `plugins/node_modules/magpie-marvis` 并存。切换步骤：

1. 在仓库外备份旧插件目录（只复制文件，不删原目录）并记录 SHA-256；插件清单/配置只在仓库外备份，含凭据的文件不复制内容，只记录哈希。
2. 用 magpie 正常插件管理命令停用/移除旧插件，加载新插件（私人仓库 ref 或本地目录）；不要手工覆盖插件目录绕过 `magpie plugin`。
3. 核对：
   - `magpie plugin list` 显示 marvis 已登录；
   - `magpie provider models marvis` 显示 `1 exposed of 5` 且 `deepseek-v4.1-flash-1214` 为暴露模型；
   - `magpie group auto-deepseek-v4-1-flash` 中 marvis 成员被 served；
   - 上述低频率烟测通过。
4. 失败立即切回旧插件（`plugin off/on` 或按 magpie 管理命令恢复），不要在同一窗口重试付费请求。

## 故障矩阵

| 现象 | 先查 |
|---|---|
| 503 `header_unavailable` | `native-manifest.json` 哈希、`native/uskey_worker.py`、Python 路径（`MARVIS_PYTHON` 或常见安装目录） |
| 503 `risk_blocked` | 上游按设备/出口风控；本机已进入冷却，停手等待冷却与上游恢复，不要切号或立刻重试 |
| 429 `risk_blocked` | 本机冷却中（带 `Retry-After`），所有账号的请求都暂停；等冷却结束再试 |
| 401 `sign_in_expired` | magpie 账号是否需重新登录；续期接口 `/marvis_client_login/marvis_refresh_token` |
| 403 `content_filtered` | 账号档位（`node scripts/probe-endpoint.mjs`：黑号 / 半黑被拒）；system 首行与 `first_line_fallback` 开关 |
| Usage 显示 swapped | 响应体 `model` 是否出现未登记的新值；先用探针核对，再决定是否加入目录映射 |
| 404 `model_unavailable` | 模型槽位是否已下线；`kimi-k2.5` 被本地直接拦下属预期 |
| 面板 / 模型列表消失 | `plugin off/on` 后核对暴露模型与路由组；参考 magpie issue 中 provider 面板挂载行为 |

## 回滚原则

- 旧插件目录、旧补丁集在新版本稳定前不删除、不覆盖；备份放在仓库外。
- 回滚后重新核对 `magpie provider models marvis` 和最近一条 `usage.jsonl`；新版本期间产生的配置差异要记录，不悄悄改用户配置。
