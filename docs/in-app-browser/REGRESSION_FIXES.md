# 回归修复登记与验证约定

## 必须遵守的流程

每次完成新的问题修复后，必须阅读本文件中的全部历史修复记录，并执行或补充相应的回归测试，确认此前修复的问题没有被破坏。只有相关历史测试和本次新增测试通过后，才可以把修复视为完成。

新增问题修复时，必须在下方追加一条记录，至少写明：问题表现、根因、修复方式、回归测试及相关文件。已有记录不得删除；如果验证方式发生变化，应更新对应记录。

## 历史修复记录

### 2026-12-17：检视录制回放接入并清理旧上传解析

- 问题表现：上传已由新录制动作统一生成 `setInputFiles()`，但脚本解析器仍保留仅服务旧版 `fakepath fill` 和 `fileChooser.setFiles` 的分支；IPC 释放 CDP 连接还通过回放执行模块转导。
- 根因：迁移到上游 recorder 与 Test Runner 后，旧格式解析和转导入口未一并清理。
- 修复方式：保留当前脚本编辑界面与 `setInputFiles()` 解析，删除旧上传格式专属分支和测试；IPC 直接引用共享连接模块，复用同一清理函数处理 detach 和 renderer 卸载，并让下一次 attach 等待卸载清理完成；简化录制上传占位路径处理。失败位置仅在 Runner 结束且失败时解析，错误文本上限为 16,000 字符，避免回放历史反复保存超大错误；不增加常驻监听或主进程回放工作。
- 回归测试：录制、脚本解析、浏览器 detach 和上传提示相关 Vitest 测试；Node 与 Web 类型检查；真实 Runner 的成功、失败、超时和取消回归。
- 相关文件：`src/shared/browser-script-recording.ts`、`src/main/ipc/browser.ts`、`src/main/browser/record/script-record/script-recording-service.ts`。

### 2026-12-16：回放失败时显示脚本行和动作

- 问题表现：切换 Playwright Test Runner 后，回放失败仅在窄状态栏截断显示长错误信息，难以看出失败的步骤。
- 根因：Runner JSON 报告中的失败位置没有传给回放状态，界面只显示错误字符串。
- 修复方式：从报告读取 `recorded.spec.ts` 的失败行号，把“第 N 行失败：代码”加到现有错误文本开头；状态栏显示前两行，完整错误仍可复制，无需新增回放状态字段。
- 回归测试：`tests/browser/browser-script-execution-service.test.ts` 验证真实 Runner 断言失败的行号和代码；`npm run typecheck:node`、`npm run typecheck:web`。
- 相关文件：`src/main/browser/record/common/browser-script-execution-service.ts`、`src/renderer/src/components/browser/BrowserPlaybackControl.tsx`。
- 当前状态：测试整体超时时，Runner 可能先返回没有位置的超时消息，再返回带位置的动作错误；已保留首条超时说明，并从同一结果的后续错误提取失败行与动作。真实 Runner 超时测试已覆盖。

### 2026-12-16：保存上传脚本时提示填写真实路径

- 问题表现：录制结果页的常驻提示不易被用户看到；脚本仍含上传路径占位符时，可以保存为任务，直到回放才报文件不存在。
- 根因：保存和另存为入口没有检查 `setInputFiles()` 中尚未替换的“请填写文件的完整路径”。
- 修复方式：移除录制结果页常驻提示；在录制结果保存、可复用操作保存和另存为时检查脚本，若上传步骤仍含占位符，则打开说明弹窗并停止本次保存，提示用户把 `setInputFiles()` 引号内的内容替换为真实绝对路径。
- 回归测试：`browser-script-editor.test.ts` 覆盖占位符识别；`npm run typecheck:web`。
- 相关文件：`src/renderer/src/components/browser/BrowserScriptRecordingResultDialog.tsx`、`src/renderer/src/components/browser/BrowserRecordingListDialog.tsx`、`src/renderer/src/components/browser/BrowserUploadPathReminderDialog.tsx`、`src/renderer/src/lib/browser-script-text.ts`。
- 当前状态：保存或另存为时只检查脚本是否包含 `setInputFiles`；提示用户确认完整路径，提供“返回修改”和“继续保存”，确认后允许继续保存。

