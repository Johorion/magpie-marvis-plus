# 模型目录与证据

模型目录的唯一代码来源是 `src/marvis/catalog.mjs` 的 `MODELS`。本文件记录每个条目的指纹证据与变更记录。

| magpie 模型 ID | 显示名 | 上游槽位 | 上下文 | 能力 | 指纹证据 |
|---|---|---|---|---|---|
| `deepseek-v4.1-flash-1214` | DeepSeek V4.1 Flash 1214 | `deepseek-v4.1-flash-official` | 1,000,000 | 推理 / 工具 / 图片，effort: low/high/max | 2026-12-16：Fingerprint 插件 3/3 判 1214（p=0.9996）；模型实验室 3/3 判 1214（p=0.8875） |
| `hy4-flash` | HY4-Flash | `hy3-preview-agent-real` | 1,000,000 | 推理 / 工具 | 2026-12-16：Fingerprint 插件 3/3 判 hy4-flash（p=0.9998） |
| `qwen3.8-27b` | Qwen 3.8 27B | `hunyuan-turbos-vision` | 32,000 | 图片 | 2026-12-16：Fingerprint 插件 3/3 判 qwen3.8-27b（p=0.748） |

## 响应 `model` 回显

- `deepseek-v4.1-flash-official` 的响应体曾长期返回旧假标签 `deepseek-v4-flash-202605`；按指纹结论它实际是 1214。
- 2026-12-17 14:57 起上游响应体改为原样回槽位名 `deepseek-v4.1-flash-official`。
- 回显模块（`src/pipeline/echo-model.mjs`）同时映射已知假标签和 TABLE 槽位名；其它值原样透传，不掩盖真实换模型。
- 跨槽位返回会映射到对方槽位的显示模型 ID，magpie 的 swapped 检测仍会生效。

## 已移除 / 不可用

- `kimi-k2.5` 在本地不可用名单中，请求直接返回 404，不出网。
- 早期槽位 `deepseek-v4.1-flash-external`、`main-auto`、`deepseek-v4-1-flash-261017-antidowngrade` 等经指纹/实测为 1017 或旧快照，未进入新目录；旧路由若引用旧数字下标，仍可通过 `MODEL_ALIASES` 和 `LEGACY_DISPLAY_ALIASES` 归一（见 `catalog.mjs`）。

## 更新流程

1. 直接经上游探针或经 magpie 真链路确认响应体 `model` 与 `Marvis-Actual-Model` / `Marvis-Routed-Model` 响应头。
2. 用 Fingerprint 插件（`@magpie-community/page-fingerprint`）或模型实验室做指纹，记录样本数、p 值与日期。
3. 只改 `src/marvis/catalog.mjs` 的 `MODELS`（槽位名不动时只改 `id`/`label`/能力）。
4. 同步 `docs/model-catalog.md`、`CHANGELOG.md`，运行 `npm test` 与 `npm run check`。
5. 若改了 magpie 模型 ID：先核对路由组成员（`magpie group auto-deepseek-v4-1-flash`），确认没有悬空成员；路由组由用户在 magpie 管理，插件不自动改。
