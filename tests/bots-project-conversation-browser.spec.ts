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
import {useBotViewStore} from "@/components/bots/view-store"
const root = createRoot(document.getElementById("root"))
const bot = {id:"owner",name:"小明"+ "助手".repeat(22),threadId:"private",shape:"drop",color:"#15af93",version:1}
const state = window.fixture = {calls:[], opened:[], view:()=>useBotViewStore.getState().hosts.local}
const config = id=>({projectId:id,spaceId:"space-"+id,mainThreadId:"main-"+id,defaultBotId:bot.id,
  imChannels:id==="C"?[{channelType:"group",bindingId:"bound",state:"active",label:"群 C",connected:true}]:[]})
const make = (id,n)=>({botId:bot.id,id:id+n,projectId:id,spaceId:"space-"+id,
  threadId:"work-"+id+n,parentThreadId:"main-"+id,goal:"检查项目 "+id+" 的文件",
  title:id+" 项目任务 "+n,state:"active",boardStatus:n===1?"blocked":"in_progress",threadInitialized:n!==2,createdAt:123,updatedAt:234,
  ...(n===1?{blockedInfo:{kind:"user_input"},activity:{updatedAt:234}}:{})})
const rows=["A","B","C"].flatMap(id=>Array.from({length:18},(_,n)=>make(id,n)))
const schedules=["A","B","private"].map(id=>({id,botId:bot.id,name:id+" 每周自检",enabled:true,
  trigger:{kind:"interval",everyMs:60000},audienceKey:id==="private"?"desktop":"space:space-"+id}))
const client={hostId:"local",im:{},subscribe:()=>()=>{},markRead:async()=>{},
  snapshot:async()=>({host:{id:"local"},revision:1,bots:[bot],activities:[],groups:[],tasks:[],schedules,
    imConversations:[{id:"bound",botId:bot.id,spaceProjectId:"C",threadId:"main-C",state:"active"}]}),
  board:{
    pendingQuestion:async id=>({kind:"question",workId:id,taskId:"task-"+id,workTitle:"项目提问",
      request:{requestId:"question-"+id,questions:[{question:"请选择格式"}]}}),
    answerQuestion:async (...args)=>{state.answered=args}
  },
  projectConfig:{get:async id=>config(id),ensureMainThread:async id=>config(id)},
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
window.api={threads:{get:async id=>{
 const w=rows.find(w=>w.threadId===id)
 return {thread_id:id,metadata:{botId:bot.id,botHostId:"local",botWorkId:w.id,botSpaceId:w.spaceId,botAudienceKey:"space:"+w.spaceId}}
}}}
state.show=(id,hidden=false)=>root.render(<BoardBotConversation client={client} destination={{kind:"project",projectId:id}}
  projectName={id+" 协作空间"+"的长名称".repeat(12)} hideProjectHeader={hidden} onRequestBindBot={()=>state.settings=id}
  onOpenWork={d=>state.opened.push(d)} />)
state.show("A")
`
    },
    bundle: true, write: false, format: "esm", platform: "browser", jsx: "automatic",
    alias: { "@": base }, define: { "process.env.NODE_ENV": '"production"' }, loader: { ".css": "empty", ".svg": "dataurl" },
    plugins: [{
      name: "synthetic-host",
      setup(b) {
        const mocks: Record<string, string> = {
          "./BotConversation": 'export const BotConversation=({projectConversation:p,projectGroup:g})=><div data-thread={p.threadId} data-group={g?.id}/>;',
          "@/lib/thread-context": `const draft={draftInput:"",draftAttachments:[],draftMentionedWorkspaceFiles:[]};
            export const useThreadActions=()=>null,useThreadStateSelector=()=>null;export const useThreadContext=()=>({initializeThread(){},getThreadState:()=>draft,
              getThreadActions:id=>({setDraftBotWorkReference:ref=>window.fixture.reference={id,ref}})});`,
          "@/components/chat/StreamingMarkdown": "export const StreamingMarkdown=({children})=>children;",
          "@/components/chat/UserInputRequestDialog": 'export const UserInputRequestDialog=({request,onSubmit})=><button onClick={()=>onSubmit({requestId:request.requestId,answers:{}})}>提交选择</button>;',
          "./BotEditor": "export const BotEditor=()=>null;",
          "../task-board/ProjectImBindingDialogs": "export const ProjectImBindingDialog=()=>null;",
          "@/lib/store": "export const selectThreadSummary=()=>null,isThreadDeletionPending=()=>false,useAppStore=Object.assign(()=>({}),{getState:()=>({})});"
        }
        b.onResolve({ filter: /.*/ }, args => Object.hasOwn(mocks, args.path) ? { path: args.path, namespace: "mock" } : undefined)
        b.onLoad({ filter: /.*/, namespace: "mock" }, args => ({ contents: mocks[args.path], loader: "tsx", resolveDir: base }))
      }
    }]
  })
  const stylesheet = await compile(await readFile(resolve(base, "index.css"), "utf8"), { base, onDependency: () => {} })
  const paths = (await readdir(bots)).filter(file => file.endsWith(".tsx"))
  paths.push("../ui/dialog.tsx", "../ui/popover.tsx", "../ui/tabs.tsx")
  const css = stylesheet.build(new Scanner({}).scanFiles(await Promise.all(paths.map(async file => ({
    content: await readFile(resolve(bots, file), "utf8"), extension: "tsx"
  }))))) + await readFile(resolve(bots, "bots.css"), "utf8")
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
    await button("接入招乎").waitFor()
    await button("创建例行任务").waitFor()
    await button("预览任务：A 项目任务 0").waitFor()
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
    await button("创建例行任务").scrollIntoViewIfNeeded()
    await page.waitForFunction(() => document.querySelector(".bot-details-content")?.getAnimations().length === 0)
    await page.screenshot({ path: "/tmp/bots-project-narrow.png" })
    assert.equal(await page.evaluate(() => [...document.querySelectorAll(".bot-details-content,.bot-personal-header")]
      .every(el => el.scrollWidth <= el.clientWidth + 1)), true)
    await button("管理记忆").press("Escape")
    await button("打开详情").waitFor()
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "打开详情")
    assert.deepEqual(errors, [])
    console.log("PASS project conversation, scoped preview, reference, search, creation, files, browser, group and narrow layout")
  } finally {
    await browser.close()
  }
}
void main().catch(error => { console.error(error); process.exitCode = 1 })
