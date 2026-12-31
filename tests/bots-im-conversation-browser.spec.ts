/** Production workspace/components in Electron; isolated profile and synthetic IM transport. */
import assert from "node:assert/strict"
import { mkdtemp, writeFile, rm, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { createRequire } from "node:module"
import { build } from "esbuild"
import { _electron, type Locator, type Page } from "playwright"
import { DatabaseSync } from "node:sqlite"
import { NativeSqliteAdapter } from "../src/main/db/native-sqlite-adapter"
import { BotStore } from "../src/main/bots/store"

/** Check the rendered paint, including controls mounted outside the workspace. */
async function assertBotActionColor(control: Locator) {
  const colors = await control.evaluate(async element => {
    const surface = document.querySelector<HTMLElement>(".bots-workspace")!
    const actual = getComputedStyle(element)
    const expected = getComputedStyle(surface).color
    void actual.backgroundColor
    await Promise.all(element.getAnimations().map(animation => animation.finished))
    return { actual: actual.backgroundColor, expected }
  })
  assert.equal(colors.actual, colors.expected)
}

/** Send the same SQLite projection as Host.snapshot(), including its source fields. */
function previewTasks(
  tasks: Array<{
    id: string
    botId: string
    threadId: string
    state: string
    origin: object
    workId?: string
    mockSource?: { transport: "im"; bindingId: string }
  }>
) {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  try {
    const store = new BotStore(db)
    for (const task of tasks) {
      const source = task.mockSource
        ? {
            ...task.mockSource,
            grantVersion: 1,
            conversationId: task.threadId,
            audienceKey: `im:${task.mockSource.bindingId}`,
            eventId: `event-${task.id}`,
            messageId: `message-${task.id}`,
            senderId: "member"
          }
        : null
      db.run(
        `INSERT INTO bot_tasks(id,bot_id,thread_id,work_id,request_id,message,state,created_at,updated_at,origin_json,mock_source_json)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        [
          task.id,
          task.botId,
          task.threadId,
          task.workId ?? null,
          `request-${task.id}`,
          "群内测试任务",
          task.state,
          1,
          1,
          JSON.stringify(task.origin),
          source ? JSON.stringify(source) : null
        ]
      )
    }
    return store.recentTasks(true)
  } finally {
    db.close()
  }
}

async function verifyRoomSidebar(page: Page) {
  const row = page.locator('[data-bot-row-key="group:local-group"]')
  const threadId = "group-local-group-bot-work-run"
  const tasks = previewTasks([{
    id: "run", botId: "bot", threadId, state: "waiting_user",
    origin: { kind: "group", groupId: "local-group", messageId: "question",
      collaborationExecution: { parentThreadId: "group-local-group-bot", title: "审核", goal: "审核第一批" } }
  }])
  const update = (pending: typeof tasks, backgroundThreads: string[]) =>
    page.evaluate(activity => {
      const fixture = Reflect.get(window, "fixture")
      Object.assign(fixture, activity)
      fixture.bump()
    }, { tasks: pending, backgroundThreads })
  await update(tasks, [])
  await row.getByText("等待你确认", { exact: true }).waitFor()
  await update([], [threadId])
  await row.getByText("正在处理", { exact: true }).waitFor()
  await update([], [])
  await row.getByText("1 位 Bot", { exact: true }).waitFor()
}

async function verifyGroupTitle(page: Page) {
  const groupTitle = page.locator(".bot-im-header .bot-title-pill")
  await groupTitle.getByText("招乎群聊", { exact: true }).waitFor()
  await page.evaluate(() => {
    const f = (window as any).fixture
    f.groups[0].ownerDm = { connected: false }
    f.bump()
  })
  await groupTitle.locator('[data-channel="dm"][data-connection="offline"]').waitFor()
  assert.equal(await groupTitle.locator('[data-channel="group"][data-connection="online"]').count(), 1)
  assert.equal(await page.locator(".bot-im-header").getByRole("status").innerText(), "招乎私聊离线，招乎群聊在线")
  await page.evaluate(() => {
    const f = (window as any).fixture
    delete f.groups[0].ownerDm
    f.bump()
  })
  await groupTitle.getByText("招乎群聊", { exact: true }).waitFor()
}

async function verifyPrivateSidebar(page: Page) {
  // The private conversation and the task directory have separate unread cursors.
  await page.evaluate(() => {
    const f = (window as any).fixture
    f.setView({ pinnedBotIds: ["bot"] })
    f.personalIm = [{ botId: "bot", connected: true }]
    f.activities[0].unread = false
    f.workActivity = [{ botId: "bot", version: 21, updatedAt: Date.now(), preview: "任务已回复", unread: true }]
    f.bump()
  })
  const privateRow = page.locator('[data-bot-row-key="bot:bot"]')
  const privateDot = privateRow.locator(".bot-unread-dot")
  await page.locator('.bot-pinned-card[data-bot-row-key="bot:bot"]').waitFor()
  assert.equal(await privateDot.count(), 0, "a task update alone must not mark the private chat unread")
  await page.evaluate(() => {
    const f = (window as any).fixture
    Object.assign(f.activities[0], { version: 21, unread: true })
    f.bump()
  })
  await privateDot.waitFor()
  await privateRow.click()
  assert.equal(await page.getByTestId("private-conversation").innerText(), "私人主对话")
  await privateDot.waitFor({ state: "detached" })
  assert.equal(await page.evaluate(() => (window as any).fixture.workActivity[0].unread), true)
  const header = page.locator(".bot-personal-header")
  const title = header.locator(".bot-title-pill")
  const connection = title.locator(".bot-title-connection")
  await title.locator('[data-connection="online"]').waitFor()
  assert.equal(await connection.innerText(), "招乎私聊")
  assert.equal(await header.getByRole("status").innerText(), "招乎私聊在线")
  assert.equal(await title.getAttribute("aria-describedby"), await header.getByRole("status").getAttribute("id"))
  assert.equal(await page.locator(".bot-im-context").count(), 0)
  const layout = () => header.evaluate(node => ({
    height: node.getBoundingClientRect().height,
    transcript: node.nextElementSibling?.getBoundingClientRect().top
  }))
  const connectedLayout = await layout()
  const compact = await header.evaluate(node => {
    const el = node as HTMLElement
    const button = el.querySelector<HTMLElement>(".bot-title-pill")!
    const indicator = button.querySelector<HTMLElement>(".bot-title-connection")!
    const name = indicator.previousElementSibling!
    el.style.width = "270px"
    const result = {
      labelHidden: getComputedStyle(indicator.firstElementChild!).display === "none",
      visibleName: name.getBoundingClientRect().width > 24,
      withinTitle: indicator.getBoundingClientRect().right <= button.getBoundingClientRect().right,
      tooltip: button.title
    }
    el.style.removeProperty("width")
    return result
  })
  assert.ok(compact.labelHidden && compact.visibleName && compact.withinTitle)
  assert.match(compact.tooltip, /招乎私聊在线/)
  await page.locator('[data-bot-row-key="im:group-b"]').click()
  await page.evaluate(() => {
    const f = (window as any).fixture
    Object.assign(f.workActivity[0], { version: 22, unread: true })
    Object.assign(f.activities[0], { version: 22, unread: true })
    f.personalIm[0].connected = false
    f.setView({ pinnedBotIds: [] })
    f.bump()
  })
  await privateDot.waitFor()
  await privateRow.click()
  await privateDot.waitFor({ state: "detached" })
  await title.locator('[data-connection="offline"]').waitFor()
  assert.equal(await connection.innerText(), "私聊离线")
  assert.ok(await connection.evaluate(node =>
    getComputedStyle(node, "::before").backgroundColor === getComputedStyle(node).color
  ))
  assert.equal(await header.getByRole("status").innerText(), "招乎私聊离线")
  assert.deepEqual(await layout(), connectedLayout)
  await page.evaluate(() => {
    const f = (window as any).fixture
    f.personalIm = []
    f.bump()
  })
  await connection.waitFor({ state: "detached" })
  assert.equal(await title.getAttribute("aria-describedby"), null)
  assert.deepEqual(await layout(), connectedLayout)
  // Only a group explicitly sharing this thread belongs in the main title.
  await page.evaluate(() => {
    const f = (window as any).fixture
    const group = f.groups.find((item: { id: string }) => item.id === "group-b")
    f.bots[0].threadContext = { mode: "connect_current", threadId: f.bots[0].threadId, revision: 1, groupScopeId: group.id }
    Object.assign(group, { contextMode: "connect_current", threadId: f.bots[0].threadId, state:"active", connected:true })
    f.bump()
  })
  await title.getByText("招乎群聊", { exact: true }).waitFor()
  assert.equal(await connection.count(), 1)
  console.log("PASS: private and shared thread titles, scoped group and DM status, and independent unread cursors")
}

async function main() {
  const dir = await mkdtemp(join(tmpdir(), "bot-im-conversation-"))
  const repo = process.cwd()
  let app: Awaited<ReturnType<typeof _electron.launch>> | undefined
  try {
    const result = await build({
      entryPoints: ["tests/fixtures/bots-im-conversation.tsx"],
      bundle: true,
      write: false,
      format: "iife",
      platform: "browser",
      jsx: "automatic",
      loader: { ".svg": "dataurl" },
      outfile: join(dir, "harness.js"),
      alias: { "@": resolve("src/renderer/src") },
      define: { "process.env.NODE_ENV": '"production"' },
      plugins: [
        {
          name: "isolate-unrelated-workbench",
          setup(b) {
            b.onResolve({ filter: /^\.\.\/store$/ }, a => {
              if (a.importer.endsWith("work-thread-summary.ts")) return { path: "@/lib/store", namespace: "fixture" }
            })
            b.onResolve(
              {
                filter:
                  /(?:^@\/lib\/(?:store|thread-context)$|^\.\/Bot[A-Z]|^@\/components\/chat\/(?:CustomModelDialog|ChatContainer)$)/
              },
              (a) => {
                if (
                  [
                    "./BotImConversation",
                    "./BotGroupAudienceMenu",
                    "./BotImGroupMembers",
                    "./BotConversationHeader",
                    "./BotProjectGuide",
                    "./BotConnectorSelect",
                    "./BotTemplateContents",
                    "./BotConversationDetails",
                    "./BotImConversationRows",
                    "./BotDeliveredFile",
                    "./BotFileMenu",
                    "./BotImFileShare",
                    "./BotBrowserPanel",
                    "./BotBrowserPages",
                    "./BotWorkReference",
                    "./BotQuestionHeader",
                    "./BotGroupPublicationNotice",
                    "./BotProjectConversationRows",
                    "./BotSchedulePanel",
                    "./BotScheduleEditor",
                    "./BotAvatar",
                    "./BotAppearancePicker",
                    "./BotRuntimeAvatar",
                    "./BotStorefrontIcon",
                    "./BotGroupAvatar",
                    "./BotDetailsPane",
                    "./BotContextBanner",
                    "./BotConversationList",
                    "./BotPanelDivider",
                    "./BotWorkPanel",
                    "./BotWorkStatus",
                    "./BotEditor",
                    "./BotWorkHeader",
                    "./BotWorkAttention",
                    "./BotWorkQuestions",
                    "./BotGroupQuestion",
                    "./BotTaskBrowser",
                    "./BotBrowserHelpCard",
                    "./BotFeaturePanel",
                    "./BotMemoryPanel",
                    "./BotExecutionDetailsToggle",
                    "./BotImChannelDialog",
                    "./BotMessageChannels",
                    "./BotImGroupConnection",
                    "./BotImBindingReceipt",
                    "./BotGroupChatStart",
                    "./BotGroupImportWorkPicker",
                    "./BotTaskWorkspaceButton"
                  ].includes(a.path)
                )
                  return
                return { path: a.path, namespace: "fixture" }
              }
            )
            b.onLoad({ filter: /.*/, namespace: "fixture" }, (a) => {
              let contents = ""
              if (a.path === "@/lib/store")
                contents = `import {create} from 'zustand';
                  export const selectThreadSummary=(state,id)=>state.threads.find(t=>t.thread_id===id);
                  export const useAppStore=create(set=>({
                    models:[],threads:[],mainView:'bots',showCustomizeView:false,
                    loadThreads:async()=>{window.fixture.calls.push(['load-threads'])},
                    addThreadSummary:thread=>set({threads:[thread]}),
                    selectThread:async id=>{window.fixture.calls.push(['select-thread',id]);set({mainView:'thread'})},
                    setMainView:mainView=>set({mainView})
                  }));`
              else if (a.path === "@/lib/thread-context")
                contents = `const state={messages:[],draftInput:'',draftAttachments:[],queuedMessages:[],pendingApprovals:[],coordinatorWorkers:[]};const context={initializeThread:()=>{},getThreadState:()=>({...state,messages:window.fixture.nativeMessages??state.messages}),getStreamData:()=>({isLoading:false,liveMessages:[]}),getThreadActions:id=>({setActiveTab:tab=>window.fixture.calls.push(['active-tab',id,tab]),setDraftInput:()=>{},setDraftAttachments:()=>{}}),subscribeToThreadState:()=>()=>{},subscribeToStream:()=>()=>{}};export const useThreadActions=()=>({});export const useThreadContext=()=>context;export const useThreadStateSummaries=()=>({});export const useThreadStateSelector=(id,selector)=>id?selector({...state,messages:window.fixture.nativeMessages??state.messages,historyLoading:window.fixture.executionReady===false,historyConversationPresence:window.fixture.executionReady===false?"unknown":"nonempty"}):null;`
              else if (a.path === "@/components/chat/ChatContainer")
                contents = `export const ChatContainer=({threadId,readOnlyReason})=><div data-testid="native-execution" data-thread={threadId}>{readOnlyReason}</div>;`
              else if (a.path === "./BotConversationTools")
                contents = `export const BotConversationTools=({children,conversationThreadId,executionDetails})=><div data-testid="execution-tools" data-thread={conversationThreadId} data-details={executionDetails}>{children}</div>;`
              else if (a.path === "./BotWorkPreview")
                contents = `export const isBotDetailsOverlay=()=>false; export const BotWorkPreview=({work,onOpen})=><button disabled={!work} onClick={onOpen}>打开任务对话</button>;export const isWorkDeletionPending=()=>false;export const BOT_WORK_DELETION_PENDING_MESSAGE="删除待完成";`
              else if (a.path === "./BotMessageFilePreview")
                contents = `export const BotMessageFilePreview=()=>null;`
              else if (a.path === "./BotConversation")
                contents = `export const BotConversation=({work,channelHint})=><div className="bot-conversation-content" data-testid="private-conversation" data-reach={channelHint?.label}><span>{work?.id==='work-a'?'任务对话：演示准备清单':'私人主对话'}</span></div>;`
              else
                contents = [
                  "BotSkillSelect", "BotUnlinkDialog", "BotWorkPreview",
                  "BotRecentActivity", "BotShareWorkResult", "BotTemplateLibrary",
                  "BotNameInput",
                  "BotGroupMembers",
                  "BotGroupConversation",
                  "BotNewChat",
                  "BotSectionEditor",
                  "BotRowMenu",
                  "BotProfileLabel",
                  "BotBrowserPanel",
                  "BotFilesPanel",
                  "BotWorkspaceMenu",
                  "BotAppearancePicker",
                  "BotAvatarEditor",
                  "BotDeleteDialog",
                  "BotMemoryPanel",
                  "BotSchedulePanel",
                  "BotGroupEditor",
                  "CustomModelDialog"
                ]
                  .map((n) => "export const " + n + "=({children})=><>{children}</>;")
                  .join("\n")
              return { contents, loader: "tsx", resolveDir: repo }
            })
          }
        }
      ]
    })
    const assets = process.env.BOT_TEST_APP_OUT
      ? join(process.env.BOT_TEST_APP_OUT, "renderer/assets")
      : null
    assert(assets, "Set BOT_TEST_APP_OUT to an isolated build for production CSS")
    const css = (await readdir(assets)).filter(
      (name) => name.startsWith("index-") && name.endsWith(".css")
    )
    await writeFile(
      join(dir, "index.html"),
      '<meta charset="UTF-8">' +
        css
          .map((name) => '<link rel="stylesheet" href="' + pathToFileURL(join(assets, name)) + '">')
          .join("") +
        '<style>html,body,#root{height:100%;margin:0}#root{display:flex}.bots-workspace{height:100%}</style><div id="root"></div><script>' +
        result.outputFiles.find((file) => file.path.endsWith(".js"))!.text +
        "</script><style>" +
        result.outputFiles
          .filter((file) => file.path.endsWith(".css"))
          .map((file) => file.text)
          .join("") +
        "</style>"
    )
    await writeFile(
      join(dir, "main.cjs"),
      `const {app,BrowserWindow,session}=require('electron');app.setPath('userData',${JSON.stringify(join(dir, "profile"))});app.whenReady().then(()=>{session.defaultSession.webRequest.onBeforeRequest((req,done)=>done({cancel:!req.url.startsWith('file:')&&!req.url.startsWith('data:')}));new BrowserWindow({show:true,width:1440,height:960,titleBarStyle:'hiddenInset',webPreferences:{backgroundThrottling:false}}).loadFile(${JSON.stringify(join(dir, "index.html"))})})`
    )
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    app = await _electron.launch({
      executablePath: createRequire(import.meta.url)("electron"),
      args: [join(dir, "main.cjs")],
      env,
      timeout: 15000
    })
    const page = await app.firstWindow(),
      errors: string[] = []
    page.setDefaultTimeout(10000)
    page.on("pageerror", (error) => {
      errors.push(error.message)
      console.error(error.stack)
    })
    await page.getByLabel("产品协作群消息记录").waitFor()
    await verifyGroupTitle(page)
    await verifyRoomSidebar(page)
    if (process.argv.includes("--private-sidebar")) {
      await verifyPrivateSidebar(page)
      assert.deepEqual(errors, [])
      return
    }
    await page.getByText("已整理好本周的项目进展。", { exact: true }).last().waitFor()
    await page.waitForFunction(() =>
      (window as any).fixture.reads.some((args: any[]) => args[0] === "im" && args[1] === "group-a")
    )
    assert(
      !(await page.evaluate(() => (window as any).fixture.reads)).some(
        (args: any[]) => args[0] === "bot"
      )
    )
    const compose = page.getByRole("textbox", {name:"发到「产品协作群」", exact:true})
    await compose.fill("产品群的补充")
    await compose.dispatchEvent("keydown", {key:"Enter", isComposing:true})
    assert.equal(await page.evaluate(() => (window as any).fixture.groupPosts.length), 0)
    await compose.press("Shift+Enter")
    assert((await compose.inputValue()).includes("\n"))
    await compose.press("Enter")
    await page.getByRole("alert").getByText("发送回执未收到").waitFor()
    assert.equal((await compose.inputValue()).trim(), "产品群的补充")
    await page.getByRole("button", { name: "发到「产品协作群」", exact: true }).click()
    await page.waitForFunction(() => (window as any).fixture.groupPosts.length === 2)
    const [firstPost, secondPost] = await page.evaluate(() => (window as any).fixture.groupPosts)
    assert.deepEqual(firstPost, secondPost)
    assert.equal(firstPost.id, "group-a")
    assert.equal(firstPost.text, "产品群的补充")
    assert.equal(await compose.inputValue(), "")
    const unread = (id: string) => page.locator(`[data-bot-row-key="im:${id}"] .bot-unread-dot`)
    await unread("group-a").waitFor({ state: "detached" })
    assert.equal(await unread("group-b").count(), 1)
    const imOrder = () =>
      page
        .locator('.bot-im-list [data-bot-row-key^="im:group-"]')
        .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-bot-row-key")))
    assert.deepEqual(
      await imOrder(),
      ["im:group-a", "im:group-b"],
      "Reading the selected row clears its dot without immediately moving it"
    )
    const artifacts = join(process.env.BOT_TEST_APP_OUT!, "artifacts")
    assert.equal(await page.getByRole("button", { name: "执行详情", exact: true }).count(), 0)
    await page.getByRole("button", { name: "查看执行过程", exact: true }).click()
    assert.equal(await page.getByTestId("native-execution").getAttribute("data-thread"), "im-a")
    assert.equal(await compose.count(),1)
    assert.equal(await page.getByTestId("execution-tools").getAttribute("data-details"), "true")
    assert.equal(
      await page
        .getByRole("button", { name: "收起执行过程", exact: true })
        .getAttribute("aria-pressed"),
      "true"
    )
    assert.equal(await page.getByRole("button", { name: "返回群聊", exact: true }).count(), 0)
    await page.getByRole("button", { name: "招乎群聊：体验优化小组", exact: true }).click()
    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="native-execution"]')?.getAttribute("data-thread") ===
        "im-b"
    )
    // Opening a group with execution details already enabled must acknowledge it too.
    await unread("group-b").waitFor({ state: "detached" })
    await page.evaluate(() => {
      const f = (window as any).fixture
      for (const group of f.groups) {
        group.activity.version++
        group.activity.unread = true
      }
      f.bump()
    })
    await page.waitForFunction(() =>
      (window as any).fixture.reads.some(
        ([kind, id, version]: any[]) => kind === "im" && id === "group-b" && version === 3
      )
    )
    await unread("group-b").waitFor({ state: "detached" })
    assert.equal(await unread("group-a").count(), 1)
    assert.equal(
      await page.evaluate(
        () => (window as any).fixture.calls.filter((call: any) => call.id === "group-b").length
      ),
      0,
      "Execution details must not load a second copy of the IM history just to mark it read"
    )
    // Native execution details wait for their own history, without fetching the IM feed twice.
    await page.evaluate(() => {
      const f = (window as any).fixture
      f.executionReady = false
      f.groups[1].activity.version++
      f.groups[1].activity.unread = true
      f.bump()
    })
    await unread("group-b").waitFor({ state: "visible" })
    await page.evaluate(() => {
      const f = (window as any).fixture
      f.executionReady = true
      f.bump()
    })
    await unread("group-b").waitFor({ state: "detached" })
    // Background updates stay unread until the window regains focus.
    await page.evaluate(() => {
      Object.defineProperty(document, "hasFocus", {
        configurable: true,
        value: Boolean.bind(null, false)
      })
      const f = (window as any).fixture
      f.groups[1].activity.version++
      f.groups[1].activity.unread = true
      f.bump()
    })
    await unread("group-b").waitFor({ state: "visible" })
    assert.equal(
      await page.evaluate(() =>
        (window as any).fixture.reads.some(
          ([kind, id, version]: any[]) => kind === "im" && id === "group-b" && version === 5
        )
      ),
      false
    )
    await page.evaluate(() => {
      delete (document as any).hasFocus
      window.dispatchEvent(new Event("focus"))
    })
    await unread("group-b").waitFor({ state: "detached" })
    await page.getByRole("button", { name: "招乎群聊：产品协作群", exact: true }).click()
    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="native-execution"]')?.getAttribute("data-thread") ===
        "im-a"
    )
    await unread("group-a").waitFor({ state: "detached" })
    await page.getByRole("button", { name: "收起执行过程", exact: true }).click()
    await page.getByLabel("产品协作群消息记录").waitFor({ state: "visible" })
    const taskSnapshot = previewTasks([
      {
        id: "im-task-a",
        botId: "bot",
        threadId: "im-a",
        state: "running",
        origin: { kind: "mock" },
        mockSource: { transport: "im", bindingId: "group-a" }
      },
      {
        id: "im-task-queued",
        botId: "bot",
        threadId: "im-a",
        state: "queued",
        origin: { kind: "mock" },
        mockSource: { transport: "im", bindingId: "group-a" }
      },
      {
        id: "other-group",
        botId: "bot",
        threadId: "im-b",
        state: "running",
        origin: { kind: "mock" },
        mockSource: { transport: "im", bindingId: "group-b" }
      },
      {
        id: "private",
        botId: "bot",
        threadId: "private",
        state: "queued",
        origin: { kind: "user" }
      },
      {
        id: "work",
        botId: "bot",
        threadId: "task-a",
        workId: "work-a",
        state: "running",
        origin: { kind: "mock" },
        mockSource: { transport: "im", bindingId: "group-a" }
      }
    ])
    await page.evaluate((tasks) => {
      const f = (window as any).fixture
      f.tasks = tasks
      f.bump()
    }, taskSnapshot)
    // New inbound turns wait outside the native execution thread. Do not duplicate
    // the IM feed, App drafts, another binding, an older grant or a rendered turn.
    const queue = page.getByRole("region", { name: "排队中的群消息" })
    assert.equal(await queue.count(), 0)
    await page.evaluate(() => {
      const f = (window as any).fixture, group = f.groups[0]
      const queued = f.tasks.find((task: any) => task.id === "im-task-queued")
      const im = (window as any).api.bots.im
      group.bindingVersion = 1
      group.activity.version++
      group.activity.unread = true
      im.setPublicationMode = async () => {}
      im.groupSpeakers = async (binding: string, version: number, ids: string[]) =>
        binding === group.id && version === 1
          ? Object.fromEntries(ids.map(id => [id, { kind: "member", name: "林晓", messageRoles: ["开发"] }]))
          : {}
      queued.message = "请确认本周上线计划"
      queued.createdAt = Date.now()
      const testInputs = [
        { message: "补充验收条件" },
        { threadId: "other-thread" },
        { mockSource: { ...queued.mockSource, grantVersion: 2 } },
        { mockSource: { ...queued.mockSource, bindingId: "group-b" } },
        { origin: { kind: "user", appGroupBindingId: group.id } },
        { origin: { kind: "work_result", workTitle: "后台结果" } },
        { workId: "task-a" }
      ]
      f.tasks.push(...testInputs.map((input, index) => ({
        ...queued, id: "extra-" + index, requestId: "input-" + index, message: "不应显示", ...input
      })))
      f.bump()
    })
    await queue.getByText("2 条群消息排队中").waitFor()
    await queue.getByText("请确认本周上线计划").waitFor()
    await queue.getByText("林晓").waitFor()
    assert.equal(await queue.getByText("补充验收条件").count(), 0)
    assert.equal(await unread("group-a").count(), 1)
    await queue.getByRole("button", { name: "展开" }).press("Enter")
    await queue.getByText("补充验收条件").waitFor()
    await unread("group-a").waitFor({ state: "detached" })
    await queue.getByRole("button", { name: "收起" }).click()
    await page.evaluate(() => {
      const f = (window as any).fixture
      f.nativeMessages = [{ role: "user", id: "request-im-task-queued" }]
      f.bump()
    })
    await queue.getByText("1 条群消息排队中").waitFor()
    await queue.getByText("补充验收条件").waitFor()
    assert.equal(await queue.getByText("请确认本周上线计划").count(), 0)
    await page.evaluate(() => {
      const f = (window as any).fixture
      const task = f.tasks.find((item: any) => item.id === "extra-0")
      f.tasks.push(...Array.from({ length: 13 }, (_, i) => ({
        ...task, id: "extra-bulk-" + i, requestId: "bulk-" + i, message: "长消息".repeat(100)
      })))
      f.groups[0].activity.version++
      f.groups[0].activity.unread = true
      f.bump()
    })
    await queue.getByText("14 条群消息排队中").waitFor()
    await queue.getByRole("button", { name: "展开" }).click()
    const list = queue.locator(".bot-im-queue-list")
    assert.equal(await list.locator("time").count(), 14)
    assert(await list.evaluate(el => el.scrollHeight > el.clientHeight && el.scrollWidth === el.clientWidth))
    // All rows have mounted but the newest is below the fold.
    await list.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    assert.equal(await unread("group-a").count(), 1)
    await list.evaluate(el => { el.scrollTop = el.scrollHeight })
    await unread("group-a").waitFor({ state: "detached" })
    // A previously visible tail cannot acknowledge a new arrival, even when still within the first page.
    await page.evaluate(() => {
      const f = (window as any).fixture
      const task = f.tasks.at(-1)
      f.tasks.push({ ...task, id: "extra-next", requestId: "next-input" })
      f.groups[0].activity.version++
      f.groups[0].activity.unread = true
      f.bump()
    })
    await queue.getByText("15 条群消息排队中").waitFor()
    await unread("group-a").waitFor({ state: "visible" })
    await page.evaluate(() => {
      const f = (window as any).fixture
      const task = f.tasks.at(-1)
      f.tasks.push(...Array.from({ length: 6 }, (_, i) => ({
        ...task, id: "extra-next-" + i, requestId: "next-input-" + i
      })))
      f.groups[0].activity.version++
      f.groups[0].activity.unread = true
      f.bump()
    })
    await queue.getByText("21 条群消息排队中").waitFor()
    assert.equal(await list.locator("time").count(), 20)
    await list.evaluate(el => { el.scrollTop = el.scrollHeight })
    assert.equal(await unread("group-a").count(), 1)
    await queue.getByRole("button", { name: "显示更多" }).click()
    assert.equal(await list.locator("time").count(), 21)
    await list.evaluate(el => { el.scrollTop = el.scrollHeight })
    await unread("group-a").waitFor({ state: "detached" })
    await page.evaluate(() => {
      const f = (window as any).fixture
      f.tasks = f.tasks.filter((task: any) => !task.id.startsWith("extra-"))
      f.bump()
    })
    await queue.waitFor({ state: "detached" })
    await page.evaluate(() => {
      const f = (window as any).fixture
      delete f.nativeMessages
      delete f.groups[0].bindingVersion
      delete (window as any).api.bots.im.setPublicationMode
      delete (window as any).api.bots.im.groupSpeakers
      f.bump()
    })
    await page.getByLabel("产品协作群消息记录").waitFor()
    console.log("PASS: native IM queue, author, read state, binding isolation and transcript deduplication")
    const groupForm = page.locator("form.bot-im-compose")
    const stopGroup = groupForm.getByRole("button", { name: "停止群内执行", exact: true })
    const sendGroup = groupForm.locator('button[type="submit"]')
    await stopGroup.waitFor()
    assert.equal(await stopGroup.getAttribute("type"), "button")
    assert.equal(await page.locator(".bot-im-execution-bar").count(), 0)
    assert(await groupForm.getByRole("status").filter({ hasText: "正在处理" })
      .evaluate(el => el.clientWidth <= 1 && el.clientHeight <= 1))
    assert.equal(await sendGroup.count(), 0)
    await compose.fill("   ")
    await compose.press("Enter")
    assert.equal(await sendGroup.count(), 0)
    assert.equal(await page.evaluate(() => (window as any).fixture.cancelled.length), 0)
    await compose.fill("保留这条补充")
    assert(await sendGroup.isEnabled())
    await page.screenshot({
      animations: "disabled",
      path: join(artifacts, "bot-im-execution-controls.png")
    })
    await stopGroup.click()
    await page.waitForFunction(() => (window as any).fixture.cancelled.length === 2)
    assert.equal(await compose.inputValue(), "保留这条补充")
    assert.equal(await page.evaluate(() => (window as any).fixture.groupPosts.length), 2)
    await compose.fill("")
    await sendGroup.waitFor()
    assert(await sendGroup.isDisabled())
    assert.deepEqual(await page.evaluate(() => (window as any).fixture.cancelled), [
      "im-task-a",
      "im-task-queued"
    ])
    await page
      .getByRole("button", { name: "停止群内执行", exact: true })
      .waitFor({ state: "detached" })
    await page.evaluate(() => {
      ;(window as any).fixture.tasks = []
      ;(window as any).fixture.backgroundThreads = ["im-b", "private", "task-a"]
      ;(window as any).fixture.bump()
    })
    // Other rooms, private chat and independent work must not create this room's stop control.
    await page.waitForTimeout(100)
    assert.equal(await page.getByRole("button", { name: "停止群内执行", exact: true }).count(), 0)
    await page.evaluate(() => {
      ;(window as any).fixture.backgroundThreads.push("im-a")
      ;(window as any).fixture.bump()
    })
    await page.getByRole("button", { name: "停止群内执行", exact: true }).waitFor()
    await page.getByRole("button", { name: "查看执行过程", exact: true }).click()
    await page.getByTestId("native-execution").waitFor()
    await page.getByRole("button", { name: "停止群内执行", exact: true }).click()
    await page
      .getByRole("button", { name: "停止群内执行", exact: true })
      .waitFor({ state: "detached" })
    assert.deepEqual(await page.evaluate(() => (window as any).fixture.stoppedBackgroundThreads), [
      "im-a"
    ])
    assert.deepEqual(await page.evaluate(() => (window as any).fixture.backgroundThreads), [
      "im-b",
      "private",
      "task-a"
    ])
    await page.getByRole("button", { name: "收起执行过程", exact: true }).click()

    await page.getByRole("tab", { name: "电脑", exact: true }).click()
    await page.waitForFunction(() =>
      (window as any).fixture.calls.some(
        (c: any[]) => c[0] === "browser" && c[1] === "work-work-a--bot"
      )
    )
    await page.screenshot({ animations: "disabled", path: join(artifacts, "bot-im-computer.png") })
    await page.getByRole("tab", { name: "详情", exact: true }).click()
    await page.screenshot({
      animations: "disabled",
      path: join(artifacts, "bot-im-group-light.png")
    })
    await page.getByRole("button", { name: "查看更早消息", exact: true }).click()
    await page.getByText("早些时候：我们先明确本周的演示范围。").waitFor()
    await page.evaluate(() => (window as any).fixture.bump())
    await page.getByText("早些时候：我们先明确本周的演示范围。").waitFor()
    assert.equal(await page.getByRole("button", { name: "查看更早消息", exact: true }).count(), 0)
    await page.getByRole("button", { name: "查看独立任务", exact: true }).click()
    await page.getByRole("button", { name: "打开任务对话", exact: true }).click()
    await page.getByTestId("private-conversation").getByText("任务对话：演示准备清单").waitFor()
    await page.evaluate(() => {
      const f = (window as any).fixture
      f.groups[0].activity.version++
      f.groups[0].activity.unread = true
      f.bump()
    })
    await unread("group-a").waitFor({ state: "visible" })
    assert.equal(
      await page.locator('[data-bot-row-key="im:group-a"]').getAttribute("data-selected"),
      "true"
    )
    const details = page.getByLabel("招乎群详情", { exact: true })
    await details.getByRole("heading", { name: "群内任务" }).waitFor()
    const taskHeader = page.locator(".bot-personal-header[data-task]")
    await taskHeader.getByRole("button", { name: "返回群聊「产品协作群」", exact: true }).waitFor()
    assert.equal(await details.getByText("返回主对话", { exact: true }).count(), 0)
    await taskHeader.getByRole("button", { name: "任务更多操作", exact: true }).click()
    await page.getByRole("button", { name: "在对话模式打开", exact: true }).click()
    const ordinary = page.getByTestId("ordinary-workbench")
    await ordinary.waitFor()
    await ordinary.getByRole("button", { name: "返回「产品协作群」的任务", exact: true }).getByText("产品协作群").waitFor()
    await ordinary.getByRole("heading", { name: "演示准备清单", exact: true }).waitFor()
    assert.equal(await ordinary.getByRole("button", { name: "任务更多操作" }).count(), 0)
    assert.deepEqual(await page.evaluate(() => (window as any).fixture.opened.at(-1)), ["expose", "bot", "work-a"])
    assert.ok((await page.evaluate(() => (window as any).fixture.calls)).some((c: any[]) => c[0] === "select-thread" && c[1] === "task-a"))
    await ordinary.getByRole("button", { name: "更多任务操作", exact: true }).click()
    await page.getByRole("button", { name: "工作目录：产品协作群 · 默认工作区", exact: true }).click()
    await page.getByText("产品协作群 · 默认工作区", { exact: true }).waitFor()
    await page.keyboard.press("Escape")
    await page.keyboard.press("Escape")
    await page.screenshot({ animations: "disabled", path: join(artifacts, "bot-im-task-ordinary-workbench.png") })
    await ordinary.getByRole("button", { name: "返回「产品协作群」的任务", exact: true }).click()
    await page.getByTestId("private-conversation").getByText("任务对话：演示准备清单").waitFor()
    await taskHeader.getByRole("button", { name: "返回群聊「产品协作群」", exact: true }).waitFor()
    assert.equal(await page.locator('[data-bot-row-key="im:group-a"]').getAttribute("data-selected"), "true")
    await taskHeader.getByRole("button", { name: "任务更多操作", exact: true }).click()
    await page.getByRole("button", { name: "完成任务", exact: true }).click()
    await taskHeader.getByRole("button", { name: "继续处理", exact: true }).waitFor()
    await page.screenshot({
      animations: "disabled",
      path: join(artifacts, "bot-im-task-scope.png")
    })
    await page.keyboard.press("Escape")
    await details.getByRole("tab", { name: "电脑", exact: true }).click()
    await page.waitForFunction(() =>
      (window as any).fixture.calls.some(
        (c: any[]) => c[0] === "browser" && c[1] === "work-work-a--bot"
      )
    )
    await details.getByRole("tab", { name: "详情", exact: true }).click()
    await taskHeader.getByRole("button", { name: "继续处理", exact: true }).click()
    await taskHeader.getByRole("button", { name: "继续处理", exact: true }).waitFor({ state: "detached" })
    await taskHeader.getByRole("button", { name: "任务更多操作", exact: true }).click()
    await page.getByRole("button", { name: "完成任务", exact: true }).waitFor()
    await page.keyboard.press("Escape")
    await taskHeader.getByRole("button", { name: "返回群聊「产品协作群」", exact: true }).click()
    await page.getByLabel("产品协作群消息记录").waitFor()
    await unread("group-a").waitFor({ state: "detached" })
    const groupSettings = details.getByRole("region", { name: "群聊设置", exact: true })
    assert.equal(await groupSettings.getByRole("button", { name: "关联项目", exact: true }).count(), 0)
    await page.evaluate(() => {
      ;(window as any).fixture.holdWork = true
    })
    await details.getByRole("button", { name: "进入任务：演示准备清单", exact: true }).click()
    await page.waitForFunction(() => typeof (window as any).fixture.releaseWork === "function")
    // The destination is still the group while its task details are loading.
    assert.equal(
      await details.getByRole("button", { name: "前往私人主对话", exact: true }).count(),
      0
    )
    await details.getByRole("button", { name: "返回群主对话", exact: true }).click()
    await page.evaluate(() => (window as any).fixture.releaseWork())
    await page.getByLabel("产品协作群消息记录").waitFor()
    assert.equal(await page.getByTestId("private-conversation").count(), 0)
    await details.getByRole("button", { name: "前往私人主对话", exact: true }).waitFor()
    await details.getByRole("button", { name: "管理记忆", exact: true }).click()
    await details.getByText("团队写作格式", { exact: true }).waitFor()
    await details.getByText("演示约定", { exact: true }).waitFor()
    assert.equal(await details.getByText("私人偏好", { exact: true }).count(), 0)
    assert.equal(await details.getByText("体验组约定", { exact: true }).count(), 0)
    await details.getByText("群内 · 产品协作群", { exact: true }).waitFor()
    // Memory is a detail subview; returning keeps the same group and restores keyboard focus.
    await details.getByRole("button", { name: "返回详情", exact: true }).click()
    await details.getByRole("button", { name: "管理记忆", exact: true }).waitFor()
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "管理记忆")
    await page.getByLabel("产品协作群消息记录").waitFor()
    await details.getByRole("button", { name: "管理记忆", exact: true }).click()
    await details.getByRole("button", { name: "编辑 演示约定", exact: true }).click()
    await details.getByRole("combobox", { name: "记忆使用范围", exact: true }).click()
    await page.getByRole("option", { name: "Bot 共享", exact: true }).click()
    await details.getByRole("button", { name: "保存", exact: true }).click()
    await details.getByText("演示约定", { exact: true }).waitFor()
    await page.screenshot({
      animations: "disabled",
      path: join(artifacts, "bot-im-memory-scope.png")
    })
    await details.getByRole("button", { name: "返回详情", exact: true }).click()
    await page.evaluate(() =>
      (window as any).fixture.setView({
        detailTab: "memory",
        activeWorkIdByBot: { bot: "previous-private-work" }
      })
    )
    await details.getByRole("button", { name: "前往私人主对话", exact: true }).click()
    await page.getByTestId("private-conversation").getByText("私人主对话").waitFor()
    const privateDetails = page
      .getByLabel("Bot 详情", { exact: true })
      .filter({ has: page.locator(".bot-profile") })
    await privateDetails.getByRole("region", { name: "Bot 设置", exact: true }).waitFor()
    await privateDetails.getByRole("button", { name: "管理记忆", exact: true }).click()
    await privateDetails.getByText("私人偏好", { exact: true }).waitFor()
    await privateDetails.getByText("群内 · 体验优化小组", { exact: true }).waitFor()
    await privateDetails.getByText("群内 · 本地方案讨论组", { exact: true }).waitFor()
    await privateDetails.getByText("群内 · 原群聊（记录不可用）", { exact: true }).waitFor()
    const memorySwitch = privateDetails.getByRole("switch", { name: "Bot 长期记忆" })
    assert(await memorySwitch.isChecked())
    await assertBotActionColor(memorySwitch)
    const memoryReads = await page.evaluate(() => (window as any).fixture.memoryReads.length)
    await page.evaluate(() => {
      const f = (window as any).fixture
      f.groups[1].title = "体验优化小组 · 产品与研发跨团队讨论、评审和复盘"
      f.groups[1].state = "revoked"
      f.bump()
    })
    await privateDetails
      .getByText("群内 · 体验优化小组 · 产品与研发跨团队讨论、评审和复盘（已解绑）", {
        exact: true
      })
      .waitFor()
    assert.equal(
      await page.evaluate(() => (window as any).fixture.memoryReads.length),
      memoryReads,
      "Group label updates reuse the snapshot, without re-reading memories or per-entry requests"
    )
    await privateDetails.screenshot({
      animations: "disabled",
      path: join(artifacts, "bot-memory-provenance.png")
    })
    await privateDetails.getByText("本地讨论约定", { exact: true }).scrollIntoViewIfNeeded()
    await privateDetails.screenshot({
      animations: "disabled",
      path: join(artifacts, "bot-memory-group-labels.png")
    })
    await privateDetails.getByRole("button", { name: "编辑 原群保留经验", exact: true }).click()
    await privateDetails
      .getByText("所属群：原群聊（记录不可用）。仅用于该群及其任务。", { exact: true })
      .waitFor()
    await privateDetails.getByRole("button", { name: "保存", exact: true }).click()
    await privateDetails.getByText("原群保留经验", { exact: true }).waitFor()
    assert.equal(
      await page.evaluate(() => "scope" in (window as any).fixture.memoryWrites.at(-1)),
      false,
      "Editing a retained group memory must not change its audience"
    )
    await page.evaluate(() => document.documentElement.classList.add("dark"))
    await assertBotActionColor(memorySwitch)
    assert.notEqual(await memorySwitch.locator("span").evaluate(el => getComputedStyle(el).backgroundColor),
      await memorySwitch.evaluate(el => getComputedStyle(el).backgroundColor))
    await privateDetails.screenshot({
      animations: "disabled",
      path: join(artifacts, "bot-memory-provenance-dark.png")
    })
    await page.evaluate(() => {
      document.documentElement.classList.remove("dark")
      const f = (window as any).fixture
      f.groups[1].title = "体验优化小组"
      f.groups[1].state = "active"
      f.bump()
    })
    await privateDetails.getByRole("button", { name: "返回详情", exact: true }).click()
    await privateDetails.getByRole("region", { name: "Bot 设置", exact: true }).waitFor()
    await page.waitForFunction(() => document.activeElement?.textContent?.trim() === "管理记忆")
    await page.getByTestId("private-conversation").getByText("私人主对话").waitFor()
    assert.equal(await page.getByRole("button", { name: /演示准备清单/ }).count(), 0)
    // A tall, portalled editor overlaps the native title-bar drag strip.
    // CDP clicks bypass native hit-testing, so also verify the exclusion regions.
    const previousSize = await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]
      const size = window.getContentSize()
      window.setContentSize(1440, 700)
      return size
    })
    await page.waitForFunction(() => window.innerHeight === 700)
    for (const closeWith of ["Close", "取消", "Escape"]) {
      await privateDetails.getByRole("button", { name: "职责与设置", exact: true }).click()
      const editor = page.getByRole("dialog", { name: "编辑 Bot", exact: true })
      await editor.waitFor()
      assert.equal(await editor.getByLabel("Bot 名称", { exact: true }).inputValue(), "招乎T")
      assert.equal(
        await editor.evaluate((element) =>
          getComputedStyle(element).getPropertyValue("-webkit-app-region")
        ),
        "no-drag"
      )
      assert.equal(
        await page
          .locator('[data-state="open"].fixed.inset-0')
          .evaluate((element) => getComputedStyle(element).getPropertyValue("-webkit-app-region")),
        "no-drag"
      )
      await editor.getByLabel("Bot 名称", { exact: true }).fill("未保存的名称")
      if (closeWith === "Escape") await page.keyboard.press("Escape")
      else await editor.getByRole("button", { name: closeWith, exact: true }).click()
      await editor.waitFor({ state: "detached" })
      await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "职责与设置")
    }
    await app.evaluate(({ BrowserWindow }, size) => {
      BrowserWindow.getAllWindows()[0].setContentSize(size[0], size[1])
    }, previousSize)
    console.log(
      "PASS: Bot editor X, Cancel and Escape dismiss without saving; modal excludes native drag regions"
    )
    await page.getByRole("button", { name: "更多 Bot 操作", exact: true }).click()
    assert.equal(await page.getByRole("button", { name: "模拟 IM 接入", exact: true }).count(), 0)
    const imMenuEntry = page
      .locator("[data-bot-popup]")
      .getByRole("button", { name: "消息渠道", exact: true })
    await imMenuEntry.waitFor()
    await page.screenshot({
      animations: "disabled",
      path: join(artifacts, "bot-im-menu.png")
    })
    const before = await page.evaluate(() => {
      const f = Reflect.get(window, "fixture")
      f.personalIm = [{ botId: "bot", connected: true, bindingId: "owner-dm", bindingVersion: 3, publicationMode: "sync_conversation" }]
      f.groups[0].publicationMode = "conversation_only"
      f.groups[1].publicationMode = "key_updates"
      ;(window as any).api.bots.im.setPublicationMode = async (botId: string, id: string, mode: string) => {
        const group = f.groups.find((g: any) => g.botId === botId && g.id === id)
        group.publicationMode = mode
        f.bump()
      }
      f.bump()
      return f.bindingListReads
    })
    await imMenuEntry.click()
    const channels = page.getByRole("dialog", { name: "消息渠道" })
    await channels.getByText(/独立招乎群 2/).first().waitFor()
    await channels.getByText("接收 Bot 回复、任务进展和交付文件", { exact: true }).waitFor()
    assert.equal(await page.getByTestId("private-conversation").getAttribute("data-reach"), null)
    assert.equal(await page.evaluate(() => Reflect.get(window, "fixture").bindingListReads), before)
    await channels.screenshot({ path: join(artifacts, "bot-message-channels.png"), animations: "disabled" })
    const selectedGroup = channels.locator(".bot-channel-row").filter({ hasText: "产品协作群" })
    await selectedGroup.getByText("仅同步对话", {exact:true}).waitFor()
    const editChannel = async () => {
      await selectedGroup.getByRole("button", { name: "管理产品协作群" }).click()
      await page.getByRole("menuitem", { name: "群设置与同步方式" }).click()
    }
    const backToChannels = async () => {
      await page.keyboard.press("Escape")
      await privateDetails.getByRole("button", { name: "消息渠道", exact: true }).click()
    }
    await editChannel()
    await page.getByText(/当前为「仅同步对话」/).waitFor()
    assert.equal(await page.getByRole("radio", { checked: true }).count(), 0)
    await page.getByRole("radio", { name: "关键更新", exact: true }).check()
    await backToChannels()
    await selectedGroup.getByText("关键更新", {exact:true}).waitFor()
    await channels.screenshot({ path: join(artifacts, "bot-channel-after.png"), animations: "disabled" })
    await editChannel()
    await page.getByRole("radio", { name: "关键更新", checked:true }).waitFor()
    await page.getByRole("dialog").screenshot({ path: join(artifacts, "bot-channel-checked.png"), animations: "disabled" })
    await backToChannels()
    await page.evaluate(() => { delete (window as any).api.bots.im.setPublicationMode })
    await channels.getByRole("button", { name: "管理招乎私聊" }).click()
    await page.getByRole("menuitem", { name: "管理私聊接入" }).waitFor()
    assert.equal(await page.getByRole("menuitem", { name: /同步方式/ }).count(), 0)
    await page.keyboard.press("Escape")
    await page.evaluate(() => {
      const f = Reflect.get(window, "fixture")
      for (let i = 0; i < 15; ++i)
        f.groups.push({ ...f.groups[0], id: "extra-" + i, threadId: "extra-thread-" + i,
          bindingId: "extra-binding-" + i, title: "很长的协作群名称".repeat(7) + i })
      f.bump()
    })
    const groupSearch = channels.getByRole("searchbox", { name: "搜索群聊" })
    await groupSearch.fill("名称14")
    assert.equal(await channels.getByRole("button", { name: /^管理很长/ }).count(), 1)
    assert(await channels.evaluate(el => el.scrollWidth <= el.clientWidth))
    await groupSearch.fill("")
    await channels.getByRole("button", { name: "加载更多群聊" }).click()
    assert.equal(await channels.getByRole("button", { name: /^管理很长/ }).count(), 14)
    await page.evaluate(() => {
      const f = Reflect.get(window, "fixture")
      f.groups.splice(2)
      f.personalIm = []
      f.bump()
    })
    await groupSearch.waitFor({state:"detached"})
    await channels.getByRole("button", { name: "接入记录" }).click()
    await page.getByRole("heading", { name: "将「招乎T」接入招乎", exact: true }).waitFor()
    const dialog = page.getByRole("dialog")
    const archive = dialog.locator("summary").filter({ hasText: "历史接入记录" })
    await archive.waitFor()
    assert.equal(await dialog.getByRole("button", { name: /删除.*接入记录/ }).count(), 0)
    assert.equal(await dialog.getByRole("region", { name: "当前接入" }).locator(".bot-im-connect-binding").count(), 1)
    await archive.click()
    await dialog.getByRole("button", { name: "删除已撤销测试群接入记录", exact: true }).waitFor()
    assert.equal(await dialog.getByRole("button", { name: "解除本群接入", exact: true }).count(), 1)
    assert.equal(await dialog.getByRole("button", { name: /删除.*接入记录/ }).count(), 2)
    await page.screenshot({
      animations: "disabled",
      path: join(artifacts, "bot-im-remove-binding.png")
    })
    await dialog.getByRole("button", { name: "删除已撤销测试群接入记录", exact: true }).click()
    await dialog.getByText("已撤销测试群", { exact: true }).waitFor({ state: "detached" })
    await dialog.getByRole("button", { name: "删除已过期测试群接入记录", exact: true }).click()
    await dialog.getByText("已过期测试群", { exact: true }).waitFor({ state: "detached" })
    await archive.waitFor({ state: "detached" })
    await page.keyboard.press("Escape")
    await privateDetails
      .getByRole("region", { name: "Bot 设置", exact: true })
      .getByRole("button", { name: "消息渠道", exact: true })
      .click()
    await channels.getByRole("button", { name: "接入群聊" }).click()
    await page.getByRole("heading", { name: "将「招乎T」接入招乎", exact: true }).waitFor()
    await dialog.getByRole("button", { name: "解除本群接入", exact: true }).waitFor()
    assert.equal(await dialog.getByRole("button", { name: /删除.*接入记录/ }).count(), 0)
    await page.keyboard.press("Escape")
    await page.keyboard.press("Escape")
    // A late history result cannot populate the next selected group.
    await page.evaluate(() => {
      ;(window as any).fixture.hold = true
    })
    await page.getByRole("button", { name: "招乎群聊：产品协作群", exact: true }).click()
    await page.waitForFunction(() => typeof (window as any).fixture.release === "function")
    await page.getByRole("button", { name: "招乎群聊：体验优化小组", exact: true }).click()
    await page
      .getByLabel("体验优化小组消息记录")
      .getByText("三个界面问题，已整理为改进清单。")
      .waitFor()
    await page.evaluate(() => (window as any).fixture.release())
    assert.equal(
      await page.getByLabel("体验优化小组消息记录").getByText("已整理好本周的项目进展。").count(),
      0
    )
    assert.equal(await details.getByRole("button", { name: /演示准备清单/ }).count(), 0)
    await details.getByRole("button", { name: "管理记忆", exact: true }).click()
    await details.getByText("演示约定", { exact: true }).waitFor()
    await details.getByText("体验组约定", { exact: true }).waitFor()
    assert.equal(await details.getByText("私人偏好", { exact: true }).count(), 0)
    await page.locator('.bot-im-header [data-connection="offline"]').getByText("群聊离线", { exact: true }).waitFor()
    assert.equal(await page.locator(".bot-im-header").getByRole("status").innerText(), "招乎群聊离线")
    await details.getByRole("button", { name: "返回详情", exact: true }).click()
    await page.evaluate(() => { (window as any).fixture.gatewayAvailable = false })
    const listsBefore = await page.evaluate(() => (window as any).fixture.bindingListReads)
    const groupConnection = page.getByRole("dialog")
    await details.getByRole("button", { name: /招乎群设置/ }).click()
    await groupConnection.getByRole("heading", { name: "招乎群设置 体验优化小组" }).waitFor()
    await groupConnection.getByText("暂时离线", { exact: true }).waitFor()
    await groupConnection.getByRole("button", { name: "去连接招乎" }).waitFor()
    assert.equal(await groupConnection.getByRole("radio").count(), 0)
    assert.equal(await groupConnection.getByRole("button", { name: /解除本群接入|重新接入本群/ }).count(), 0)
    await groupConnection.screenshot({ path: join(artifacts, "group-connection-offline.png"), animations: "disabled" })
    await page.evaluate(() => { const f = (window as any).fixture; f.gatewayAvailable = true; f.originalAccount = false })
    await groupConnection.getByRole("button", { name: "刷新本群连接" }).click()
    await groupConnection.getByText(/当前招乎账号没有连接这个群/).waitFor()
    assert.equal(await groupConnection.getByRole("button", { name: /解除本群接入|重新接入本群/ }).count(), 0)
    await page.evaluate(() => { (window as any).fixture.originalAccount = true })
    await groupConnection.getByRole("button", { name: "刷新本群连接" }).click()
    await groupConnection.getByRole("button", { name: "解除本群接入" }).waitFor()
    await page.keyboard.press("Escape")
    await page.getByRole("textbox", {name:"发到「体验优化小组」"}).fill("离线草稿")
    assert(await page.getByRole("button", { name: "发到「体验优化小组」", exact: true }).isDisabled())
    await details.getByRole("button", { name: /招乎群设置/ }).click()
    await groupConnection.getByRole("button", { name: "解除本群接入" }).click()
    await groupConnection.getByRole("button", { name: "取消", exact: true }).click()
    await groupConnection.getByRole("button", { name: "解除本群接入" }).click()
    await groupConnection.getByRole("button", { name: "确认解除" }).click()
    await groupConnection.getByText("已解除接入", { exact: true }).waitFor()
    await groupConnection.getByRole("button", { name: "重新接入本群" }).waitFor()
    await groupConnection.screenshot({ path: join(artifacts, "group-connection-revoked.png"), animations: "disabled" })
    await page.keyboard.press("Escape")
    await page.getByText("接入已解除，历史消息仍可查看", { exact: true }).waitFor()
    assert.equal(await page.getByRole("textbox", {name:"发到「体验优化小组」"}).count(), 0)
    const historicRoutines = details.getByRole("region", { name: "例行任务" })
    await historicRoutines.getByText("暂无历史例行任务", { exact: true }).waitFor()
    await page.evaluate(() => {
      const f = (window as any).fixture
      f.schedules = [{ id: "archived-routine", botId: "bot", audienceKey: "im:group-b", version: 1,
        name: "群日程历史", message: "整理本周事项", frequency: "weekly", weekday: 5, runAtTime: "17:00",
        timezone: "Asia/Shanghai", enabled: false, nextRunAt: null }]
      f.bump()
    })
    await historicRoutines.getByRole("button", { name: "查看例行任务" }).click()
    const routineDetails = page.getByRole("dialog", { name: "例行任务详情", exact: true })
    assert.equal(await routineDetails.getByRole("textbox", { name: "名称", exact: true }).inputValue(), "群日程历史")
    assert.equal(await routineDetails.getByRole("textbox", { name: "名称", exact: true }).isDisabled(), true)
    assert.equal(await routineDetails.getByRole("button", { name: /^(保存|删除)$/ }).count(), 0)
    await routineDetails.getByRole("button", { name: "关闭详情" }).click()
    assert.equal(await historicRoutines.getByRole("button", { name: "启用例行任务" }).count(), 0)
    await page.evaluate(() => document.documentElement.classList.add("dark"))
    await page.screenshot({
      animations: "disabled",
      path: join(artifacts, "bot-im-group-dark.png")
    })
    await page.getByRole("button", { name: "招乎群聊：产品协作群", exact: true }).click()
    await page.getByRole("button", { name: /打开招乎群设置$/ }).click()
    await groupConnection.getByRole("heading", { name: "招乎群设置 产品协作群" }).waitFor()
    await groupConnection.getByText("已连接招乎", { exact: true }).waitFor()
    assert.equal(await groupConnection.getByText("本人私聊", { exact: true }).count(), 0)
    assert.equal(await groupConnection.getByText("已撤销测试群").count(), 0)
    assert.equal(await page.evaluate(() => (window as any).fixture.bindingListReads), listsBefore)
    await groupConnection.screenshot({ path: join(artifacts, "group-connection-online-dark.png"), animations: "disabled" })
    await page.keyboard.press("Escape")
    await page.getByLabel("产品协作群消息记录").waitFor()
    // Recoverable local read failure and retry, without falling back to private chat.
    await page.evaluate(() => {
      const f = (window as any).fixture
      f.fail = true
      f.groups[0].activity.version++
      f.groups[0].activity.unread = true
      f.bump()
    })
    await page.getByRole("alert").getByText("本地记录读取失败", { exact: false }).waitFor()
    assert.equal(
      await unread("group-a").count(),
      1,
      "A failed refresh must not acknowledge an unseen version"
    )
    await page.evaluate(() => {
      ;(window as any).fixture.fail = false
    })
    await page.getByRole("button", { name: "重试", exact: true }).click()
    await page.waitForFunction(() => !document.querySelector('.bot-im-transcript [role="alert"]'))
    if (await page.getByRole("button", { name: "查看新消息", exact: true }).isVisible())
      await page.getByRole("button", { name: "查看新消息", exact: true }).click()
    await unread("group-a").waitFor({ state: "detached" })
    await page.evaluate(() => document.documentElement.classList.remove("dark"))
    await page.setViewportSize({ width: 1100, height: 820 })
    await page.screenshot({
      animations: "disabled",
      path: join(artifacts, "bot-im-group-compact.png")
    })
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
      false
    )
    // File cards use the same compact component as private/work conversations.
    await page.evaluate(() => {
      const f = (window as any).fixture
      for (const [index, state] of ["sending", "sent", "failed", "unknown"].entries()) {
        const file = {
          filePath: `/workspace/report-${index}.docx`,
          attachmentPath: `/workspace/.bot-deliveries/hash/report-${index}.docx`,
          name: `report-${index}.docx`,
          size: 28672
        }
        f.latest.push({
          id: `attachment-${index}`,
          kind: "bot",
          text: "",
          senderId: "Bot",
          state,
          createdAt: Date.now() + index,
          threadId: "im-a",
          files: [file],
          delivery: { id: `attachment-${index}`, file, state, progress: 43 }
        })
      }
      f.bump()
    })
    await page.getByText("上传中 43%", { exact: true }).waitFor()
    await page.getByText("已送达招乎", { exact: true }).waitFor()
    await page.getByText("送达待核对 · 请查看招乎", { exact: true }).waitFor()
    assert.equal(await page.getByRole("button", { name: /重试发送/ }).count(), 1)
    await page.getByRole("button", { name: "重试发送 report-2.docx" }).scrollIntoViewIfNeeded()
    await page.screenshot({
      animations: "disabled",
      path: join(artifacts, "bot-im-file-delivery.png")
    })
    await page.getByRole("button", { name: "重试发送 report-2.docx" }).click()
    await page.getByText("等待发送到招乎", { exact: true }).waitFor()
    assert.equal(await page.getByRole("button", { name: /重试发送/ }).count(), 0)
    assert.equal(await page.getByText("已送达招乎", { exact: true }).count(), 1)
    // A task card in the group feed must retain its task identity for native export.
    await page.evaluate(() => {
      const f = (window as any).fixture
      const file = {
        filePath: "/selected-project/任务报告.xlsx",
        attachmentPath: "/selected-project/.bot-deliveries/hash/任务报告.xlsx",
        name: "任务报告.xlsx",
        size: 1024
      }
      f.latest.push({
        id: "task-attachment",
        kind: "bot",
        text: "",
        senderId: "Bot",
        state: "sent",
        createdAt: Date.now() + 10,
        workId: "work-a",
        threadId: "task-a",
        files: [file],
        delivery: { id: "task-attachment", file, state: "sent", progress: 100 }
      })
      f.bump()
    })
    await page.getByRole("button", { name: "保存 任务报告.xlsx", exact: true }).click()
    assert.deepEqual(await page.evaluate(() => (window as any).fixture.exported), [
      ["bot", "group-a", "/selected-project/.bot-deliveries/hash/任务报告.xlsx", "work-a", "任务报告.xlsx"]
    ])
    await page.getByRole("button", { name: "保存 report-1.docx", exact: true }).click()
    assert.deepEqual(await page.evaluate(() => (window as any).fixture.exported[1]), [
      "bot",
      "group-a",
      "/workspace/.bot-deliveries/hash/report-1.docx",
      undefined,
      "report-1.docx"
    ])
    await page.getByRole("button", { name: "招乎群聊：体验优化小组", exact: true }).click()
    await page.getByText("接入已解除，历史消息仍可查看", { exact: true }).waitFor()
    assert.equal(await page.locator(".bot-delivered-file").count(), 0)
    // A read-only transcript has no input. Keep the stop action in its existing notice.
    await page.evaluate(() => {
      const f = (window as any).fixture
      f.backgroundThreads = ["im-b"]
      f.bump()
    })
    await page.locator(".bot-im-composer-note").getByRole("button", { name: "停止群内执行" }).waitFor()
    assert.equal(await groupForm.count(), 0)

    // Real sidebar controls: pin order, unread priority, retained selection and history.
    await page.evaluate(() => {
      const f = (window as any).fixture,
        now = Date.now()
      f.setView({
        selectedId: "bot",
        imConversationId: null,
        imHistoryCollapsed: true,
        pinnedImConversationIds: [],
        hiddenImConversationIds: [],
        sidebarWidth: 280
      })
      f.tasks = []
      f.backgroundThreads = []
      Object.assign(f.groups[0], { state: "active", connected: true })
      Object.assign(f.groups[0].activity, { unread: false, updatedAt: now - 60000 })
      Object.assign(f.groups[1], { state: "active" }) // offline still belongs in active list
      Object.assign(f.groups[1].activity, { unread: true, updatedAt: now - 180000, version: 20 })
      f.groups.push({
        ...f.groups[0],
        id: "group-c",
        bindingId: "remote-c",
        threadId: "im-c",
        title: "需求评审群",
        activity: {
          kind: "im",
          id: "group-c",
          version: 20,
          unread: true,
          updatedAt: now - 120000,
          preview: "请确认本次演示范围。"
        }
      })
      f.groups.push({
        ...f.groups[0],
        id: "group-old",
        bindingId: "remote-old",
        threadId: "im-old",
        state: "revoked",
        activity: {
          kind: "im",
          id: "group-old",
          version: 1,
          unread: false,
          updatedAt: now,
          preview: "历史接入记录"
        }
      })
      f.bump()
    })
    const waitOrder = async (ids: string[]) =>
      page
        .waitForFunction((expected) => {
          const actual = [
            ...document.querySelectorAll('.bot-im-list [data-bot-row-key^="im:group-"]')
          ].map((row) => row.getAttribute("data-bot-row-key"))
          return JSON.stringify(actual) === JSON.stringify(expected.map((id) => `im:${id}`))
        }, ids)
        .catch(async (error) => {
          console.error("Sidebar order mismatch", {
            expected: ids,
            actual: await imOrder(),
            history: await page.locator(".bot-im-history-toggle").getAttribute("aria-expanded")
          })
          await page.screenshot({ path: join(artifacts, "bot-sidebar-failure.png") })
          throw error
        })
    await waitOrder(["group-c", "group-b", "group-a"])
    assert.equal(
      await page
        .getByRole("button", { name: "已解绑 · 1", exact: true })
        .getAttribute("aria-expanded"),
      "false"
    )
    await page.locator('[data-bot-row-key="im:group-a"]').hover()
    await page.getByRole("button", { name: "产品协作群 的操作", exact: true }).click()
    await page.getByRole("menuitem", { name: "置顶", exact: true }).click()
    await waitOrder(["group-a", "group-c", "group-b"])
    await page.locator('[data-bot-row-key="im:group-c"]').click()
    await unread("group-c").waitFor({ state: "detached" })
    await waitOrder(["group-a", "group-c", "group-b"])
    await page.getByRole("button", { name: "返回 Bot 主对话", exact: true }).click()
    await waitOrder(["group-a", "group-b", "group-c"])
    // Marking read is local view state and does not open or execute a group.
    await page.locator('[data-bot-row-key="im:group-b"]').click({ button: "right" })
    await page.evaluate(() => {
      const f = (window as any).fixture
      f.groups[2].activity.version++
      f.groups[2].activity.unread = true
      f.bump()
    })
    await unread("group-c").waitFor({ state: "visible" })
    assert.deepEqual(
      await imOrder(),
      ["im:group-a", "im:group-b", "im:group-c"],
      "A new message must not reorder rows under an open menu"
    )
    await page.getByRole("menuitem", { name: "标为已读", exact: true }).click()
    await unread("group-b").waitFor({ state: "detached" })
    await waitOrder(["group-a", "group-c", "group-b"])
    await page.getByTestId("private-conversation").waitFor()
    // An explicit user question remains pending after its blue dot clears.
    await page.evaluate(() => {
      const f = (window as any).fixture
      f.tasks = [
        {
          id: "question-c",
          botId: "bot",
          threadId: "im-c",
          state: "waiting_user",
          createdAt: 1,
          updatedAt: 1,
          origin: { kind: "mock" },
          mockSource: { transport: "im", bindingId: "group-c" }
        }
      ]
      f.groups[2].activity.version++
      f.groups[2].activity.unread = true
      f.bump()
    })
    await page.locator('[data-bot-row-key="im:group-c"]').click()
    await unread("group-c").waitFor({ state: "detached" })
    await page
      .locator('[data-bot-row-key="im:group-c"] .bot-im-row-caption')
      .getByText(/待你处理/)
      .waitFor()
    await page.screenshot({
      animations: "disabled",
      path: join(artifacts, "bot-sidebar-active.png")
    })
    // Revocation demotes even a pinned room, without removing its messages or merging same-name rooms.
    await page.evaluate(() => {
      const f = (window as any).fixture
      f.groups[0].state = "revoked"
      f.bump()
    })
    await waitOrder(["group-c", "group-b"])
    await page.getByRole("button", { name: "已解绑 · 2", exact: true }).click()
    await waitOrder(["group-c", "group-b", "group-old", "group-a"])
    await page.locator('[data-bot-row-key="im:group-old"]').click({ button: "right" })
    await page.getByRole("menuitem", { name: "从侧边栏隐藏", exact: true }).click()
    await waitOrder(["group-c", "group-b", "group-a"])
    await page.getByRole("button", { name: "搜索 Bot", exact: true }).click()
    await page.getByRole("textbox", { name: "搜索 Bot", exact: true }).fill("产品协作群")
    await waitOrder(["group-old", "group-a"])
    await page.locator('[data-bot-row-key="im:group-old"]').click({ button: "right" })
    await page.getByRole("menuitem", { name: "显示在侧边栏", exact: true }).click()
    await page.getByRole("textbox", { name: "搜索 Bot", exact: true }).fill("招乎T")
    await waitOrder(["group-c", "group-b", "group-old", "group-a"])
    await page.getByRole("textbox", { name: "搜索 Bot", exact: true }).fill("")
    await page.locator('[data-bot-row-key="im:group-a"]').click()
    await page.getByText("接入已解除，历史消息仍可查看", { exact: true }).waitFor()
    await page.getByRole("button", { name: "查看独立任务", exact: true }).first().click()
    await page.getByRole("button", { name: "打开任务对话", exact: true }).click()
    await page.getByTestId("private-conversation").getByText("任务对话：演示准备清单").waitFor()
    await page.locator(".bot-personal-header[data-task]").getByRole("button", { name: "返回群聊「产品协作群」", exact: true }).click()
    await page.getByLabel("产品协作群消息记录").waitFor()
    assert.equal(
      await page.locator('[data-bot-row-key="im:group-a"]').getAttribute("data-selected"),
      "true"
    )
    await page.screenshot({
      animations: "disabled",
      path: join(artifacts, "bot-sidebar-history.png")
    })
    // While reading older messages, new content stays unread until explicitly revealed.
    await page.getByLabel("产品协作群消息记录").evaluate((element) => {
      element.scrollTop = 0
      element.dispatchEvent(new Event("scroll"))
    })
    await page.evaluate(() => {
      const f = (window as any).fixture
      f.latest.push({
        id: "new-at-bottom",
        kind: "bot",
        senderId: "Bot",
        text: "新的交付已准备好。",
        state: "sent",
        createdAt: Date.now() + 1000
      })
      f.groups[0].activity.version++
      f.groups[0].activity.unread = true
      f.bump()
    })
    await page.getByRole("button", { name: "查看新消息", exact: true }).waitFor()
    await page.getByText("新的交付已准备好。", { exact: true }).waitFor({ state: "attached" })
    assert.equal(await unread("group-a").count(), 1)
    await page.getByRole("button", { name: "查看新消息", exact: true }).click()
    await unread("group-a").waitFor({ state: "detached" })
    await page.getByText("新的交付已准备好。", { exact: true }).waitFor()
    // Bot conversations above the IM section use the same read priority, within existing sections/pins.
    await page.evaluate(() => {
      const f = (window as any).fixture,
        now = Date.now()
      f.bots.push(
        { ...f.bots[0], id: "bot-recent", name: "文档助手", threadId: "private-recent" },
        { ...f.bots[0], id: "bot-unread", name: "项目助手", threadId: "private-unread" }
      )
      f.activities.push(
        {
          kind: "bot",
          id: "bot-recent",
          unread: false,
          updatedAt: now,
          version: 1,
          preview: "[文件] prd.md"
        },
        {
          kind: "bot",
          id: "bot-unread",
          unread: true,
          updatedAt: now - 60000,
          version: 1,
          preview: "评审清单已准备好。"
        }
      )
      f.bump()
    })
    const botOrder = () =>
      page
        .locator('.bots-list [data-bot-row-key^="bot:"]')
        .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-bot-row-key")))
    await page.locator('[data-bot-row-key="bot:bot-unread"]').waitFor()
    assert.deepEqual(await botOrder(), ["bot:bot-unread", "bot:bot-recent", "bot:bot"])
    await page.locator('[data-bot-row-key="bot:bot-unread"]').click()
    await page
      .locator('[data-bot-row-key="bot:bot-unread"] .bot-unread-dot')
      .waitFor({ state: "detached" })
    assert.deepEqual(await botOrder(), ["bot:bot-unread", "bot:bot-recent", "bot:bot"])
    await page.locator('[data-bot-row-key="im:group-c"]').click()
    await page.waitForFunction(
      () =>
        document
          .querySelector('.bots-list [data-bot-row-key^="bot:"]')
          ?.getAttribute("data-bot-row-key") === "bot:bot-recent"
    )
    // Archiving the serving Bot cannot hide the group's retained history.
    await page.evaluate(() => {
      const f = (window as any).fixture
      f.bots[0].archived = true
      f.bump()
    })
    await page.locator('[data-bot-row-key="im:group-c"]').waitFor()
    await page
      .locator('[data-bot-row-key="im:group-c"] .bot-im-row-caption')
      .getByText(/Bot 已归档/)
      .waitFor()
    // Local deletion is available only after unbinding, in both sidebar menus.
    await page.locator('[data-bot-row-key="im:group-b"]').click({ button: "right" })
    assert.equal(await page.getByRole("menuitem", { name: "删除会话", exact: true }).count(), 0)
    await page.keyboard.press("Escape")
    await page.evaluate(() => {
      const f = (window as any).fixture
      f.bots[0].archived = false
      f.setView({
        selectedId: "bot",
        imConversationId: "group-a",
        imHistoryCollapsed: false,
        activeImWorkIdByConversation: { "group-a": "work-a" }
      })
      f.bump()
    })
    await page.getByTestId("private-conversation").getByText("任务对话：演示准备清单").waitFor()
    const deletedRow = page.locator('[data-bot-row-key="im:group-a"]')
    await deletedRow.click({ button: "right" })
    await page.getByRole("menuitem", { name: "删除会话", exact: true }).click()
    const deletion = page.getByRole("dialog", { name: "删除「产品协作群」的会话？", exact: true })
    await deletion.getByRole("button", { name: "取消", exact: true }).click()
    await deletion.waitFor({ state: "detached" })
    await deletedRow.waitFor()
    await page.waitForFunction(
      () => (document.activeElement as HTMLElement)?.dataset.botRowKey === "im:group-a"
    )
    await deletedRow.hover()
    await deletedRow
      .locator("..")
      .getByRole("button", { name: "产品协作群 的操作", exact: true })
      .click()
    await page.screenshot({
      path: join(artifacts, "bot-im-delete-menu.png"),
      animations: "disabled"
    })
    await page.getByRole("menuitem", { name: "删除会话", exact: true }).click()
    await deletion.getByText(/永久移除此会话，无法撤销/).waitFor()
    await deletion.screenshot({
      path: join(artifacts, "bot-im-delete-confirm.png"),
      animations: "disabled"
    })
    // A bind-state update while the confirmation is open must also prevent deletion.
    await page.evaluate(() => {
      const f = (window as any).fixture
      f.groups[0].state = "active"
      f.bump()
    })
    await deletion.getByRole("button", { name: "删除会话", exact: true }).click()
    await deletion.waitFor({ state: "detached" })
    assert.equal(await deletedRow.count(), 1)
    await page.evaluate(() => {
      const f = (window as any).fixture
      f.groups[0].state = "revoked"
      f.bump()
    })
    await deletedRow.click({ button: "right" })
    await page.getByRole("menuitem", { name: "删除会话", exact: true }).click()
    await deletion.getByRole("button", { name: "删除会话", exact: true }).click()
    await deletedRow.waitFor({ state: "detached" })
    await page
      .getByTestId("private-conversation")
      .getByText("私人主对话", { exact: true })
      .waitFor()
    assert.equal(await page.getByRole("button", { name: /演示准备清单/ }).count(), 0)
    await deletion.waitFor({ state: "detached" })
    await page.waitForFunction(() => getComputedStyle(document.body).pointerEvents !== "none")
    await page.screenshot({ path: join(artifacts, "bot-im-deleted.png"), animations: "disabled" })
    await page.getByText("已从列表删除会话", { exact: true }).waitFor()
    assert.equal(await page.getByRole("button", { name: "撤销", exact: true }).count(), 0)
    assert.deepEqual(
      await page.evaluate(
        () =>
          JSON.parse(localStorage.getItem("cmb-bots-view-v1")!).state.hosts.local
            .deletedImConversationIds
      ),
      ["group-a"]
    )
    await page.reload()
    await page.getByTestId("private-conversation").waitFor()
    await page.evaluate(() => {
      const f = (window as any).fixture
      f.groups[0].state = "revoked"
      f.groups[0].activity.version += 100 // later receipts must not bring a deleted, unbound room back
      f.bump()
    })
    await deletedRow.waitFor({ state: "detached" })
    await page.getByRole("button", { name: "搜索 Bot", exact: true }).click()
    await page.getByRole("textbox", { name: "搜索 Bot", exact: true }).fill("产品协作群")
    assert.equal(await deletedRow.count(), 0)
    await page.getByRole("textbox", { name: "搜索 Bot", exact: true }).fill("")
    // Retained tasks keep their group context without restoring the deleted sidebar entry.
    await page.evaluate(() =>
      (window as any).fixture.setView({
        selectedId: "bot",
        imConversationId: "group-a",
        activeImWorkIdByConversation: { "group-a": "work-a" }
      })
    )
    await page.getByTestId("private-conversation").getByText("任务对话：演示准备清单").waitFor()
    assert.equal(await deletedRow.count(), 0)
    await page.locator(".bot-personal-header[data-task]").getByRole("button", { name: "返回群聊「产品协作群」", exact: true }).click()
    await page
      .getByLabel("产品协作群消息记录")
      .getByText("已整理好本周的项目进展。", { exact: true })
      .last()
      .waitFor()
    assert.equal(await deletedRow.count(), 0)
    assert.deepEqual(
      await page.evaluate(
        () =>
          JSON.parse(localStorage.getItem("cmb-bots-view-v1")!).state.hosts.local
            .deletedImConversationIds
      ),
      ["group-a"]
    )
    console.log(
      "PASS: revoked-only group deletion, cancellation, state-change guard, no undo, persistence and retained task return without restoring the list entry"
    )
    await page.locator('.bot-im-header [data-connection="revoked"]').waitFor()
    await verifyPrivateSidebar(page)
    assert.deepEqual(errors, [])
    console.log(
      "PASS: IM group workspace routing, private/work return links, scoped read state, paging, late responses, offline/revoked history, management, retry and light/dark/compact layout"
    )
  } finally {
    await app?.close()
    await rm(dir, { recursive: true, force: true })
  }
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
