# 文件运行时制备与签名

Windows x64、Linux x64、macOS arm64 分别在对应平台运行 `npm run bundle:file-runtime`。该命令按 `scripts/file-runtime-python.cjs` 固定的发行版和 SHA256 校验独立 CPython，使用它自带的 pip 按 `b.txt` 和 `c.txt` 校验公开 wheel，离线安装并逐个检查模块版本和来源。B 位于 `stage/`，C 位于 `stage/extra/`。应用仅在请求 C 时将它复制到独立的执行目录并加入 Python 搜索路径。

macOS arm64 的依赖按 macOS 12 选择。为兼容该系统，pypdfium2 单独锁定 5.11.0，哈希保存在 `darwin-arm64.txt` 中。Windows 和 Linux 使用 5.13.0。

Linux x64 的 wheel 选择上限为 manylinux 2.28。DEB 和免安装版都内置 bubblewrap 0.13.1、libcap 2.78 和 libseccomp 2.6.2。系统需要 glibc 2.28 及以上、libstdc++6、zlib1g、可执行的临时目录和可用的非特权用户命名空间。运行时沿用附件按需读取开关 `CMB_ATTACHMENT_ON_DEMAND=1`。

部分系统还会通过 AppArmor 限制内置程序创建隔离环境。客户端尊重系统策略，遇到限制会停止本轮文件执行。GitHub 托管的 Linux 测试机先用内置程序探测，必要时仅为测试私有目录中的沙箱启动器临时配置用户命名空间，测试退出时卸载。客户端不安装该规则。

`linux-x64.zip` 只在 Linux 制备时解包。归档中的 `notices` 目录按组件包含 conda-forge Linux x86_64 包地址、SHA-256、选取的文件名、许可、构建配方及对应源码。升级时按各组件的 `ORIGIN.txt` 核对输入，将实际二进制文件按记录的目标名存放，保留 bwrap 的相对库搜索路径。更新来源和许可后重新打包，在 `scripts/file-sandbox-linux.cjs` 更新整个归档的 SHA-256。运行库签名覆盖所有文件。执行前校验独立副本，仅赋予启动器和解释器执行权限。系统沙箱版本不参与选择。

## Windows 文件沙箱

Windows x64 在制备运行库时用 .NET Framework 的 C# 编译器生成 `file-sandbox/sandbox.exe`，纳入 B 的签名清单。开发缓存随启动程序源码变化失效。跨平台打包使用已制备并签名的 Windows 运行库。打包时校验运行库和主进程内置的启动程序摘要。增量更新沿用运行库摘要匹配，摘要不符需完整更新。请完整解压，保持启动程序目录只含此文件。

文件处理时直接运行内置程序设置权限、启动受限进程，客户机仍需支持 Windows 隔离机制和 .NET Framework 运行时，无需运行 PowerShell 或 C# 编译器。每次调用前检查启动器、运行库签名和只读快照。任务目录、沙箱身份和解释器进程每次独立。错误提示只包含已知阶段和允许显示的系统码。

## 会话间复用

同一客户端最多同时处理两个获授权的文件任务，其余按顺序排队。更新必须等所有任务释放运行环境。B 和 B+C 分别保留只读快照。同档任务使用相同安装路径和签名版本时，共享正在进行的准备或检查，取消一个任务不影响其他使用者。

首次使用时复制并校验运行库。后续检查目录和文件属性，目录稳定时复用文件清单，文件有变化或时间戳不可靠时重新计算哈希。手工文件任务仍单独检查安装目录。快照失效后由最后一位使用者释放，客户端重启后重新准备。

## 本地开发

按项目要求安装 Node 依赖后直接运行 `npm run dev`。首次启动会下载并校验本机平台的 CPython 和 B、C 依赖，使用临时密钥签名，成功后发布到项目下的 `.dev-runtime/`。开发缓存独立于正式制品，无需本机 Python 或发布密钥。再次启动先验证签名和文件哈希，校验通过后复用。平台、锁文件或制备脚本变化时自动生成新缓存。若校验失败，按报错移走对应缓存目录再启动。

开发版和安装版共用桌面启动入口，默认启用 `CMB_ATTACHMENT_ON_DEMAND=1`，无需配置环境变量。若显式设为 0、禁用桌面附件或使用 Windows 只读模式，则文件编程仍不可用。开发和发布共用模型权限、沙箱和审批。C 在模型请求对应库时按需加载。

普通会话、项目和功能会话以及本机 Bot 私聊、群聊、用户接管的任务共用模型能力判断。Bot 从本任务可用的投递记录中读取文档，执行前再次核对接收者、文件及授权。恢复检查点不增加可访问的文件。

