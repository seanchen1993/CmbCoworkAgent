# ARM64 macOS 打包

支持 Apple Silicon（ARM64）和 macOS 13 及以上。Intel Mac / Universal 包尚未支持，内置 `resources/bin/darwin/rg` 为 ARM64 二进制。

## 构建与配置说明

Windows、Linux 与 macOS CI `uat` 配置均使用现有 `scripts/env-crypt.mjs` 和仓库 Secret `ENV_ENCRYPTION_KEY` 解密 `.env`，再执行 `npm run build`（在线更新服务地址、灰度清单和验收步骤见 [macOS 在线更新发布](macos-online-update.md)）。手动触发 macOS CI 时也可切换 `macos_configuration=smoke` 使用空 `.env` 进行离线冒烟。

Windows/Linux 的原生依赖重建、打包、上传和 `v*` tag 触发规则保持原样；macOS 增加 ARM64 原生依赖处理、DMG/便携 ZIP 打包、在线更新清单生成及包内运行检查。

## 本地构建

在 ARM64 Mac 上使用 Node.js 22 和 Xcode Command Line Tools，准备与其他平台一致的本地 `.env` 配置后执行：

```bash
npm ci --include=optional
npm run dist:mac
```

产物位于 `dist/`：

- `CMBDevClaw-<version>-macos-arm64.dmg`
- `CMBDevClaw-<version>-macos-arm64.zip`（包含完整 `.app`，保留执行权限）
- `mac-arm64/CMBDevClaw.app`

已有 `out/` 时可使用 `npm run package:mac` 只打包。默认采用 ad-hoc 签名，无需 Apple 开发者证书；首次打开时可能需要在“系统设置 → 隐私与安全性”中允许打开。

## GitHub Actions

在 **Build Electron App → Run workflow** 中选择当前分支，支持以下触发参数：

| 参数                          | 说明                                                               |
| ----------------------------- | ------------------------------------------------------------------ |
| `platform`                    | `all`（默认，全平台）、`windows-and-linux` 或 `macos-arm64`        |
| `macos_configuration`         | `uat`（默认，解密 `.env`）或 `smoke`（空 `.env` 离线冒烟）         |
| `sign_macos`                  | 是否执行 Developer ID Application 签名与 Apple 公证（默认 `false`） |
| `macos_recipient_certificate` | 可选：用于 CMS 加密交付产物的 PEM RSA 公钥证书                     |

macOS job 使用 `macos-26` ARM64 runner、Node.js 22 和完整 optional dependencies，并在依赖安装后校验 `package.json` 的 `electronVersion` 与已安装的 `electron` 一致、执行 macOS updater 回归和 `npm run test:packaging`。构建后挂载 DMG、提取并验证应用，再使用 `ditto --norsrc` 生成不包含 `__MACOSX` 资源分叉元数据的便携 ZIP 并校验 `CMB_MACOS_UPDATE_ZIP` 整包更新单测与解压包签名。Actions artifacts 分别上传 DMG、便携 ZIP 与 `-update.json` 更新清单片段（若配置接收方证书则交付 `.cms` 加密包）；推送 `v*` tag 会创建草稿 Release（手动 `workflow_dispatch` 仅上传 Actions artifacts，避免与 tag 发布竞争）。

## 可选的正式签名和公证

默认不需要 Apple Secrets。需要正式签名时，在手动触发勾选 `sign_macos=true` 并配置以下 Secrets：

| Secret                 | 内容                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------- |
| `CSC_LINK`             | Developer ID Application 证书 `.p12` 的 base64 内容或 electron-builder 支持的证书地址 |
| `CSC_KEY_PASSWORD`     | `.p12` 密码                                                                           |
| `APPLE_API_KEY_BASE64` | App Store Connect API `.p8` 密钥的 base64 内容                                        |
| `APPLE_API_KEY_ID`     | API Key ID                                                                            |
| `APPLE_API_ISSUER`     | Issuer ID                                                                             |

正式签名模式缺少凭据、公证未通过或签名验证失败时构建会失败。公证通过后，对 DMG 和从中提取的 `.app` 分别装订票据，再生成便携 ZIP。

## 验证范围

```bash
npm run test:packaging
npm run test:mac-package -- dist/mac-arm64/CMBDevClaw.app --bundle-only
```

打包回归检查覆盖 helper 权限修复、原生模块加载路径、缺失或错误架构产物失败，以及 Windows/Linux 打包后处理。CI 对 DMG 提取的应用始终执行 `--bundle-only` 校验，对解压后的便携 ZIP 在 `uat` 模式下执行 `--bundle-only`、在 `smoke` 模式下运行完整界面与终端检查：验证签名、ARM64 架构、可执行权限、`app.asar` 入口与设计资源/宠物资源完整性，并使用包内 Electron 实际执行 `ripgrep`、`out/main/code-exec-helper.js`（`node:vm`）、`sharp` WebP 编解码、`git-push-terminal-host.js`、`node-pty` 和 unpacked `pty-host.js`。

`scripts/smoke-macos-package.mjs` 是包内运行验证脚本，不是独立的构建环境。省略 `--bundle-only` 还可启动窗口，验证无 Mods 残留的 preload 接口（`threads`、`design` 与 `mods === false`）、本地回环在线更新下载及终端 IPC；该检查使用临时用户目录、代理配置和假的 Claude CLI。

macOS 的 PTY host（`pty-host.ts` / `git-push-terminal-host.ts`）从 `app.asar.unpacked` 启动时，通过 `createRequire` 从 `app.asar` 解析 `node-pty`，避免上游 helper 路径产生重复的 `.unpacked`。打包钩子在签名前修复 helper 与 `rg` 的执行权限。

包内检查保留当前分支的 `skills`、设计系统、设计模板和宠物资源（不包含已移除的 Mods）。当前主机上的验证不能替代最低 macOS 13 系统的实机兼容性验证。
