# ARM64 macOS 打包

支持 Apple Silicon（ARM64）和 macOS 12.0 及以上，对应 Electron 39.8.10 的最低系统版本。若旧版提示需要 macOS 13.0，请从重新构建的 DMG 或 ZIP 直接替换已安装的 `.app`。

## 构建与配置说明

Windows、Linux 与 macOS 的 CI 均使用 `scripts/env-crypt.mjs` 和仓库 Secret `ENV_ENCRYPTION_KEY` 解密 `.env`，再执行 `npm run build`。构建时嵌入应用的配置可由产物接收者读取。在线更新服务地址和灰度配置见 [macOS 在线更新发布](macos-online-update.md)。

## 本地构建

在 ARM64 Mac 上使用 Node.js 22 和 Xcode Command Line Tools，准备与其他平台一致的本地 `.env` 配置后执行：

```bash
npm ci --include=optional
npm --prefix apps/design-canvas ci --ignore-scripts --include=optional
npm run dist:mac
```

产物位于 `dist/`：

- `CMBDevClaw-<version>-macos-arm64.dmg`
- `CMBDevClaw-<version>-macos-arm64.zip`（electron-builder 生成的本地应用 ZIP，包含完整 `.app`）
- `mac-arm64/CMBDevClaw.app`

已有本次构建生成的 `out/` 时，可使用 `npm run package:mac` 只打包。Darwin 上的 `postinstall` 原生模块重建、本地 `package:mac` 和通用 `dist` 打包都会给子进程设置 `MACOSX_DEPLOYMENT_TARGET=12.0`。默认采用 ad-hoc 签名。系统可能要求在 macOS 12 的“系统偏好设置 → 安全性与隐私”中允许打开。

离线验证时复用已经安装的依赖及 Electron 和 electron-builder 缓存。清理旧版构建目录与当前版本的打包产物后重新构建。

```bash
version="$(node -p 'require("./package.json").version')"
artifact="dist/CMBDevClaw-$version-macos-arm64"
rm -rf -- out dist/mac-arm64
rm -f -- "$artifact.dmg" "$artifact.zip" "$artifact.dmg.blockmap" "$artifact.zip.blockmap"
env -u MACOSX_DEPLOYMENT_TARGET npm run dist:mac
```

## 内置 ripgrep

`resources/bin/darwin/rg` 来自 [ripgrep 15.1.0 的官方发布](https://github.com/BurntSushi/ripgrep/releases/tag/15.1.0)。该 ARM64 可执行文件的 Mach-O 最低版本为 11.0，静态链接 PCRE2 10.45，动态链接仅依赖 macOS 系统库。上游 `COPYING`、`LICENSE-MIT` 和 `UNLICENSE` 随包放在 `Contents/Resources/licenses/ripgrep/`。

| 文件 | SHA-256 |
| --- | --- |
| `ripgrep-15.1.0-aarch64-apple-darwin.tar.gz` | `378e973289176ca0c6054054ee7f631a065874a352bf43f0fa60ef079b6ba715` |
| 解包后的 `rg`（应用签名之前） | `4fdf1d8365af224bc70e3c1490d8461d859c37cc70e739a11e987af0215f3e94` |

## GitHub Actions

在 **Build Electron App → Run workflow** 中选择目标分支和唯一参数 `platform`。

| `platform` | 构建平台 |
| --- | --- |
| `windows-and-linux`（默认） | Windows 和 Linux |
| `macos-arm64` | ARM64 macOS |
| `all` | Windows、Linux 和 ARM64 macOS |

macOS job 使用 `macos-26` ARM64 runner、Node.js 22 和 `MACOSX_DEPLOYMENT_TARGET=12.0`。安装根目录和 `apps/design-canvas` 的依赖（含 optional dependencies）后，校验 `package.json` 的 `electronVersion` 与已安装的 `electron` 一致，并执行搜索、在线更新和 `npm run test:packaging` 回归。打包后挂载 DMG 并提取应用，使用 `ditto -c -k --norsrc --keepParent` 生成便携 ZIP，再执行 `CMB_MACOS_UPDATE_ZIP` 整包更新测试和解压包签名校验。

macOS CI 直接上传以下三个文件，`<signing>` 为 `adhoc` 或 `notarized`。

- `CMBDevClaw-<version>-macos-arm64-<signing>.dmg`
- `CMBDevClaw-<version>-macos-arm64-<signing>-portable.zip`
- `CMBDevClaw-<version>-macos-arm64-<signing>-update.json`

在线更新使用 CI 生成的便携 ZIP 和对应的 `-update.json`。手动构建通过 Actions artifacts 交付，每项可直接下载。推送 `v*` tag 会构建所有平台，macOS 的三个文件也会作为同名附件上传到草稿 Release。

## 可选的正式签名和公证

默认使用 ad-hoc 签名。正式签名和公证由仓库变量 `MACOS_SIGN_AND_NOTARIZE` 控制，手动构建和 `v*` tag 构建均使用此设置。在 **Settings → Secrets and variables → Actions → Variables** 将其设为 `true`，并配置以下 Secrets。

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

打包回归检查覆盖 helper 权限修复、原生模块加载路径、最低 macOS 版本和动态库链接，以及 Windows/Linux 打包后处理。CI 对 DMG 提取的应用和便携 ZIP 解压后的应用均执行签名验证和 `--bundle-only` 校验。包内校验检查 plist 的最低系统版本、ARM64 Mach-O 最低系统版本、链接路径、权限和资源完整性，使用精简环境运行内置 ripgrep，并用包内 Electron 验证 `code-exec-helper.js`、`sharp` WebP、Git PTY host、`node-pty` 和 unpacked `pty-host.js`。`--bundle-only` 可在有 Node.js 和项目验证依赖的 Monterey 上运行，无需 Xcode Command Line Tools。

`scripts/smoke-macos-package.mjs` 是包内运行验证脚本，不是独立的构建环境。省略 `--bundle-only` 还可启动窗口，验证无 Mods 残留的 preload 接口（`threads`、`design` 与 `mods === false`）、本地回环在线更新下载及终端 IPC；该检查使用临时用户目录、代理配置和假的 Claude CLI。

macOS 的 PTY host（`pty-host.ts` / `git-push-terminal-host.ts`）从 `app.asar.unpacked` 启动时，通过 `createRequire` 从 `app.asar` 解析 `node-pty`，避免上游 helper 路径产生重复的 `.unpacked`。打包钩子在签名前修复 helper 与 `rg` 的执行权限。

在未安装 Homebrew 和 Xcode Command Line Tools 的 Apple Silicon macOS 12.2.1 上，从最终 DMG 和 ZIP 分别安装，通过 Finder 或 `open -n` 启动，并验证窗口、搜索、终端、已公证的更新和回退。如有 macOS 12.0 设备，再验证最低系统版本。
