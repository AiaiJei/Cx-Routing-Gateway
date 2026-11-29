# Cx-Routing Gateway 1.1.16 Desktop 2.0 本地测试版

- 测试版本：1.1.16（从 1.1.15 递增一次）。
- 桌面目录：`C:\Users\20142\Desktop\Cx-Routing Gateway Desktop 2.0 Test 1.1.16\`。
- x64 Portable：`Cx-Routing Gateway Portable 1.1.16.exe`。
- Portable 大小：115,099,883 bytes。
- SHA-256：`15E8EEA031AD8BCE870CD0C8619B4DF5B79F0408CA44CC0D9F300EC8BF653D00`。
- 包未签名；未生成 Setup 安装器，不是 GitHub Release。
- Desktop 目录含 Portable、独立启动器、README、清单和保留基线；未包含用户配置或凭证。

## 验证

- Settings 版本测试：14/14 PASS。
- 发布清单测试：3/3 PASS。
- Desktop 全量测试：374/374 PASS。
- Runtime 全量测试：531/531 PASS。
- TypeScript/Vite 构建、解包程序版本检查、发布文件与 SHA-256 清单：PASS。
- 已从 Desktop 副本运行隔离 Portable 烟测：Local Control 与 Gateway 健康；烟测临时 userData/CODEX_HOME 和随机端口，结束后清理临时配置并关闭本次启动的进程。

## 保留情况

- 桌面现有 1.1.15 Portable 的 SHA-256 前后均为 `8F353978C21F6A33EE4048461B2351C95837CA13970540B234AE4F932092CC1A`。
- 创建前新测试目录不存在；旧包未覆盖，未发现产品进程。
- 未枚举、读取、复制或修改已有 Gateway 数据、凭证、密钥和 Codex 配置；桌面测试目录启动器首次运行后只会在自身目录创建隔离的 `isolated-user-data` 和 `isolated-codex-home`。
- 未调用真实上游/Provider；真实配置和 Owner 功能验收为 `NOT_RUN`。