接入工具调用接口的可用 HTTP 和 HTTPS 模型默认允许文件编程，返回文字结果，无需单独设置。模型不支持工具调用时，在自定义模型的“文档工具”中选择“不启用”，或在模型目录中声明 `documentTools: "none"`。HTTP 不加密传输，请仅使用可信网络。带账号密码、查询参数或片段的地址仍使用兼容路径，长文档可能需要指定关键词。切换协议不会覆盖显式关闭设置。只读模式或运行环境不可用时，文字工具路径改为按额度发送正文。独立的图片查看能力仍按原权限处理。

只有支持图片输入且声明工具回图能力的模型才返回工具图片，已验证的官方 DeepSeek V4 Flash 接口沿用原有自动识别。附件选区、只读模式和运行授权限制仍生效。

### Windows 打包验证

在项目根目录运行以下 PowerShell 命令，使用打包后的应用和本机模拟模型验证附件投递、工具调用及导出。测试使用独立配置目录，不传入按需开关。可对第一条脚本追加 `--project` 或 `--feature`，第二条验证普通会话的混合附件和容量不足重试。其余脚本分别验证 Bot 私聊及群聊文件编程、投递、转交与追问。测试需要可用的 OpenSSL 命令。

```powershell
$env:CHAT_ATTACHMENT_PACKAGED_EXECUTABLE = (Resolve-Path 'dist/win-unpacked/CMBDevClaw.exe').Path
node tests/support/file-program-flow.mjs --yolo --xlsx
node tests/support/desktop-program-flow.mjs --mixed
node tests/support/bot-program-flow.mjs
node tests/support/bot-program-flow.mjs --group
node tests/chat-attachment-e2e.spec.mjs --bot-matrix
node tests/chat-attachment-e2e.spec.mjs --bot-demand
node tests/chat-attachment-e2e.spec.mjs --bot-demand --bot-context
```

## 开发分支手动构建

在 GitHub Actions 的 Build Electron App 选择 `codex/*` 分支并手动运行。每个平台在内存中生成临时 Ed25519 密钥对，私钥不写入制品，清单带有 `development` 标记。打包时仍检查签名和文件哈希。制品仅用于开发验证，不能用来发布。标签构建、其他 CI 和显式指定 `CMB_REQUIRE_FILE_RUNTIME=1` 的构建仍要求正式密钥并拒绝开发制品。

## 发布

1. 仅在制备步骤注入 `CMB_FILE_RUNTIME_SIGNING_KEY`，值为多行 Ed25519 PKCS8 PEM。除上述开发分支手动构建外，CI 和设置了 `CMB_REQUIRE_FILE_RUNTIME=1` 的构建需要该密钥。macOS 还要设置已安装的 `CMB_FILE_RUNTIME_MAC_IDENTITY`，内层 Mach-O 签名后才会生成最终摘要。开发镜像可用 `-` 做 ad-hoc 签名，禁止用于公证发行。
2. 运行 `npm run bundle:file-runtime`。保存输出的 `fileRuntimeSha256` 以及 `stage/`、`runtime-public.pem`。已有制品仅在验证通过后复用。更换平台、依赖或密钥时先移走旧制品和公钥。
3. 在没有私钥的后续步骤运行 `npm run build` 与对应平台的 electron-builder。Vite 嵌入清单 SHA256 和公钥。打包后检查应用、清单和实际文件，外层签名后复核。跨平台本地 Windows 构建需先从 Windows x64 制备作业复制相应制品和公钥。
4. 发布器在每个平台的 `asar` 和 `full` 条目分别填写该制品的 `fileRuntimeSha256`。首次引入或改变运行时时同步提高 `minVersion`，使旧客户端走全量更新。中间全量包必须与后续 ASAR 使用相同摘要。

本地无密钥运行 dist 系列命令会自动使用一次性密钥。此时清单带有 `development` 标记，禁止发布。若确需开发空包，直接调用 electron-builder 并显式设置 `CMB_ALLOW_MISSING_FILE_RUNTIME=1`。涉及生产的 CI 请保持默认强制检查。

## 远程回退

Windows 和 Linux 的远程 ASAR 回退按当前更新源查询，优先读取 `platforms[平台-架构].rollback`，其次读取平台配置和顶层 `rollback`。每项需提供版本、以 `.asar`、`.asar.gz`、`-asar` 或 `-asar.gz` 结尾的文件名、下载文件的 `sha256` 以及该 ASAR 对应的 `fileRuntimeSha256`。客户端在下载前核对运行时摘要并验证本地文件，下载后再次验证。仅双方均无运行时的旧版本允许省略运行时摘要。跨运行时版本回退须使用完整安装包或已有的本地完整备份。

## 更新依赖

在 `lock.json` 中更新版本，再用 `python scripts/file-runtime-wheels.py b NEW_B.txt` 和 `python scripts/file-runtime-wheels.py c NEW_C.txt` 取得指定版本公开 wheel 的哈希。核对来源与差异后替换对应的哈希清单。构建仅接受已列出的哈希，不会自动更新版本或回退到源码包。
