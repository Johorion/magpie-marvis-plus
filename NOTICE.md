# NOTICE

本仓库是面向 magpie 的腾讯 Marvis 供应商插件独立重写版，provider id 保持 `marvis`，兼容现有账号、模型 ID 和路由组。

## 参考来源

- 旧实现：`MYCF711/magpie-marvis`（MIT，安装基线 `8face4d`，其 LICENSE 文件版权行为模板占位符 `YOUR NAME`）。本仓库部分模块在其行为与实现基础上重构、清理并补充测试；遵循 MIT 许可并在此注明来源。
- 社区分支与公开讨论：`try2223/magpie-marvis-2api`、`pigman18/magpie-marvis` 等，仅参考协议行为。
- 本仓库不包含上游仓库中的个人配置、账号数据或凭据；所有真实账号标识与令牌均不入库。

## 私有资产

- `native/` 下的厂商 SDK 动态库随私人仓库保存，方便受邀成员一步安装；仅供私人使用，不得外传或在公开仓库分发。
- `native-manifest.json` 保存各动态库的 SHA-256，worker 启动前校验；校验失败会明确报错。
- 凭据与登录态只保存在 magpie 自己的配置目录，仓库和日志不保存明文凭据。

## 声明

本插件为非官方插件，与腾讯 Marvis 没有隶属或合作关系。上游协议随时可能变化，使用风险自负。
