# macOS 在线更新发布

macOS 客户端复用现有更新服务和界面。应用启动后检查更新，下载并校验完整 ZIP，用户点击
“立即重启”后替换整个 `.app`。补丁版本同样使用完整应用，保留新版本的签名和公证。
[Apple 应用签名与更新说明](https://developer.apple.com/documentation/security/updating-mac-software)

发布的 ARM64 应用支持 Apple Silicon macOS 12.0 及以上。若旧版提示需要 macOS 13.0，请直接从新版 DMG 或便携 ZIP 安装应用，再使用应用内更新。

## Actions 构建

在 **Build Electron App** 工作流选择 `platform=macos-arm64`，从目标分支构建。
CI 使用 `ENV_ENCRYPTION_KEY` 解密 `.env` 后构建，其中 `VITE_UPDATE_SERVER_URL` 应指向现有更新服务。
面向用户分发时，将仓库变量 `MACOS_SIGN_AND_NOTARIZE` 设置为 `true`，启用 Developer ID Application 签名和 Apple 公证。此设置适用于手动构建和 `v*` tag 构建。
从构建产物取得包含完整 `CMBDevClaw.app` 的便携 ZIP 和对应 `-update.json` 清单片段。
文件名包含版本和 `notarized` 或 `adhoc` 签名状态。

签名配置使用 `CSC_LINK`（包含证书和私钥的 `.p12` 的 Base64）和 `CSC_KEY_PASSWORD`。
公证使用同一 Apple 团队的 `APPLE_API_KEY_BASE64`、`APPLE_API_KEY_ID` 和 `APPLE_API_ISSUER`。
工作流提交已签名的 DMG 进行公证。通过后为 DMG 和从中提取的 `.app` 分别装订票据，再用该 `.app` 生成最终便携 ZIP。
[Apple 公证和 ZIP 分发流程](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)

## 更新服务清单

客户端通过以下接口读取清单和下载 ZIP，响应体是相应文件的原始内容。

```text
POST {VITE_UPDATE_SERVER_URL}/download?file=cmbdevclaw-latest.json
POST {VITE_UPDATE_SERVER_URL}/download?file=CMBDevClaw-1.6.1-macos-arm64-notarized-portable.zip
```

共享清单保留 Windows/UOS 的 `asar`、`full`、`platforms` 和灰度字段，加入对应 Mac 平台条目。
Actions 的 `-update.json` 已包含最终 ZIP 的文件名、SHA256、字节数和版本，发布时将其 `platforms`
条目合并到现有完整清单。下面给出 Mac 平台的最小示例。

```json
{
  "version": "1.6.1",
  "minVersion": "1.6.0",
  "releaseNotes": "macOS 在线更新",
  "mandatory": false,
  "platforms": {
    "darwin-arm64": {
      "full": {
        "version": "1.6.1",
        "arch": "arm64",
        "file": "CMBDevClaw-1.6.1-macos-arm64-notarized-portable.zip",
        "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "size": 400000000
      }
    }
  }
}
```

Apple Silicon 使用 `darwin-arm64`，Intel 使用 `darwin-x64`。`full.version` 省略时继承通道的
`version`，填写时须与之相等。安装或回退前会校验 `.app` 的版本、CPU 架构和当前系统能否满足 plist 及 Mach-O 声明的最低 macOS 版本。正式签名的包须通过 macOS 自带的 Gatekeeper 公证评估，并满足签名身份要求。
已有 `platforms.darwin` 可继续使用，在其 `full` 中声明 `arch` 为 `arm64`、`x64` 或 `universal`。
通道缺少匹配的 Mac 完整包时，客户端会报出缺包错误。

Mac 灰度包放在 `staging.platforms["darwin-arm64"].full`。其 `version` 对应 `staging.version`，
灰度人数、白名单、过期时间和安装前复核继续沿用既有机制。灰度缺少匹配 Mac 包时会尝试稳定通道。

## 发布与验证

1. 将 CI 交付的 `-portable.zip` 按原文件名直接上传到更新服务，验证下载内容与对应 `-update.json` 中的 SHA-256 和字节数一致。
2. 将 `-update.json` 中的 `platforms["darwin-arm64"]` 条目合并到完整清单的稳定或灰度平台配置，再上传 `cmbdevclaw-latest.json`。
3. 在已安装旧版本的 Mac 上点击“检查更新”，确认目标版本、下载大小和更新说明。
4. 下载完成后点击“立即重启”，验证版本、工作区、终端和登录数据，并检查更新日志。
5. 在未安装 Xcode Command Line Tools 的 Apple Silicon macOS 12.2.1 上，使用已公证的包验证整包更新和回退。

首次分发须安装包含 Mac 更新器的完整 `.app`。之后可沿用在线“检查 → 下载 → 重启”流程。
从用户可写的位置启动应用，例如 `~/Applications`。首次使用时，在 Finder 中把 `.app`
从下载目录或 DMG 拖到该目录，再双击启动。如果更新提示“请将应用移至应用程序文件夹”，
先退出应用，完成上述移动后从新位置重开，再点击“检查更新”。
升级会保留应用外的数据目录，并保留完整旧 `.app` 供启动自检和回退。

测试时可使用 `~/.cmbcoworkagent/update-channel.json` 指向
`cmbdevclaw-latest.selftest.json`，按[自测通道说明](updater-selftest-channel.md)执行。
Mac 自测清单同样使用上述 `platforms`，可以复用相同 `POST /download?file=...` 测试服务。
