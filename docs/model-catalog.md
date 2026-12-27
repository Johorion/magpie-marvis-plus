# 模型目录与证据

模型目录的唯一代码来源是 `src/marvis/catalog.mjs` 的 `MODELS`。本文件记录每个条目的指纹证据与变更记录。

| magpie 模型 ID | 显示名 | 上游槽位 | 上下文 | 能力 | 指纹证据 |
|---|---|---|---|---|---|
| `deepseek-v4.1-flash-1214` | DeepSeek V4.1 Flash 1214 | `deepseek-v4-flash-official` | 1,000,000 | 推理 / 工具 / 图片，effort: low/high/max | 2026-12-27：Fingerprint 3/3 样本判 1214（`deepseek-v4.1-flash-1214`，p=0.9882） |
| `hy4-flash` | HY4-Flash | `hy3-preview-agent-real` | 1,000,000 | 推理 / 工具 | 2026-12-16：Fingerprint 插件 3/3 判 hy4-flash（p=0.9998） |
| `qwen3.8-27b` | Qwen 3.8 27B | `hunyuan-turbos-vision` | 32,000 | 图片 | 2026-12-16：Fingerprint 插件 3/3 判 qwen3.8-27b（p=0.748） |
| `deepseek-v4.1-flash-1017` | DeepSeek V4.1 Flash 1017 | `deepseek-v4.1-flash-official` | 1,000,000 | 推理 / 工具 / 图片，effort: low/high/max | 2026-12-27：Fingerprint 3/3 样本判 1017（`deepseek-v4.1-flash-1017`，p=0.9836） |
| `deepseek-v4-flash-0731` | DeepSeek V4 Flash 0731 | `deepseek-v4-flash-volcengine` | 1,000,000 | 推理 / 工具 | 2026-12-27：Fingerprint 3/3 样本判 0731（`deepseek-v4-flash-0731`，p=0.9981） |

## DeepSeek 槽位校正（2026-12-27）

- 原目录把 `deepseek-v4.1-flash-official` 标成 1214；2026-12-27 两轮 Fingerprint（每轮 3 个样本，全部完成）都判它是 `deepseek-v4.1-flash-1017`（p=0.9775 / 0.9510），`served` 字段回 `deepseek-v4.1-flash-external`。因此把该槽位连同新模型 id `deepseek-v4.1-flash-1017` 归为 1017。
- 真正的 1214 在隐藏槽位 `deepseek-v4-flash-official`：3/3 样本判 `deepseek-v4.1-flash-1214`（p=0.9882）。`deepseek-v4.1-flash-1214` 这个 magpie 模型 id 保持不变（兼容已有路由/组），只把 `slot` 改为 `deepseek-v4-flash-official`。
- `deepseek-v4-pro-official`、`deepseek-v4.1-flash-external`、`deepseek-v4-pro-external` 直连上游都回 `deepseek-v4.1-flash-external`（1017），在 `SLOT_ALIASES` 里归一到 `deepseek-v4.1-flash-official`；旧显示名 `deepseek-v4-pro-202606`、`deepseek-v4-1-flash-261017 (防降级)` 也归到同一槽位。
- `deepseek-v4-flash-volcengine` 是另一条可用的 DeepSeek 槽位，3/3 样本判 `deepseek-v4-flash-0731`（p=0.9981）。
- `deepseek-v4.1-flash-official`、`deepseek-v4-pro-official` 这类“pro”命名的槽位并不是 V4 Pro；指纹判为 1017。探测到的 200 槽位里没有真正的 V4 Pro。

## 响应 `model` 回显

- `deepseek-v4-flash-official`（1214）的响应体旧假标签是 `deepseek-v4-flash-202605`；2026-12-27 实测它回显自身槽位名 `deepseek-v4-flash-official`，按指纹结论实际是 1214。
- `deepseek-v4.1-flash-official`（1017）实测响应 `model` 回 `deepseek-v4.1-flash-external`；这个值不在槽位表里，原样透传，magpie 的 swapped 检测可见。
- `deepseek-v4-flash-volcengine`（0731）回显自身槽位名。
- 回显模块（`src/pipeline/echo-model.mjs`）同时映射已知假标签和 TABLE 槽位名；其它值原样透传，不掩盖真实换模型。
- 跨槽位返回会映射到对方槽位的显示模型 ID，magpie 的 swapped 检测仍会生效。

## 已移除 / 不可用

- `kimi-k2.5` 在本地不可用名单中，请求直接返回 404，不出网。
- 早期槽位 `deepseek-v4.1-flash-external`、`deepseek-v4-pro-external`、`deepseek-v4-pro-official` 仍可通，但都回 external（1017），归一到 `deepseek-v4.1-flash-official`，不单独占模型条目；`main-auto`/`app-auto`/`file-auto`/`computer-auto`/`browser-auto` 等 auto 槽位也未进入模型目录，仍可被 `mergeModels` 作自定义模型保留。旧路由若引用旧数字下标，仍可通过 `MODEL_ALIASES` 和 `LEGACY_DISPLAY_ALIASES` 归一（见 `catalog.mjs`）。

## 更新流程

1. 直接经上游探针或经 magpie 真链路确认响应体 `model` 与 `Marvis-Actual-Model` / `Marvis-Routed-Model` 响应头。
2. 用 Fingerprint 插件（`@magpie-community/page-fingerprint`）或模型实验室做指纹，记录样本数、p 值与日期。
3. 只改 `src/marvis/catalog.mjs` 的 `MODELS`（槽位名不动时只改 `id`/`label`/能力）。
4. 同步 `docs/model-catalog.md`、`CHANGELOG.md`，运行 `npm test` 与 `npm run check`。
5. 若改了 magpie 模型 ID：先核对路由组成员（`magpie group auto-deepseek-v4-1-flash`），确认没有悬空成员；路由组由用户在 magpie 管理，插件不自动改。
