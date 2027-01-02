# 常见问题（FAQ）

## 安装后怎么确认装好了？

```powershell
npm run doctor
```

`ok: true` 说明 Node 版本、原生动态库哈希、Python worker 签票、账号与模型目录都正常。也可以在 magpie 里查看 `marvis` 是否有 9 个模型、已登录。

## 请求被 403 了 / 有的账号被拒怎么办？（账号端点三档）

2027-01-02 起上游按账号分档放行，同一个请求有的账号正常、有的被拒：

- **白号**：`/v1/chat/completions` 可用，所有模型 + 原生 `tools`；
- **半黑号**：chat 被 `4100406` 拒，但 `/v1/messages` 可用（模型受限，只剩 `main-auto` 等内部槽位）；
- **黑号**：两个端点都不通，只能换号。

插件用 `node scripts/probe-endpoint.mjs` 探测每个账号的档位，写入 `<magpie config>/marvis-plus-endpoint.json`；
loader 只有 `chat` 档走 `/v1/chat/completions`，其余（含没探过的）自动改走 `/v1/messages`（同一套头、OpenAI 形状 body、tools 原生）。
需要时重跑探测脚本即可刷新档位；成功的请求也会自动把档位回写进状态文件。

## 浏览器登录窗口会自己关掉吗？

会。登录成功后插件先请求浏览器正常关闭，等待退出后兜底结束自己拉起的进程树，并清理临时 profile；可用 `node scripts/verify-browser-cleanup.mjs` 本地自检（只访问本机回环页面）。

如果仍看到残留窗口，先关闭它，再用 `npm run doctor` 和日志把现象反馈出来；不要用高频登录去重试。

## 多账号怎么工作？会不会互相顶掉？

- QQ / 微信 OAuth 登录会为每个账号生成独立 32 位虚拟设备 `guid`，token 绑定各自 `guid`，多账号可以并存，不会因为新号登录把旧号顶掉。
- 从本机 Marvis 导入的账号沿用客户端真实设备 `guid`。
- 续期锁按账号隔离；单号 401/403 只影响该次请求，不会写坏其它账号。
- `npm run accounts:check` 可检查账号数、guid 唯一性与到期时间，不输出任何令牌、openid 或 guid 明文。

## 多个账号同时用会不会有风控风险？

非官方插件无法保证上游永不风控；上游按设备指纹、登录态与出口 IP 关联判断，同一设备上的多个账号可能被一起限制。插件已做可控的保护：

- 每号独立虚拟设备标识，不共用设备 `guid`；
- 同时最多启用 2 个账号、每账号最多 2 路并发（`maxAccounts: 2` / `maxConcurrency: 2`，总并发上限 4 路），第 3 个账号作为替补；以上可在供应商设置里覆盖；
- 所有账号共用一条请求通道：最小请求间隔默认 250ms（`MARVIS_MIN_INTERVAL_MS`），在途请求上限默认 4 路（`MARVIS_MAX_IN_FLIGHT`）；
- 命中 `4100404` 后本机冷却：默认 60 秒起指数退避，最长 10 分钟；冷却期间所有账号的请求都在本地拦截并返回 429 `risk_blocked` + `Retry-After`，不发上游；同一波并发请求只算一次，不会瞬间把冷却叠到上限；冷却后并发上限自动减半，连续成功后再逐步恢复。

使用上建议：不要短时间连续加很多号，不要高并发压测或频繁来回切号，出现持续 `4100404` 时停手等待；同一账号不要同时在官方客户端和插件里登录（refresh token 成对轮换会互相顶掉）。

## 为什么 Usage 里有时显示「换成了别的模型」？

- 先看 `usage.jsonl` 的 `model` 与 `served` 是否一致；
- 插件会把已知假标签（`deepseek-v4-flash-202605`）和 TABLE 槽位名（例如 `deepseek-v4-flash-official` → `deepseek-v4.1-flash-1214`、`deepseek-v4.1-flash-official` → `deepseek-v4.1-flash-1017`）回显成 magpie 列表模型 ID；
- 其它值原样透传，用来暴露真实换模型。发现未登记的新 `model` 时先用 `scripts/probe-live.mjs` 核对，再决定是否更新模型目录与指纹证据。

## 额度什么时候重置？用完了会怎样？

令牌额度按账号、按北京时间每天 0 点重置（由插件推算 `resetsAt`）。额度按账号独立，不共享；读取失败时 usage 返回带 `error` 的空窗口，不影响其它功能。额度耗尽时按上游返回处理，不要用高频请求冲额度。

## 面板「恢复默认」和保存有什么区别？

点「恢复默认」只清空输入框，提示使用内置兜底句；点「保存」才会写入插件选项并立即在下一个请求生效。具体是否改写由供应商卡片里的两个开关决定：`first_line_fallback`（被 403 拒绝时兜底重试，默认开）与 `first_line_always`（每个请求都改写，默认关）。

## 私有动态库/更新与隐私

- 仓库是私有的，`native/` 内的厂商 SDK 动态库仅供私人使用，不得公开或外传；若未来公开，必须先移除二进制。
- 账号凭据、access/refresh token、uskey 真票只保存在本机 magpie 配置目录，不进入仓库、测试或日志。
- 更新插件前备份旧插件目录；`npm run doctor` 会核对 `native-manifest.json` 的 SHA-256，避免旧/坏二进制混用。
