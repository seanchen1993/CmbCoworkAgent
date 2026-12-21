# Windows 独立附件阅读任务

本目录为受管部署候选。默认构建拒绝启动服务，普通 Electron 不安装服务、不打开管道、不持有私密任务引用。不得将受管账户用作日常开发或命令执行账户。仅受管独立桌面可启动签名宿主的 `--client`。开发者在当前用户运行下列隔离测试无需管理员权限。

## 本地验证

从仓库根目录，在 Windows x64、PowerShell 7、Node 22、MSVC x64 和 Windows SDK 下运行。依赖项目安装的 esbuild、postject、sharp、PDFium 与 PATH 中的 OpenSSL。输出目录必须尚不存在。示例中的两个变量由测试环境指定。

```powershell
node scripts/build-protected-reader.mjs $stage $signtool
node tests/protected-reader-release.spec.mjs $stage
.\windows\attachment-service\build.ps1 -TestRelease $stage -RequireParser
.\windows\attachment-service\build.ps1 -RequireParser
```

前两条命令生成未签名候选并在临时 Vault 中检验 HTTPS 回环请求、选区、解析、重启、收据和撤权。第三条使用隐藏控制台验证客户端和服务工作进程，复制解析器到临时目录，验证低权限应用容器（LPAC）中的非法帧拒绝、TXT 解析和五次独立 PNG 转 WebP。第四条编译宿主和管道测试，检查普通应用容器、额外能力、私有文件读、目录列举、写入及子进程创建均被拒绝，并验证超时和管道传输。测试只用合成样本，用完清理专用输出目录。

`-RequireParser` 会在当前测试账户下以随机名称 `Cmb.Attachment.Test.<GUID>` 创建无附加能力的临时 AppContainer 配置。仅给测试文件及目录授予对应包 SID 的只读执行权限，控制台测试使用副本。测试结束和异常返回时均调用系统删除接口，核实映射与包目录已消失。进程被强制终止或系统断电时无法保证执行清理。没有临时配置的默认构建只尝试预配身份，开发自检允许报告 BLOCKED。临时配置不能用于 `-Output` 打包。未获批准的构建拒绝输出宿主。

### 解析器启动条件

- 受管部署须在服务账户的用户配置中预置固定名称 `Cmb.Attachment.Parser.v1`。由部署方在该身份下调用 `CreateAppContainerProfile`，能力列表为空，核对返回 SID 与 `DeriveAppContainerSidFromAppContainerName` 一致。只计算 SID 无法在本机创建进程，会返回 Win32 错误 2。其他账户的临时映射不能替代服务映射。宿主不创建、重置或删除正式配置。服务仅在锁定已签名程序、核验权限及通过受限 PNG 解码自检后进入接单状态。
- 创建进程需要 `LOCALAPPDATA`，缺失时本机返回 Win32 错误 203。宿主使用锁定的只读解析器目录构造最小环境，避免传入用户目录、密钥、代理和 Node 启动选项。部署方需独立检查系统为包分配的私有存储和注册表的写权限、跨任务残留及卸载清理。仅设置环境变量不能阻止系统创建这些位置。
- Node 22 在运行 JS 前初始化 Winsock，本机系统协议目录需要 `registryRead`，否则 WSAStartup 返回 10107。只在创建解析子进程时提供这一个能力并核验实际令牌。该能力允许读取授予该 SID 访问权的其他注册表键，范围可能超出 Winsock 目录。部署前须排查可见敏感数据和错误的 ACL 授权。策略禁止该能力时必须保持关闭。未授予网络、文件库或注册表写入能力，未修改系统 ACL。网络隔离、受管账户和生产权限仍需在目标环境验证。
- 每次恢复挂起进程前均核验包 SID 和能力集合，且实际令牌必须能通过受限包组的访问检查、不能通过普通包组的访问检查。本机 `TokenIsLessPrivilegedAppContainer` 对两类容器均返回错误 87，因此仅在该类参数不受支持时允许用上述访问检查判别。查询明确返回否或有其他错误一律拒绝。

