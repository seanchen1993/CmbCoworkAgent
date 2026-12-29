/** Real project router, header, sidebar, work preview and scoping. Synthetic host and transcript. */
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { readFile, readdir } from "node:fs/promises"
import { resolve } from "node:path"
import { build } from "esbuild"
import { chromium } from "playwright"
import { compile } from "@tailwindcss/node"
import { Scanner } from "@tailwindcss/oxide"

async function main() {
  const base = resolve("src/renderer/src")
  const bots = resolve(base, "components/bots")
  const bundle = await build({
    stdin: {
      resolveDir: resolve("."),
      loader: "tsx",
      contents: `
import {createRoot} from "react-dom/client"
import {BoardBotConversation} from "@/components/bots/BoardBotConversation"
import {ProjectZhaohuBadge} from "@/components/task-board/ProjectZhaohuBadge"
import {useBotViewStore} from "@/components/bots/view-store"
const root = createRoot(document.getElementById("root"))
const bot = {id:"owner",name:"小明"+ "助手".repeat(22),threadId:"private",shape:"drop",color:"#15af93",version:1}
const state = window.fixture = {calls:[], opened:[], view:()=>useBotViewStore.getState().hosts.local}
const config = id=>({projectId:id,spaceId:"space-"+id,mainThreadId:id==="D"&&!state.prepared?null:"main-"+id,defaultBotId:bot.id,
  imChannels:id==="C"?[{channelType:"group",bindingId:"bound",externalBindingId:"remote",state:"active",label:"支付协作群",connected:true},
    {channelType:"dm",bindingId:"personal",publicationMode:"key_updates",syncEnabled:true,state:"active",connected:true}]:
    state.connectedProject===id?[{channelType:"group",bindingId:"project-new",externalBindingId:"project-wire",state:"active",
      label:state.newGroup.groupName,connected:true}]:[]})
const make = (id,n)=>({botId:bot.id,id:id+n,projectId:id,spaceId:"space-"+id,
  threadId:"work-"+id+n,parentThreadId:"main-"+id,goal:"检查项目 "+id+" 的文件",
  title:id+" 项目任务 "+n,state:"active",boardStatus:n===1?"blocked":"in_progress",threadInitialized:n!==2,createdAt:123,updatedAt:234,
  ...(n===1?{blockedInfo:{kind:"user_input"},activity:{updatedAt:234}}:{})})
const rows=["A","B","C"].flatMap(id=>Array.from({length:18},(_,n)=>make(id,n)))
const schedules=["A","B","private"].map(id=>({id,botId:bot.id,name:id+" 每周自检",enabled:true,
  trigger:{kind:"interval",everyMs:60000},audienceKey:id==="private"?"desktop":"space:space-"+id}))
const client={hostId:"local",im:{
  status:async()=>({scope:"test",available:true,connected:true,groupCreation:true}),
  list:async()=>({items:state.connectedProject?[{...state.newGroup.selection,spaceProjectId:state.connectedProject,
    botId:bot.id,kind:"group",id:"project-wire",state:"active",version:1,createdAt:new Date().toISOString()}]:[],before:null}),
  createGroup:async input=>{
    state.newGroup=input
    if(input.selection.replaceBindingId) return {status:"failed",message:"原群接入已变化。"}
    state.connectedProject=input.selection.projectId
    return {status:"connected",bindingId:"project-wire",conversationId:"project-new"}
  }
},subscribe:()=>()=>{},markRead:async()=>{},
  snapshot:async()=>({host:{id:"local"},revision:1,bots:[bot],activities:[],groups:[],tasks:[],schedules,
    imAttention:"dm",
    imConversations:[{id:"bound",botId:bot.id,spaceProjectId:"C",threadId:"main-C",state:"active",publicationMode:state.mode ?? "sync_conversation"}]}),
  board:{
    pendingQuestion:async id=>({kind:"question",workId:id,taskId:"task-"+id,workTitle:"项目提问",
      request:{requestId:"question-"+id,questions:[{question:"请选择格式"}]}}),
    answerQuestion:async (...args)=>{state.answered=args}
  },
  projectConfig:{get:async id=>config(id),ensureMainThread:async id=>{
    if(id==="D"){
      state.prepared=(state.prepared||0)+1
      if(state.changedOwner) return {...config(id),defaultBotId:"another"}
    }
    return config(id)
  }},
  listFiles:async(...args)=>{const thread=args[4];state.calls.push(["file",thread]);return {files:[{path:thread+".md",is_dir:false}],cursor:null}},
  browserPreview:async scope=>{state.calls.push(["browser",scope]);return {pages:[]}},
  works:{
    list:async(botId,cursor,query,thread)=>{
      state.calls.push(["list",thread])
      const items=rows.filter(w=>w.parentThreadId===thread && (!query || w.title.includes(query)))
      // Include another owner's page row to exercise the client boundary as well.
      return {items:[...items,make("other",0)],priority:[],nextCursor:null}
    },
    get:async(botId,id,thread)=>{
      state.calls.push(["get",thread])
      const row=rows.find(w=>w.id===id)
      return {...row,audienceKey:"space:"+row.spaceId}
    },
    create:async request=>{state.created=request;return {work:make(request.projectMainThreadId.slice(5),0)}}
  }}
window.api={userDirectory:{search:async()=>({scope:"im-"+"a".repeat(64),
  users:[{openId:"P1",userName:"陈晓",employeeId:"81000002",orgName:"产品体验组"}],hasMore:false})},threads:{get:async id=>{
 const w=rows.find(w=>w.threadId===id)
 return {thread_id:id,metadata:{botId:bot.id,botHostId:"local",botWorkId:w.id,botSpaceId:w.spaceId,botAudienceKey:"space:"+w.spaceId}}
}}}
const boardActions = document.createElement("div")
boardActions.setAttribute("data-project-chat-actions", "")
document.body.append(boardActions)
state.show=(id,hidden=false,projectMode=false)=>root.render(<BoardBotConversation key={state.mode} embedded={projectMode}
  client={client} destination={{kind:"project",projectId:id}}
  projectActionsContainer={projectMode?boardActions:undefined} onEditProject={projectMode?()=>state.settings=id:undefined}
  projectName={id==="A"?"支付渠道优化":id+" 协作空间"+"的长名称".repeat(12)} hideProjectHeader={hidden} onRequestBindBot={()=>state.settings=id}
  onOpenWork={d=>state.opened.push(d)} />)
state.showBadge=()=>root.render(<ProjectZhaohuBadge client={client} projectId="D" projectName="移动支付"/>)
state.show("A")
`
    },
    bundle: true, write: false, format: "esm", platform: "browser", jsx: "automatic",
    alias: { "@": base }, define: { "process.env.NODE_ENV": '"production"' }, loader: { ".css": "empty", ".svg": "dataurl" },
    plugins: [{
      name: "synthetic-host",
      setup(b) {
        const mocks: Record<string, string> = {
          "./BotConversation": 'export const BotConversation=({projectConversation:p,projectGroup:g,channelHint:hint})=><div data-thread={p.threadId} data-group={g?.id} data-reach={hint?.label}/>;',
          "@/lib/thread-context": `const draft={draftInput:"",draftAttachments:[],draftMentionedWorkspaceFiles:[]};
            export const useThreadActions=()=>null,useThreadStateSelector=()=>null,useCurrentThread=()=>null,useThreadStream=()=>null;export const useThreadContext=()=>({initializeThread(){},getThreadState:()=>draft,
              getThreadActions:id=>({setDraftBotWorkReference:ref=>window.fixture.reference={id,ref}})});`,
          "@/components/chat/StreamingMarkdown": "export const StreamingMarkdown=({children})=>children;",
          "@/components/chat/UserInputRequestDialog": 'export const UserInputRequestDialog=({request,onSubmit})=><button onClick={()=>onSubmit({requestId:request.requestId,answers:{}})}>提交选择</button>;',
          "./BotEditor": "export const BotEditor=()=>null;",
          "@/lib/store": "export const selectThreadSummary=()=>null,isThreadDeletionPending=()=>false,useAppStore=Object.assign(()=>({}),{getState:()=>({})});"
        }
        b.onResolve({ filter: /\?worker$/ }, args => ({ path: args.path, namespace: "worker" }))
        b.onLoad({ filter: /.*/, namespace: "worker" }, () => ({ contents: "export default class StubViewerWorker {}" }))
        b.onResolve({ filter: /.*/ }, args => Object.hasOwn(mocks, args.path) ? { path: args.path, namespace: "mock" } : undefined)
        b.onLoad({ filter: /.*/, namespace: "mock" }, args => ({ contents: mocks[args.path], loader: "tsx", resolveDir: base }))
      }
    }]
  })
  const stylesheet = await compile(await readFile(resolve(base, "index.css"), "utf8"), { base, onDependency: () => {} })
  const paths = (await readdir(bots)).filter(file => file.endsWith(".tsx"))
  paths.push("../ui/dialog.tsx", "../ui/popover.tsx", "../ui/tabs.tsx", "../ui/dropdown-menu.tsx", "../user-directory/UserPicker.tsx",
    "../ui/button.tsx", "../task-board/ProjectBotBindingSection.tsx", "../task-board/ProjectZhaohuBadge.tsx")
  const css = stylesheet.build(new Scanner({}).scanFiles(await Promise.all(paths.map(async file => ({
    content: await readFile(resolve(bots, file), "utf8"), extension: "tsx"
  }))))) + await readFile(resolve(bots, "bots.css"), "utf8") + await readFile(resolve(bots, "bot-message-channels.css"), "utf8")
     + await readFile(resolve(bots, "bot-im-channel-dialog.css"), "utf8") + await readFile(resolve(bots, "../user-directory/user-picker.css"), "utf8")
  const browser = await chromium.launch({ headless: true, ...(existsSync(chromium.executablePath()) ? {} : { channel: "chrome" }) })
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } })
    const errors: string[] = []
    page.on("pageerror", error => { errors.push(error.message); console.error(error) })
    page.setDefaultTimeout(5000)
    await page.route("https://fixture.test/**", route => route.fulfill({
      contentType: "text/html", body: '<div id="root" style="display:flex;height:100vh"></div>'
    }))
    await page.goto("https://fixture.test/")
    await page.addStyleTag({ content: css })
    await page.addScriptTag({ type: "module", content: bundle.outputFiles[0].text })
    const button = (name: string) => page.getByRole("button", { name, exact: true })
    const tab = (name: string) => page.getByRole("tab", { name, exact: true })
    const show = async (id: string, hide = false) => {
      await page.evaluate(([key, hidden]) => Reflect.get(window, "fixture").show(key, hidden), [id, hide])
      await page.locator('[data-thread="main-' + id + '"]').waitFor({ state: "attached" })
    }
    await button("项目对话说明").click()
    const guide = page.getByRole("dialog", { name: "了解 Bot 与项目" })
    await guide.getByText("任务与工作区").waitFor()
    await guide.getByRole("button", { name: "Close" }).click()
    await guide.waitFor({ state: "detached" })
    await button("查看执行过程").click()
    await button("收起执行过程").waitFor()
    await button("职责与设置").waitFor()
    await button("管理记忆").waitFor()
    await button("创建例行任务").waitFor()
    await button("预览任务：A 项目任务 0").waitFor()
    assert.equal(await page.locator('[data-thread="main-A"]').getAttribute("data-reach"), null)
    assert.equal(await page.locator(".bot-title-connection").count(), 0)
    await page.getByText("A 每周自检").waitFor()
    assert.doesNotMatch(await page.locator(".bot-details").innerText(), /other 项目任务|B 每周自检|private 每周自检/)
    await page.waitForFunction(() => document.querySelector(".bot-details-content")?.getAnimations().length === 0)
    await page.screenshot({ path: "/tmp/bots-project-wide.png" })
    await button("更多项目操作").click()
    await button("置顶项目会话").click()
    await page.keyboard.press("Escape")
    assert.deepEqual(await page.evaluate(() => Reflect.get(window, "fixture").view().pinnedProjectIds), ["A"])
    await button("预览任务：A 项目任务 0").click()
    await page.locator(".bot-work-preview").getByText("任务进展").click()
    await page.locator(".bot-work-preview").getByText("创建任务").waitFor()
    await page.keyboard.press("Escape")
    await page.locator(".bot-work-list").getByRole("button", { name: "引用任务：A 项目任务 0" }).click()
    assert.equal(await page.evaluate(() => Reflect.get(window, "fixture").reference.id), "main-A")
    await button("预览任务：A 项目任务 1").click()
    await page.locator(".bot-work-attention-row").filter({ hasText: "请选择格式" }).click()
    await button("提交选择").click()
    assert.deepEqual(await page.evaluate(() => Reflect.get(window, "fixture").answered.slice(0, 2)), ["A1", "task-A1"])
    await page.keyboard.press("Escape")
    await button("预览任务：A 项目任务 2").click()
    await page.locator(".bot-work-preview").getByText("创建任务").waitFor()
    assert.equal(await button("打开聊天").isDisabled(), true)
    assert.equal(await page.locator('[data-work-id="A2"] .bot-work-open-action').count(), 0)
    await page.keyboard.press("Escape")
    await button("搜索任务").click()
    const search = page.getByRole("textbox", { name: "搜索任务" })
    await search.fill("任务 17")
    await button("预览任务：A 项目任务 17").waitFor()
    await search.press("Escape")
    await button("消息渠道").click()
    await button("接入招乎私聊").waitFor()
    await button("接入招乎群").click()
    const create = page.getByRole("radio", { name: "创建新群" })
    assert(await page.getByRole("radio", { name: "接入已有群" }).isChecked())
    await create.check()
    const dialog = page.locator(".bot-im-connect")
    assert.doesNotMatch(await dialog.innerText(), /从空白开始|从私聊带入内容|将群接到当前 Bot 对话/)
    assert.equal(await page.getByLabel("群聊名称").inputValue(), "支付渠道优化协作群")
    await page.getByLabel("群聊名称").fill("研发协作群")
    const memberSearch = page.getByRole("combobox", { name: "搜索群成员" })
    await memberSearch.fill("陈晓")
    await page.getByRole("option").filter({ hasText: "陈晓" }).click()
    assert.equal(await memberSearch.inputValue(), "")
    await button("设置 陈晓 81000002 的角色").click()
    await button("测试").click()
    await button("保存").click()
    await button("预览和编辑").click()
    const opening = page.getByRole("textbox", { name: "群开场白" })
    assert.match(await opening.inputValue(), /「支付渠道优化」项目/)
    await opening.fill("欢迎加入研发协作群")
    await dialog.screenshot({ path: "/tmp/bots-project-create-group.png", animations: "disabled" })
    await button("创建并接入").click()
    await button("返回项目会话").waitFor()
    assert.equal(await button("打开群聊").count(), 0)
    const request = await page.evaluate(() => Reflect.get(window, "fixture").newGroup)
    assert.deepEqual(request.selection, { mode: "space_connect", spaceId: "space-A", projectId: "A" })
    assert.equal(request.expectedProjectThreadId, "main-A")
    assert.equal(request.groupName, "研发协作群")
    assert.equal(request.openingMessage, "欢迎加入研发协作群")
    assert.deepEqual(request.members, [{ openId: "P1", name: "陈晓", businessRoles: ["测试"] }])
    await button("返回项目会话").click()
    await dialog.waitFor({ state: "detached" })
    await button("消息渠道").getByText("App · 招乎群", { exact: true }).waitFor()
    assert.equal(await page.locator('[data-thread="main-A"]').count(), 1)
    await button("添加任务").click()
    await page.getByLabel("交办目标").fill("A 的草稿")
    await show("B", true)
    assert.equal(await page.getByLabel("交办目标").count(), 0)
    await button("预览任务：B 项目任务 0").waitFor()
    assert.doesNotMatch(await page.locator(".bot-details").innerText(), /A 项目任务|A 每周自检/)
    await button("添加任务").click()
    await page.getByLabel("交办目标").fill("核对目录")
    await button("交办任务").click()
    await page.locator(".bot-work-preview").waitFor()
    const created = await page.evaluate(() => Reflect.get(window, "fixture").created)
    assert.equal(created.projectMainThreadId, "main-B")
    assert.equal(created.workspace, undefined)
    await button("打开聊天").click()
    assert.deepEqual(await page.evaluate(() => Reflect.get(window, "fixture").opened), [{ kind: "work", workId: "B0", botId: "owner", projectId: "B" }])
    await tab("资料库").click()
    await page.getByText("main-B.md").waitFor()
    await tab("电脑").click()
    await page.waitForFunction(() => Reflect.get(window, "fixture").calls.some(([kind, scope]: string[]) =>
      kind === "browser" && scope.startsWith("project-main-B--owner")))
    await page.getByText("仅显示本项目的页面。网站登录状态由 Bot 浏览器共享。").waitFor()
    await show("C")
    await button("预览任务：C 项目任务 0").waitFor()
    assert.equal(await page.locator("[data-group=bound]").count(), 1)
    assert.equal(await page.locator("[data-group=bound]").getAttribute("data-reach"), "同步至支付协作群")
    assert.match(await button("消息渠道").innerText(), /App · 招乎私聊 · 招乎群/)
    const header = page.locator(".bot-personal-header")
    const title = header.locator(".bot-title-pill")
    assert.deepEqual(await title.locator(".bot-title-connection").allTextContents(), ["私聊", "群聊"])
    assert.equal(await header.getByRole("status").innerText(), "招乎私聊在线，招乎群聊在线")
    assert(await title.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    await header.screenshot({path: "/tmp/bots-project-header-channels.png", animations:"disabled"})
    await page.locator(".bot-details").screenshot({ path: "/tmp/bots-channel-detail.png", animations: "disabled" })
    await button("消息渠道").click()
    const menu = page.getByRole("dialog", {name:"消息渠道"})
    await menu.getByText("招乎群 · 同步工作交流", {exact:true}).waitFor()
    await menu.getByText("接收 Bot 回复、任务进展和交付文件", {exact:true}).waitFor()
    assert.match(await menu.innerText(), /待处理事项\s*优先招乎私聊/)
    assert.doesNotMatch(await menu.innerText(), /项目群|独立招乎群/)
    assert.equal(await menu.getByRole("switch").count(), 0)
    await menu.screenshot({ path: "/tmp/bots-project-channel-sync.png", animations: "disabled" })
    await button("管理支付协作群").click()
    await page.getByRole("menuitem", { name: "换绑招乎群" }).waitFor()
    await page.getByRole("menuitem", { name: "解除接入" }).click()
    await button("取消").click()
    await button("管理招乎私聊").click()
    await page.getByRole("menuitem", { name: "管理私聊接入" }).waitFor()
    assert.equal(await page.getByRole("menuitem", { name: /同步方式/ }).count(), 0)
    await page.keyboard.press("Escape")
    await button("管理招乎私聊").waitFor()
    await page.keyboard.press("Escape")
    await menu.waitFor({state:"detached"})
    assert.equal(await page.locator(".bot-reference-action").count(), 0)
    assert.equal(await page.evaluate(() => Reflect.get(window, "fixture").calls.every(([, id]: string[]) => Boolean(id))), true)
    await button("添加任务").click()
    await page.getByLabel("交办目标").fill("保留未提交草稿")
    await page.setViewportSize({ width: 400, height: 610 })
    await page.locator(".bot-project-conversation[data-overlay]").waitFor()
    assert.equal(await page.getByLabel("交办目标").inputValue(), "保留未提交草稿")
    await page.keyboard.press("Escape")
    await page.getByLabel("交办目标").waitFor({ state: "detached" })
    await page.keyboard.press("Escape")
    await button("打开详情").click()
    await page.waitForFunction(() => document.activeElement?.closest(".bot-details") !== null)
    assert.equal(await page.locator(".bots-conversation").evaluate(el => (el as HTMLElement).inert), true)
    await page.keyboard.press("Escape")
    await button("打开详情").waitFor()
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "打开详情")
    await page.keyboard.press("Enter")
    await button("消息渠道").click()
    await menu.waitFor()
    await page.evaluate(() => document.documentElement.classList.add("dark"))
    await menu.screenshot({ path: "/tmp/bots-channel-dark-narrow.png", animations: "disabled" })
    assert(await menu.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().bottom <= innerHeight))
    await page.keyboard.press("Escape")
    await menu.waitFor({ state: "detached" })
    await page.evaluate(() => document.documentElement.classList.remove("dark"))
    await button("消息渠道").click()
    await button("管理支付协作群").click()
    await page.getByRole("menuitem", { name: "换绑招乎群" }).click()
    await create.check()
    await dialog.getByText(/原群将解除接入/).waitFor()
    assert(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().bottom <= innerHeight))
    assert(await dialog.getByRole("heading").evaluate(el => el.getBoundingClientRect().height < 50))
    await dialog.screenshot({ path: "/tmp/bots-project-create-narrow.png", animations: "disabled" })
    await page.getByRole("checkbox", { name: "发送群开场白" }).uncheck()
    await button("创建并换绑").click()
    await dialog.getByText("原群接入已变化。").waitFor()
    const replacement = await page.evaluate(() => Reflect.get(window, "fixture").newGroup)
    assert.deepEqual(replacement.selection, { mode: "space_connect", spaceId: "space-C", projectId: "C", replaceBindingId: "remote" })
    assert.equal(replacement.expectedProjectThreadId, "main-C")
    assert.equal(replacement.openingMessage, undefined)
    await button("返回修改").click()
    assert.equal(await page.getByLabel("群聊名称").inputValue(), replacement.groupName)
    await button("取消").click()
    await dialog.waitFor({ state: "detached" })
    await button("创建例行任务").scrollIntoViewIfNeeded()
    await page.waitForFunction(() => document.querySelector(".bot-details-content")?.getAnimations().length === 0)
    await page.screenshot({ path: "/tmp/bots-project-narrow.png" })
    assert.equal(await page.evaluate(() => [...document.querySelectorAll(".bot-details-content,.bot-personal-header")]
      .every(el => el.scrollWidth <= el.clientWidth + 1)), true)
    await button("管理记忆").press("Escape")
    await button("打开详情").waitFor()
    await header.screenshot({path: "/tmp/bots-project-header-compact.png", animations:"disabled"})
    assert(await title.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "打开详情")
    await button("打开详情").click()
    await button("消息渠道").waitFor()
    await page.evaluate(() => Reflect.get(window, "fixture").show("C", false, true))
    await header.waitFor({ state: "detached" })
    await page.locator("[data-project-chat-actions]").getByRole("button", {name:"关闭详情"}).waitFor()
    assert.equal(await page.locator(".bot-title-connection").count(), 0)
    assert.equal(await page.locator("[data-group=bound]").getAttribute("data-reach"), "同步至支付协作群")
    await button("消息渠道").click()
    await menu.getByText("招乎群 · 同步工作交流", {exact:true}).waitFor()
    await button("管理支付协作群").click()
    await page.getByRole("menuitem", { name: "群同步方式" }).waitFor()
    await page.keyboard.press("Escape")
    await page.keyboard.press("Escape")
    await menu.waitFor({ state: "detached" })
    for (const mode of ["key_updates", "manual"]) {
      await page.evaluate(value => {
        const f = Reflect.get(window, "fixture")
        f.mode = value
        f.show("C", false, true)
      }, mode)
      await page.locator('[data-group="bound"][data-reach="仅本人"]').waitFor({ state: "attached" })
      assert.equal(await page.locator(".bot-title-connection").count(), 0)
      await page.locator("[data-project-chat-actions]").getByRole("button", {name:"打开详情"}).click()
      await button("消息渠道").click()
      await menu.getByText(mode === "key_updates" ? "招乎群 · 关键更新" : "招乎群 · 手动汇报", { exact: true }).waitFor()
      await page.keyboard.press("Escape")
      await menu.waitFor({ state: "detached" })
    }
    // The board toolbar can be used before the project chat was ever opened.
    await page.evaluate(() => Reflect.get(window, "fixture").showBadge())
    await button("接入招乎").click()
    const popup = page.locator('[data-slot="popover-content"]')
    await button("创建新群").waitFor()
    await popup.screenshot({ path: "/tmp/bots-board-group-menu.png", animations: "disabled" })
    assert(await popup.evaluate(el => el.scrollWidth <= el.clientWidth))
    await button("绑定招乎群").click()
    assert(await page.getByRole("radio", {name:"接入已有群"}).isChecked())
    await button("复制接入指令").waitFor()
    await page.keyboard.press("Escape")
    await dialog.waitFor({state:"detached"})
    await button("接入招乎").click()
    await button("创建新群").click()
    assert(await create.isChecked())
    assert.equal(await page.getByLabel("群聊名称").inputValue(), "移动支付协作群")
    assert.equal(await page.evaluate(() => Reflect.get(window, "fixture").prepared), undefined)
    await page.evaluate(() => { Reflect.get(window, "fixture").changedOwner = true })
    await button("创建并接入").click()
    await dialog.getByText(/项目或负责 Bot 已变化/).waitFor()
    assert.notEqual(await page.evaluate(() => Reflect.get(window, "fixture").connectedProject), "D")
    await page.evaluate(() => { Reflect.get(window, "fixture").changedOwner = false })
    await button("创建并接入").click()
    await button("完成").click()
    await dialog.waitFor({state:"detached"})
    const fromBoard = await page.evaluate(() => Reflect.get(window, "fixture").newGroup)
    assert.deepEqual(fromBoard.selection, {mode:"space_connect",projectId:"D",spaceId:"space-D"})
    assert.equal(fromBoard.expectedProjectThreadId, "main-D")
    await button("群聊「移动支付协作群」在线").click()
    assert.equal(await button("创建新群").count(), 0)
    await button("换绑").click()
    await create.check()
    await button("创建并换绑").waitFor()
    await button("取消").click()
    await button("群聊「移动支付协作群」在线").click()
    await button("绑定私聊").click()
    await dialog.getByText(/私聊消息会进入当前项目对话/).waitFor()
    assert.equal(await create.count(), 0)
    assert.deepEqual(errors, [])
    console.log("PASS project conversation, scoped preview, reference, search, creation, files, browser, group and narrow layout")
  } finally {
    await browser.close()
  }
}
void main().catch(error => { console.error(error); process.exitCode = 1 })
