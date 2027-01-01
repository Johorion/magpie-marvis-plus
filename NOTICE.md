# NOTICE

本仓库是面向 magpie 的腾讯 Marvis 供应商插件独立实现，provider id 保持 `marvis`，兼容现有账号、模型 ID 和路由组。

## 版权与署名

- 本仓库的代码、文档、脚本与打包配置由仓库所有者独立编写与维护，版权归 Johorion 所有（Copyright (c) 2026 Johorion），以 LICENSE 为准。
- 本仓库不包含任何个人配置、账号数据或凭据；所有真实账号标识与令牌均不入库。

## 私有资产

- `native/` 下的厂商 SDK 动态库随仓库保存，方便受邀成员一步安装；仅供私人使用，不得外传或在公开仓库分发。
- `native-manifest.json` 保存各动态库的 SHA-256，worker 启动前校验；校验失败会明确报错。
- 凭据与登录态只保存在 magpie 自己的配置目录，仓库和日志不保存明文凭据。

## 参考实现

- `src/marvis/qimei-*.mjs`（qimei36 申请协议编解码）与 `src/marvis/local-uskey.mjs`（uskey 本地签名）的算法参考了社区公开实现 MiraiHub（MIT, Copyright (c) 2026 HanHan666666）。

## 声明

本插件为非官方插件，与腾讯 Marvis 没有隶属或合作关系。上游协议随时可能变化，使用风险自负。