### 2026-12-16：文件上传录制改为手动填写真实绝对路径

- 问题表现：上传步骤录制为对文件 input 调用 `fill('C:\\fakepath\\...')`，回放只能猜测文件位置；此前弹窗要求文件放工作区根目录，限制了文件位置。
- 根因：浏览器不会向录制器暴露所选文件的真实本地路径，回放 adapter 依赖伪路径文件名自动搜索。
- 修复方式：录制时将伪路径上传动作生成为 `setInputFiles('/请填写文件的完整路径/文件名')`；录制结果弹窗提示用户把占位符替换为真实绝对路径，文件可放任意位置。移除回放 adapter 对伪路径的搜索和错误改写，由 Playwright 直接执行用户确认的路径。
- 回归测试：上游录制、回放服务、adapter、脚本编辑及脚本解析相关测试；`npm run typecheck:node`、`npm run typecheck:web`。
- 相关文件：`src/main/browser/record/script-record/script-recording-service.ts`、`src/main/browser/record/common/recording-compatibility-adapter.ts`、`src/main/browser/record/common/browser-script-execution-service.ts`、`src/renderer/src/components/browser/BrowserScriptRecordingResultDialog.tsx`。
- 当前状态：录制结果页的常驻提示已由上方保存时弹窗取代。

### 2026-12-16：录制结果提示上传文件的工作区位置

- 问题表现：录制脚本包含文件上传时，用户直到回放报错才知道文件需要放在当前工作区根目录。
- 根因：录制结果弹窗没有根据脚本内容显示上传文件的准备要求。
- 修复方式：录制结束后，草稿包含 `setInputFiles()` 或浏览器伪路径时，在弹窗中提示将同名文件放入当前工作区根目录；草稿移除上传步骤后提示同步消失。
- 回归测试：`src/renderer/src/lib/browser-script-editor.test.ts` 覆盖上传和普通脚本识别；`npm run typecheck:web` 通过。
- 相关文件：`src/renderer/src/components/browser/BrowserScriptRecordingResultDialog.tsx`、`src/renderer/src/lib/browser-script-text.ts`、`src/renderer/src/lib/browser-script-editor.test.ts`。
- 当前状态：提示文案已按上方新方案更新为手动填写真实绝对路径，不再要求放在工作区根目录。

### 2026-12-16：重置内置浏览器时停止录制并释放共享 CDP 连接

- 问题表现：重置内置浏览器时，回放会被取消，但上游录制器与主进程复用的 CDP 连接仍可能引用旧页面。
- 根因：`browser:detach` 只调用回放取消和 BrowserView 销毁，遗漏录制停止与共享连接释放。
- 修复方式：在销毁 BrowserView 前依次取消回放、停止录制并断开共享 CDP 连接；即使停止录制失败，也尝试断开连接。
- 回归测试：`npm run typecheck:node`；录制、回放、兼容 adapter 与 detach 清理相关 38 项 Vitest 测试通过，其中新测试核对清理顺序。
- 相关文件：`src/main/ipc/browser.ts`、`src/main/ipc/browser-detach.test.ts`。

### 2026-12-16：清理上游录制接入后的无引用入口

- 问题表现：录制和回放改由 Playwright 执行后，项目仍保留无调用方的导出入口及两个辅助函数。
- 根因：迁移时保留了旧的公共导出，后续脚本编辑与续录流程并不使用它们。
- 修复方式：删除无引用的 `playwright-codegen/index.ts`、`formatPlaywrightSelector` 和 `extractScriptRecordingVariableNames`，并移除已不可达的 `legacy recorded flow` 测试名分支；保留当前脚本编辑、脚本解析及上游 Codegen 的实际依赖。
- 回归测试：`npm run typecheck:node`、`npm run typecheck:web` 和录制、脚本编辑相关 32 项 Vitest 测试均通过。
- 相关文件：`src/main/browser/record/common/playwright-codegen/index.ts`、`src/main/browser/record/common/playwright-codegen/projectLocatorAdapter.ts`、`src/shared/browser-script-recording.ts`。

