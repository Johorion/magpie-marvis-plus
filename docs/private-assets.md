# 私有资产与安全边界

## 账号与凭据

- 任何账号凭据、access token、refresh token、Cookie、openid 映射或登录态导出都不进入仓库、日志或错误消息。
- 登录态只保存在 magpie 自己的插件凭据文件中；仓库只提供读取与刷新代码。

## 私有动态库

- 本仓库是私人仓库，`native/` 下的厂商 SDK 动态库随仓库一起保存，目的是让受邀成员 `magpie plugin add` 一步可用，不需要手工寻找依赖文件。
- `native-manifest.json` 记录每个动态库的 SHA-256；worker 启动前校验哈希，缺失或不匹配时给出明确错误。
- 这些动态库仅供私人使用，**不要把仓库公开或把 `native/` 外传**；若未来需要公开仓库，必须先删除 `native/` 下的二进制并改写加载/安装说明。
- `scripts/install-native.ps1` 保留作为替换/修复工具：从本机私有资产目录复制动态库并按清单校验。

## 日志脱敏

日志与错误消息不包含 access token、refresh token、Cookie、openid、UIN 或完整请求头；只允许保留状态码、错误码、模型 id、槽位名和经过截断的上游错误摘要。