## 受管准备和拒绝条件

1. 受管发行方需提供独立的非管理员阅读账户、受限桌面及组策略，禁止无关应用、调试、远程注入、剪贴板同步和其他可冒用身份的执行路径。核验与普通会话、插件、后台任务和命令进程的隔离。无法证明时维持禁用。
2. 在受管映像中为服务虚拟账户 `NT SERVICE\CmbAttachmentReader` 准备解析器 `Cmb.Attachment.Parser.v1` 对应的 LPAC 运行条件。应用资源只允许读取 Parser 程序目录和本次匿名管道，另有上文说明的系统注册表读取权限。无网络能力，禁止创建子进程，作业对象限制内存和生存期。不得切换为普通子进程兜底。必须实测无法读取原件库、工作区和用户目录。
3. 对三份 Node 单文件程序签名。将同一签名证书的 DER SHA-256、签名后文件摘要、三个原生依赖摘要和阅读账户 SID 固化进受管构建的 identity.hpp。仅在满足审批条件的受控构建中启用 approved。不能通过用户配置覆盖。宿主编译、测试和签名后，将宿主摘要封装进由管理员签名的 deploy.ps1。发布流水线还须独立核对版本、防降级和证书吊销状态。
4. 安装位置为 Program Files 下的 CmbAttachmentReader。根目录只包含 Host、Client、Worker 三个可执行文件及 Parser 和 Vault 两个子目录，精确名称见 package.hpp。根和程序只允许 SYSTEM 或管理员写，服务和受管阅读账户只读执行。Parser 额外给解析器包 SID 只读执行。Vault 和 policy.json 的所有者必须是管理员组或 SYSTEM，除管理员和 SYSTEM 外仅授权服务身份。检查已有全部子项继承、硬链接、重解析点和备份访问。每个分区的 .key 由服务生成，和 SQLite 一起纳入保护与删除策略。
5. policy.json 由受管系统以 UTF-8 写入 Vault。严格字段见 [policySchema](../../src/main/attachment-reader/protected-session.ts)。version 为 2，clientSid 与签名宿主一致，workspace、threadIncarnation（UUID）、recipient 标识单个私密任务域，validUntil 为 Unix 毫秒。allowImport 和 allowSend 分别控制新托管及出站。route 包含独立 account、HTTPS url、model、key、inputBudget 和 visionToolResults。可选 imageLimits 必须包含完整限制。没有足够单图预算时禁用回图。严禁复制应用密钥或提交真实配置。策略文件变化后需重新连接。
6. deploy.ps1 默认为 Verify。Register 仅注册停用的服务，不自动启动或提权。受管平台须完成安装验证、登录隔离、锁屏撤权、权限失效、真实纯文本和视觉路线、升级回滚、数据保留与卸载演练后才可启用。目前无上述正式放行记录。
7. 用户在受管桌面重新选择原件并核对摘要、收件人、范围与问题。单会话最长十分钟。任务只向当前控制台显示答案，不转发给普通窗口、群聊、历史摘要、通知或其他工具。新一轮需要重新授权，不自动发送旧问题或回答。关窗后已出站的请求可能处于结果不明状态，可按提交编号查收据。
8. 读取授权未提交最长 24 小时，首次提交后最长 30 天。下次打开同一存储分区时尝试清理过期对象，不保证按时物理删除。受管策略改变端点或密钥会使旧授权不可见。在同一登录身份、工作区、账号和任务下，按 x 并确认可撤销该任务全部端点、接收人的续读数据，不会读取旧端点内容。换账户、换工作区或删除受管策略之前必须处理原分区。无人登录时的清理仍待受管验收。
9. 升级或卸载前停止接单、等待任务结束并停止服务。Unregister 只删除匹配且已停机的服务注册。原件清理或保留须单独取得授权。保留时保护同一身份和密钥，先验证能恢复。不得把 Vault 复制到普通配置，也不得自动删除用户原始文件。