### 2026-12-07：录制脚本点击隐藏的单选框和开关时回放超时

- 问题表现：录制脚本对页面中零尺寸的 radio/checkbox input 调用 `click()`，Playwright 已找到节点，但等待可见性直至超时；旧脚本还可能对文件 input 调用 `fill('C:\\fakepath\\...')`。
- 根因：页面以可见 label 包裹隐藏 input；浏览器提供的 `fakepath` 无法定位原始文件，不能作为上传路径。
- 修复方式：在统一的回放兼容 adapter 中，对这些录制的选择控件点击在 input 不可见时转向外层 label；对不可恢复的 fakepath 上传尽早给出明确错误，要求用真实路径和 `setInputFiles()` 修正。动态头像文本定位器依赖上传完成后的页面状态，不能脱离真实上传步骤安全改写。
- 回归测试：兼容 adapter、上游录制、脚本解析和回放服务共 35 项 Vitest 测试通过；遗留的未定义 recorder 调用及回放状态类型问题已在后续修正。
- 相关文件：`src/main/browser/record/common/recording-compatibility-adapter.ts`、`src/main/browser/record/common/browser-script-execution-service.ts`、`tests/browser/record/common/recording-compatibility-adapter.test.ts`。
- 当前状态：伪路径上传的回放改写已按上方新方案移除；隐藏的 radio/checkbox 处理仍保留。

### 2026-12-16：本地页面录制的文件上传伪路径无法回放

- 问题表现：录制脚本调用 `fill('C:\\fakepath\\img.png')`，回放 adapter 只能报伪路径错误；实际图片与录制页面 `register2.html` 位于同一目录。
- 根因：浏览器只暴露文件名和伪路径，不能从伪路径本身得到原路径；回放没有核对录制页面及工作区附近是否存在同名文件。
- 修复方式：回放前在录制的 `file://` 页面目录、当前本地页面目录和工作区根目录依次查找同名文件，确认是普通文件后将该步转换为 `setInputFiles(绝对路径)`。没有找到时提示具体文件名，并明确要求把文件直接放入当前工作区根目录（不搜索工作区子目录）、保持文件名不变后重试。
- 回归测试：adapter、上游录制、脚本解析与回放服务共 37 项 Vitest 测试通过，覆盖真实 Runner 上传和未找到文件的报错；`npm run typecheck:node` 通过。
- 相关文件：`src/main/browser/record/common/recording-compatibility-adapter.ts`、`src/main/browser/record/common/browser-script-execution-service.ts`、`tests/browser/record/common/recording-compatibility-adapter.test.ts`、`tests/browser/browser-script-execution-service.test.ts`。
- 当前状态：伪路径自动查找与对应测试已按上方新方案移除；用户在录制脚本中填写真实绝对路径后，Playwright 直接使用该路径上传。

### 2026-10-19：录制脚本点击 Ant Design 单选按钮时发生 strict mode 冲突

- 问题表现：录制脚本使用全页面 `getByText(..., { exact: true })` 点击单选项；当 iframe 内表格也出现相同文字时，一个 locator 命中多个元素，回放报 `strict mode violation`。
- 根因：录制器选中了单选按钮 label 内的文字 span，只保存了文字 selector，没有利用同一 label 内 radio/checkbox input 的稳定属性。
- 修复方式：点击 radio/checkbox 的 label 内容时，如果 input 的 `type`、`name`、`value` 组合可以唯一定位 label，则录制为 `label:has(input[...])`，避免与页面其他同名文本冲突。
- 回归测试：`npx tsx tests/browser/record/script-record/recorded-text-selector.browser.spec.ts`；`npx vitest run tests/browser/record/script-record/recorded-text-selector.test.ts tests/browser/record/script-record/script-recording-service.test.ts`。
- 相关文件：`src/main/browser/record/script-record/script-recorder-playwright-adapter.ts`、`tests/browser/record/script-record/recorded-text-selector.browser.spec.ts`。
- 当前状态：上述适配器及测试已随上游 recorder 接入删除；该定制 selector 修复不再生效。需要在实际页面重新验证上游录制结果，出现同名文本冲突时应修改生成的 locator。

### 2026-10-20：录制脚本点击重复同名按钮时发生 strict mode 冲突

- 问题表现：页面同时存在多个同名按钮时，录制脚本保存全页面 `getByRole(...)`；例如两个“发送”按钮分别位于“计划发送”和“缺少主题”区域，回放时报 `strict mode violation`。
- 根因：Playwright action 上报的 selector 可能同时命中多个元素，录制适配器只在 selector 含瞬态样式时才使用鼠标实际悬停目标生成的稳定 selector，没有在普通重复匹配场景保留实际点击元素的作用域。
- 修复方式：点击、选中或取消选中动作的 selector 命中多个元素时，确认鼠标实际悬停元素属于该匹配集合，并改用悬停目标的 Playwright 生成 selector；因此可录制为 `getByLabel("缺少主题").getByRole("button", { name: "发送" })` 等带作用域的 locator。
- 回归测试：`node node_modules/vite-node/vite-node.mjs --script tests/browser/record/script-record/recorded-text-selector.browser.spec.ts`；`npx vitest run tests/browser/record/script-record/recorded-text-selector.test.ts tests/browser/record/script-record/script-recording-service.test.ts`。
- 相关文件：`src/main/browser/record/script-record/script-recorder-playwright-adapter.ts`、`tests/browser/record/script-record/recorded-text-selector.browser.spec.ts`。
- 当前状态：上述适配器及测试已删除；上游 recorder 对重复同名按钮的定位结果尚未完成实际页面回归验证。

### 2026-10-22：Element UI 动态浮层 ID 导致回放无法点击菜单项

- 问题表现：录制浮层中的“Merge（推荐）”后，脚本保存了 `locator('#el-popover-3396').getByText('Merge（推荐）')`；再次打开浮层时 ID 变为 `el-popover-7965`，回放等待旧 ID 直至超时。
- 根因：组件库会为 popover、tooltip、dropdown、popper 生成“任意组件前缀 + 浮层类型 + 递增数字”的瞬态 ID（如 `el-popover-3396`、`custom-menu-popover-9001`），Playwright codegen 将该 ID 作为祖先作用域写入 selector，跨渲染后不再有效。
- 修复方式：新录制的 click/check/uncheck 在确认文本唯一对应鼠标实际目标后，不再保存末尾为 `popover/tooltip/dropdown/popper-数字` 的动态浮层 ID；回放已有脚本时，将具体数字 ID 转换为同类可见浮层的稳定 ID 前缀 selector，既兼容存量脚本，也保留浮层作用域。普通 selector、重复同名元素和既有作用域 locator 继续沿用原逻辑。
- 回归测试：`node node_modules/vite-node/vite-node.mjs --script tests/browser/record/script-record/recorded-text-selector.browser.spec.ts`；`npx vitest run tests/browser/record/script-record/recorded-text-selector.test.ts tests/browser/record/script-record/script-recording-service.test.ts tests/browser/shared/browser-script-recording-utils.test.ts`。
- 相关文件：`src/main/browser/record/script-record/script-recorder-playwright-adapter.ts`、`src/shared/browser-script-recording.ts`、`tests/browser/record/script-record/recorded-text-selector.test.ts`、`tests/browser/record/script-record/recorded-text-selector.browser.spec.ts`、`tests/browser/shared/browser-script-recording-utils.test.ts`。
- 当前状态：新录制时避开动态浮层 ID 的定制逻辑及其测试已删除；存量脚本回放时的 ID 稳定化仍由 `src/shared/browser-script-recording.ts` 处理，并由 `tests/browser/shared/browser-script-recording-utils.test.ts` 覆盖。

### 2026-12-02：上游录制脚本使用 `page1` 导致回放变量未定义

- 问题表现：生成的测试仅声明 `async ({ page })`，后续录制动作却调用 `page1.getByRole(...)`，回放报 `page1 is not defined`。
- 根因：Playwright 在同一浏览器上下文中按页面分配 `page`、`page1` 等别名；内置浏览器录制服务只保留当前页面的动作代码，并将其放入仅提供 `page` 的测试模板，没有衔接上游页面别名。
- 修复方式：保留 Playwright 程序化 recorder 的动作数据，交由上游 Codegen 的 `generateCode` 与 `JavaScriptLanguageGenerator` 生成完整测试脚本；仅当前选中页面的动作进入生成器，因此页面别名从 `page` 开始，不再自行套测试模板或补写 `pageN` 声明。续录时保留已有脚本并追加上游生成的动作片段。
- 回归测试：`npx vitest run tests/browser/record/script-record/upstream-script-recording.test.ts tests/browser/shared/browser-script-recording-utils.test.ts tests/browser/record/common/playwright-vendored.test.ts`；`npx tsc --noEmit`。
- 相关文件：`src/main/browser/record/script-record/script-recording-service.ts`、`tests/browser/record/script-record/upstream-script-recording.test.ts`。

### 2026-12-02：完整录制脚本改由 Playwright Codegen 生成

- 问题表现：程序化 recorder 仅回传动作片段，项目自行构造测试头尾并拼接片段，造成 `page1` 等上下文变量与模板不匹配。
- 根因：录制服务只使用了上游动作回调，没有调用已经复制的 Playwright Codegen `generateCode` 完整脚本生成流程。
- 修复方式：保留 npm 包程序化 recorder 的动作数据，用上游源码 `generateCode` 和 `JavaScriptLanguageGenerator` 生成完整 Playwright Test 脚本。只将当前选中页面的动作交给生成器；已有脚本续录保留原脚本并追加由上游生成的动作代码。移除自行构造的录制测试模板和别名补丁。
- 回归测试：`npx vitest run tests/browser/record/script-record/upstream-script-recording.test.ts tests/browser/shared/browser-script-recording-utils.test.ts tests/browser/record/common/playwright-vendored.test.ts`；`npx tsc --noEmit`；`node node_modules/vite-node/vite-node.mjs --script tests/browser/record/script-record/upstream-script-recording.browser.spec.ts`。
- 相关文件：`src/main/browser/record/script-record/script-recording-service.ts`、`src/main/browser/record/common/playwright-codegen/codegen/language.ts`、`src/main/browser/record/common/playwright-codegen/codegen/javascript.ts`、`tests/browser/record/script-record/upstream-script-recording.test.ts`。

### 2026-12-02：录制和回放共用 CDP 连接并修复暂停后动作更新

- 问题表现：录制服务依赖回放执行服务获取 CDP 页面；暂停时若上游继续发送动作更新，恢复后可能覆盖暂停前的最后一步。
- 根因：共享连接逻辑放在回放执行模块；暂停仅修改会话状态，未清除最后动作索引。
- 修复方式：将 CDP 连接池和内置浏览器目标查找移到独立模块，录制与回放的目标发现复用该模块及连接；暂停时清除最后动作索引；上游录制启动或停止失败时使共享连接失效，避免遗留底层录制会话。Playwright Test Runner 的 worker 在每次回放时另建 CDP 连接，结束后断开。
- 回归测试：Node 22 运行 `tests/browser/browser-script-execution-service.test.ts`、`tests/browser/record/script-record/upstream-script-recording.test.ts`、`tests/browser/shared/browser-script-recording-utils.test.ts`、`tests/browser/record/common/playwright-vendored.test.ts`，共 42 项通过，覆盖连续回放、连续三次录制停止和停止失败清理；`npx tsc --noEmit`。300 与 1000 步动作生成及解析临时基准分别约 0.37 秒和 3.54 秒；每次回放确实会启动 Runner worker 并新建 CDP 连接，尚无长期内存基准。
- 相关文件：`src/main/browser/record/common/browser-connection-service.ts`、`src/main/browser/record/common/browser-script-execution-service.ts`、`src/main/browser/record/script-record/script-recording-service.ts`、`tests/browser/record/script-record/upstream-script-recording.test.ts`。

### 2026-12-02：内置浏览器回放改用 Playwright Test Runner

- 问题表现：项目把完整 Playwright Test 脚本拆出函数体，用 `AsyncFunction` 自行执行；录制脚本与回放入口并非同一个测试运行模型。
- 根因：此前仅复用 Playwright 的 `page` 操作 API，测试启动、执行和结果管理由项目自建。
- 修复方式：回放时生成临时测试文件及 `page` fixture；fixture 通过 `chromium.connectOverCDP()` 和 CDP `targetId` 取得当前内置浏览器页面；由 Playwright Test Runner 执行完整测试文件。原有变量替换及动态浮层、旧版重复选择动作兼容处理继续用于脚本文本预处理。Runner 结束后断开 CDP 连接，取消时终止 Runner 进程组，保留内置浏览器页面。运行状态显示 Runner 的最终结果；Runner 未提供的逐步进度不再显示为 `0/0`。
- 回归测试：`npx vitest run tests/browser/browser-script-execution-service.test.ts tests/browser/shared/browser-script-recording-utils.test.ts tests/browser/record/script-record/upstream-script-recording.test.ts`，覆盖连续两次回放、文件上传、断言失败、运行中取消与浏览器页面存活；`npx tsc --noEmit`。
- 限制：Recorder 输出的相对文件上传路径仍按回放工作目录解析；原始脚本中针对不可见 input 的错误定位器不会因更换 Runner 自动修复。
- 相关文件：`src/main/browser/record/common/browser-script-execution-service.ts`、`src/shared/browser-script-recording.ts`、`src/renderer/src/components/browser/BrowserPlaybackControl.tsx`、`tests/browser/browser-script-execution-service.test.ts`。

### 2026-12-02：代码检视修复回放产物路径与 Windows 取消清理

- 问题表现：Playwright Test Runner 的默认 `test-results` 目录可能写入用户工作区；Windows 上取消只结束 Runner 主进程，worker 可能继续运行。
- 根因：临时配置未指定 `outputDir`；Windows 取消流程未终止进程树。
- 修复方式：将 `outputDir` 指向回放临时目录，随回放清理；Windows 使用 `taskkill /T /F` 结束 Runner 进程树。
- 回归测试：`npx vitest run tests/browser/browser-script-execution-service.test.ts`；`npx tsc --noEmit`。Windows 进程树行为仍需 Windows 环境实测。
- 相关文件：`src/main/browser/record/common/browser-script-execution-service.ts`、`tests/browser/browser-script-execution-service.test.ts`。

### 2026-12-02：录制工具栏出现在主界面和 Pet

- 问题表现：调用 npm Playwright 的 `_startRecording` 后，录制工具栏除了内置浏览器，也出现在应用主界面和 Pet 窗口。
- 根因：程序化 recorder 按 Playwright `BrowserContext` 安装录制脚本和工具栏；经 CDP 接入 Electron 时，这些页面被当前 recorder 覆盖。
- 修复方式：保留 npm Playwright 录制与上游 Codegen 脚本生成，在主界面、Pet 和内置浏览器页面隐藏 Playwright 的 `x-pw-glass` 浮层。内置浏览器每次文档加载时重新应用样式，以覆盖页面导航。此修复只隐藏界面，不改变脚本注入范围或相关内存开销。
- 回归验证：`npx tsc --noEmit`、`npm run build`、上游录制相关 8 项 Vitest 测试通过；仍需重新实测内置浏览器和 Pet 的隐藏效果。
- 相关文件：`src/renderer/src/index.css`、`src/main/pet.ts`、`src/main/browser/core/browser-service.ts`。
