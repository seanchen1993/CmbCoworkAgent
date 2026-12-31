/** Production group composer and draft persistence with a synthetic Zhaohu directory. */
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, readFile } from "node:fs/promises"
import { resolve, join } from "node:path"
import { build } from "esbuild"
import { chromium } from "playwright"
import { compile } from "@tailwindcss/node"
import { Scanner } from "@tailwindcss/oxide"

type FixtureWindow = Window & {
  fixture: {
    searches: { offset: number; role?: string }[]
    sent: unknown[][]
    stops: unknown[][]
    failSend?: boolean
    unavailable: boolean
    legacy: boolean
    finishStop(): void
    render(id: string, intent: string, version?: number): void
    project(mode?: string, version?: number, connected?: boolean): void
    modes: string[]
    settings(): void
    projectMembers(): void
  }
}

async function main() {
  const renderer = resolve("src/renderer/src")
  const stylesheet = await compile(await readFile(join(renderer, "index.css"), "utf8"), { base: renderer, onDependency: () => undefined })
  const files = ["bots/ImGroupComposer", "bots/BotGroupAudienceMenu", "bots/GroupComposerActions", "bots/ImGroupMemberPicker",
    "bots/BotImChannelDialog", "bots/BotMessageChannels", "bots/BotImGroupMembers", "bots/ImMemberAvatar", "bots/ImMemberRoleFilter",
    "bots/ImMemberRoleEditor", "ui/dialog", "ui/tabs", "ui/popover", "ui/dropdown-menu"]
  const styles = stylesheet.build(new Scanner({}).scanFiles(await Promise.all(files.map(async name => ({
    content: await readFile(join(renderer, "components", name + ".tsx"), "utf8"), extension: "tsx"
  }))))) + await readFile(join(renderer, "components/bots/bots.css"), "utf8") +
    await readFile(join(renderer, "components/bots/bot-im-conversation.css"), "utf8") +
    await readFile(join(renderer, "components/bots/bot-message-channels.css"), "utf8")
  const bundle = await build({
    stdin: { resolveDir: renderer, loader: "tsx", contents: `
      import { createRoot } from "react-dom/client"
      import { useProjectGroupMention } from "./components/bots/ProjectGroupMention"
      import { ImGroupComposer } from "./components/bots/ImGroupComposer"
      import { BotMessageChannelsDialog } from "./components/bots/BotMessageChannels"
      import { BotImChannelDialog } from "./components/bots/BotImChannelDialog"
      import { useImGroupExecution } from "./components/bots/use-im-group-execution"
      const root = createRoot(document.getElementById("root"))
      const people = Array.from({length: 43}, (_, i) => ({
        memberRef: (i+1).toString(16).padStart(64, '0'),
        name: ["李明", "李明", "林夏", "周晓芸", "测试超长名称".repeat(10), "吴晓", "郑佩珊"][i] || "协作成员 " + (i + 1),
        role: i === 2 ? "owner" : i === 3 ? "admin" : "member",
        businessRoles: [["开发"], ["测试"], ["产品", "项目经理"], ["设计"]][i] ||
          (i === 42 ? ["联合验收", "终审"] : i >= 8 ? ["联合验收"] : []),
        nickname: ["开发一组", "测试组"][i]
      }))
      const availableRoles = () => [...new Set(people.flatMap(m => m.businessRoles))]
      const state = window.fixture = {searches:[], sent:[], modes:[], unavailable:false, stops:[], legacy:false}
      const client = {hostId: "host", im: {
        status: async () => ({available:true, connected:true, scope:"test", accountScope:"test"}),
        conversationBinding: async () => ({id:"raw", state:"active", version:1}),
        setMemberRoles: async (id, version, ref, roles) => {
          if (id !== "room" || version !== 1) throw Error("群连接已变化")
          people.find(p => p.memberRef === ref).businessRoles = roles
          return state.legacy ? roles : {businessRoles: roles, availableRoles: availableRoles()}
        },
        searchGroupMembers: async (id, keyword, offset, role) => {
          state.searches.push({id, keyword, offset, role})
          if (state.unavailable) throw Error("当前网关未启用招乎群成员 @ 功能，请升级或联系管理员。")
          const list = people.filter(m => (!role || m.businessRoles.includes(role)) &&
            (m.name.includes(keyword) || m.nickname?.includes(keyword)))
          return {members: list.slice(offset, offset + 20), hasMore: list.length > offset + 20,
            availableRoles: availableRoles()}
        },
        stopConversation: async (...args) => {
          state.stops.push(args)
          await new Promise(resolve => { state.finishStop = resolve })
        },
        sendConversation: async (...args) => {
          if (state.failSend) throw new Error("测试发送失败")
          state.sent.push(args)
        },
        attachFiles: async () => [{ filename:"评审材料.txt", filePath:"评审材料.txt", content:"示例",
          botInputId:"input-2e31f056-d6e5-4f12-b637-7182b9a82ea8", mimeType:"text/plain", size:6, truncated:false }],
        setPublicationMode: async (botId, id, mode) => {
          if (botId!=="bot" || id!=="project") throw Error("wrong target")
          state.modes.push(mode)
          state.project(mode)
        }
      }}
      function Group({id, intent, version}) {
        const conversation = {id, botId:"bot", bindingVersion:version, connected:true, state:"active",
          contextMode:id==="independent"?"independent":"connect_current", threadId:"main", title:"产品协作群",
          publicationMode:intent === "sync" ? "sync_conversation" : id==="independent"?"key_updates":"manual"}
        const task = { botId:"bot", state:"running", threadId:"main",
          origin:{kind:"user", appGroupBindingId:id} }
        const { execution } = useImGroupExecution(client, conversation, [task], true, false, () => {})
        return <ImGroupComposer client={client} conversation={conversation} intent={intent} execution={execution}
          channelHint={id==="other"?{label:"仅本人"}:undefined} />
      }
      state.render = (id="room", intent="sync", version=1) => root.render(
        <Group key={JSON.stringify([id, intent, version])} id={id} intent={intent} version={version} />
      )
      const projectDraft = {draftInput:"请确认时间",draftAttachments:[],draftMentionedWorkspaceFiles:[]}
      const context = { getThreadState:()=>projectDraft, getThreadActions:()=>({setDraftInput:text=>projectDraft.draftInput=text}) }
      function Project({mode,version,connected}) {
        const group = {id:"project",botId:"bot",title:"支付协作群",state:"active",connected,spaceProjectId:"alpha",
          publicationMode:mode,threadId:"main-project",bindingVersion:version}
        const full = mode==="sync_conversation"
        const hint = {label:full?"同步至支付协作群":"仅本人",compact:full?"同步至招乎群":undefined}
        const mention = useProjectGroupMention(client,full?undefined:group,group.threadId,context,hint)
        if(!full && !mention.active) return <div data-private data-bot-composer style={{position:'relative'}}>
          <div className="bot-private-input"><div className="bot-group-editor">{projectDraft.draftInput}</div></div>
          <div data-composer-actions style={{width:"100%",display:"flex",alignItems:"center",justifyContent:"space-between"}}>
            <div style={{display:"flex"}}><button style={{width:28}}>+</button>{mention.action}</div>
            <div style={{display:"flex",gap:6}}>{mention.sendAction}<button style={{width:32,height:32}}>↑</button></div>
          </div>
        </div>
        return <ImGroupComposer client={client} intent={full?"group":"app"} conversation={group}
          onClearRecipients={full?undefined:mention.cancel} channelHint={hint} />
      }
      state.project = (mode="sync_conversation",version=1,connected=true) =>
        root.render(<Project mode={mode} version={version} connected={connected} />)
      state.settings = () => {
        state.unavailable = false
        state.searches = []
        root.render(<BotImChannelDialog client={client} bot={{id:"bot",name:"协作助手"}}
          group={{id:"room",bindingId:"raw",bindingVersion:1,state:"active",connected:true,
            title:"客户经营报表优化",publicationMode:"key_updates",contextMode:"independent"}}
          onClose={()=>root.render(null)} onOpenWork={()=>{}} />)
      }
      state.projectMembers = () => {
        const conversation = {id:"room",bindingId:"raw",bindingVersion:1,spaceProjectId:"alpha",state:"active",connected:true}
        const group = {kind:"group",connected:true,name:"支付协作群",conversation,bindingId:"raw",version:1,mode:"关键更新"}
        root.render(<BotMessageChannelsDialog client={client} bot={{id:"bot",name:"协作助手",color:"#44bbaa"}}
          channels={{group,independent:[]}} project={{title:"支付",config:{},refresh(){}}}
          onSetup={()=>{}} onClose={()=>root.render(null)} />)
      }
      state.render()
    ` },
    bundle: true, write: false, outfile: "fixture.js", jsx: "automatic", alias: { "@": renderer },
    define: { "process.env.NODE_ENV": '"production"' }
  })
  const browser = await chromium.launch({ headless: true, ...(!existsSync(chromium.executablePath()) && { channel: "chrome" }) })
  try {
    const shots = process.env.BOT_MENTION_SCREENSHOTS
    if (shots) await mkdir(shots, { recursive: true })
    for (const width of [850, 360]) {
      const page = await browser.newPage({ viewport: { width, height: 555 }, deviceScaleFactor: 1.5 })
      page.setDefaultTimeout(5000)
      const errors: string[] = []
      page.on("pageerror", e => errors.push(e.message))
      await page.route("**/*", r => r.abort())
      await page.route("https://fixture.test/", r => r.fulfill({contentType:"text/html",body:
        '<!doctype html><html lang="zh-CN"><body><main class="bot-work-question-dialog"><div style="display:flex;flex-direction:column;justify-content:flex-end;height:100vh" id="root"></div></main></body></html>'}))
      await page.goto("https://fixture.test/")
      await page.addStyleTag({ content: styles + bundle.outputFiles.find(f => f.path.endsWith(".css"))!.text })
      await page.addScriptTag({ content: bundle.outputFiles[0].text })
      const text = page.locator("textarea")
      const trigger = page.getByRole("button", {name:"选择招乎群成员"})
      const search = page.getByRole("combobox")
      const options = page.getByRole("option")
      const done = page.getByRole("button", {name:"完成"})
      const form = page.locator("form.bot-im-compose")
      const stop = form.getByRole("button", {name:"停止群内执行"})
      const send = form.locator('button[type="submit"]')
      await stop.waitFor()
      const status = form.getByRole("status").filter({ hasText: "正在处理" })
      assert(await status.evaluate(el => el.clientWidth <= 1 && el.clientHeight <= 1),
        "screen-reader status should not take space beside the stop button")
      assert.equal(await send.count(), 0)
      await page.getByRole("button", {name:"添加文件"}).click()
      await send.waitFor()
      assert(await send.isEnabled())
      await stop.click()
      const stopping = form.getByRole("button", {name:"正在停止…"})
      await stopping.waitFor()
      assert(await stopping.isDisabled())
      assert.deepEqual(await page.evaluate(() => (window as FixtureWindow).fixture.stops), [["bot", "room"]])
      assert.equal(await page.evaluate(() => (window as FixtureWindow).fixture.sent.length), 0)
      await page.evaluate(() => (window as FixtureWindow).fixture.finishStop())
      await stop.waitFor()
      await page.getByRole("button", {name:"移除 评审材料.txt"}).click()
      assert.equal(await send.count(), 0)
      await text.fill("请核对上线清单 ")
      assert.equal(await page.evaluate(() => (window as FixtureWindow).fixture.searches.length),0)
      assert(await send.isEnabled())
      assert(await stop.isVisible())
      assert(await form.evaluate(el => el.scrollWidth <= el.clientWidth))
      if (shots) await form.screenshot({ path: join(shots, "running-sync-"+width+".png"), animations:"disabled" })
      await text.press("@")
      await options.first().waitFor()
      await search.press("ArrowDown")
      await search.press("Enter")
      await page.getByRole("button", {name:"已选 1/10"}).waitFor()
      assert.equal(await options.nth(0).getAttribute("aria-selected"), "true")
      assert.equal(await options.nth(1).getAttribute("aria-selected"), "false")
      await page.mouse.move(0,0)
      if (shots) await page.screenshot({ path: join(shots, "picker-"+width+".png"), animations:"disabled" })
      await page.getByRole("button", {name:"测试", exact:true}).click()
      await options.filter({hasText:"测试组"}).waitFor()
      assert.equal(await options.count(),1)
      await page.getByRole("button", {name:"全部", exact:true}).click()
      await page.getByRole("button", {name:"下一页"}).click()
      await options.filter({hasText:"协作成员 21"}).click()
      await search.fill("成员 43")
      await options.filter({hasText:"协作成员 43"}).click()
      await page.getByRole("button", {name:"已选 3/10"}).click()
      assert.equal(await options.count(),3)
      await options.nth(1).click()
      await done.click()
      await page.waitForFunction(() => document.activeElement?.tagName === "TEXTAREA")
      assert.equal((await text.inputValue()).includes("@"),false)
      if (shots) await page.screenshot({ path: join(shots, "chosen-"+width+".png"), animations:"disabled" })
      await page.getByRole("button", {name:"移除成员 协作成员 43"}).click()
      await text.press("Enter")
      await page.waitForFunction(() => (window as FixtureWindow).fixture.sent.length === 1)
      assert.deepEqual(await page.evaluate(() => (window as FixtureWindow).fixture.sent[0][8]), ["1".padStart(64, "0")])
      assert.deepEqual(await page.evaluate(() => (window as FixtureWindow).fixture.sent[0][9]), ["李明"])
      assert.equal(await page.getByRole("group", {name:"已选成员"}).count(), 0)
      await trigger.click()
      await options.first().waitFor()
      for (let i=0;i<10;i++) await options.nth(i).click()
      assert.equal(await options.nth(10).isDisabled(),true)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
      await page.keyboard.press("Escape")
      await page.evaluate(() => (window as FixtureWindow).fixture.render("independent", "app"))
      await page.getByTitle("关键更新").waitFor()
      await page.getByRole("button", {name:"发群方式"}).click()
      const modes = page.getByRole("menu")
      await modes.getByText("哪些内容同步到招乎群？").waitFor()
      await modes.getByText("自动同步任务结果、交付文件和协作请求").waitFor()
      await modes.getByText("同步日常对话、任务进展和附件").waitFor()
      await modes.getByRole("menuitem", { name: "本轮同步到群", exact: true }).waitFor()
      assert.doesNotMatch(await modes.innerText(), /@|下条恢复|查看消息渠道/)
      if (shots) await modes.screenshot({ path: join(shots, "independent-"+width+".png"), animations:"disabled" })
      await page.keyboard.press("Escape")
      await page.evaluate(() => (window as FixtureWindow).fixture.render("other", "app"))
      await form.getByTitle("仅本人").waitFor()
      await page.getByText("仅本人").waitFor()
      await stop.waitFor()
      assert.equal(await send.count(), 0)
      if (shots) await form.screenshot({ path: join(shots, "running-empty-"+width+".png"), animations:"disabled" })
      await text.fill("再加一条补充要求")
      assert(await send.isEnabled())
      if (shots) await form.screenshot({ path: join(shots, "running-app-"+width+".png"), animations:"disabled" })
      assert.equal(await trigger.count(),1)
      const pickFirst = async () => {
        await trigger.click()
        await options.first().click()
        await done.click()
      }
      const clearFirst = page.getByRole("button", { name: "移除成员 李明 · 开发一组" })
      await pickFirst()
      await form.getByTitle("仅本人").waitFor()
      if (shots) await form.screenshot({ path: join(shots, "member-private-"+width+".png"), animations:"disabled" })
      await clearFirst.click()
      await page.getByText("仅本人").waitFor()
      await pickFirst()
      await send.click()
      await page.getByText("仅本人").waitFor()
      assert.equal(await page.getByRole("group", {name:"已选成员"}).count(),0)
      await text.fill("仅本人 @王宁")
      await text.press("Enter")
      await page.waitForFunction(() => (window as FixtureWindow).fixture.sent.length === 3)
      const posts = await page.evaluate(() => (window as FixtureWindow).fixture.sent.slice(1))
      assert.deepEqual(posts.map(request => request[4]), ["app","app"])
      assert.deepEqual(posts[0][8], ["1".padStart(64, "0")])
      assert.equal(posts[0][10], 1)
      assert.equal(posts[1][8], undefined)
      await text.fill("下一条手动发群")
      await pickFirst()
      await page.getByRole("button", {name:"发群方式"}).click()
      const menu = page.getByRole("menu")
      await menu.getByText("自动同步任务结果、交付文件和协作请求").waitFor()
      await menu.getByText("同步日常对话、任务进展和附件").waitFor()
      assert.doesNotMatch(await menu.innerText(), /@|下条恢复|查看消息渠道/)
      assert(await menu.evaluate(element => element.scrollWidth <= element.clientWidth))
      if (shots) await menu.screenshot({ path: join(shots, "modes-"+width+".png"), animations:"disabled" })
      await page.getByRole("menuitem", {name:/本轮同步到群/}).click()
      await form.getByTitle("本轮同步到「产品协作群」").waitFor()
      assert(await stop.isVisible())
      assert(await send.isEnabled())
      if (shots) await form.screenshot({ path: join(shots, "running-once-"+width+".png"), animations:"disabled" })
      await page.getByRole("button", { name: "发群方式" }).click()
      await menu.getByRole("menuitem", { name: "取消本轮同步", exact: true }).waitFor()
      assert.doesNotMatch(await menu.innerText(), /@|本条消息不发群/)
      await menu.getByText("取消本轮同步").click()
      await form.getByTitle("仅本人").waitFor()
      await clearFirst.waitFor()
      await form.getByRole("button", {name:"发群方式"}).click()
      await menu.getByText("本轮同步到群").click()
      await send.click()
      await form.getByTitle("仅本人").waitFor()
      const published = await page.evaluate(() => (window as FixtureWindow).fixture.sent.at(-1)!)
      assert.equal(published[4], "group")
      assert.deepEqual(published[8], ["1".padStart(64, "0")])
      await page.evaluate(() => (window as FixtureWindow).fixture.render("independent", "app"))
      await form.getByTitle("关键更新").waitFor()
      await pickFirst()
      await text.fill("多久上线？")
      assert.equal(await form.getByRole("button", {name:"发群方式"}).innerText(), "仅本人")
      await text.press("Enter")
      await clearFirst.waitFor({ state: "detached" })
      const reference = await page.evaluate(() => (window as FixtureWindow).fixture.sent.at(-1)!)
      assert.deepEqual(reference.slice(3,5), ["多久上线？", "app"])
      assert.deepEqual(reference[8], ["1".padStart(64, "0")])
      await page.evaluate(() => (window as FixtureWindow).fixture.unavailable = true)
      await trigger.click()
      await page.getByText(/当前网关未启用/).waitFor()
      await page.keyboard.press("Escape")
      await page.evaluate(() => (window as FixtureWindow).fixture.render("room", "sync", 2))
      await page.getByText(/群连接已变化/).waitFor()
      await page.getByRole("button", { name: "移除成员 李明 · 开发一组" }).click()
      await page.getByText(/群连接已变化/).waitFor()
      await text.fill("换群后重新选择")
      assert.equal(await page.locator('button[type="submit"]').isDisabled(),true)
      await page.evaluate(() => {
        const state = (window as FixtureWindow).fixture
        state.unavailable = false
        state.project("key_updates")
      })
      const projectRange = page.locator("[data-private] [data-composer-actions]").getByRole("button", {name:"发群方式"})
      await projectRange.waitFor()
      assert.equal(await projectRange.innerText(), "仅本人")
      assert(await projectRange.evaluate(el => {
        const editor = document.querySelector<HTMLElement>(".bot-private-input .bot-group-editor")!
        return el.getBoundingClientRect().left >= editor.getBoundingClientRect().right - parseFloat(getComputedStyle(editor).paddingRight)
      }))
      if (shots) await page.locator("[data-private]").screenshot({path:join(shots,"project-range-"+width+".png")})
      await projectRange.click()
      await menu.getByText("哪些内容同步到招乎群？").waitFor()
      assert.equal(await menu.getByText("查看消息渠道").count(), 0)
      if (shots) await menu.screenshot({path:join(shots,"project-modes-"+width+".png"), animations:"disabled"})
      await menu.getByText("手动汇报",{exact:true}).click()
      await page.waitForFunction(() => (window as FixtureWindow).fixture.modes[0] === "manual")
      await projectRange.click()
      await menu.getByText("本轮同步到群").click()
      await form.getByTitle("本轮同步到「支付协作群」").waitFor()
      assert.equal(await text.inputValue(), "请确认时间")
      await form.getByRole("button",{ name:"发群方式" }).click()
      await menu.getByText("取消本轮同步").click()
      await page.getByText("请确认时间",{exact:true}).waitFor()
      await projectRange.click()
      await menu.getByText("关键更新",{exact:true}).click()
      await pickFirst()
      await form.getByTitle("仅本人").waitFor()
      assert.equal(await text.inputValue(), "请确认时间")
      assert(await form.evaluate(el => el.scrollWidth <= el.clientWidth))
      if (shots) await form.screenshot({ path: join(shots, "project-reference-"+width+".png"), animations:"disabled" })
      await text.fill("改到明天")
      await clearFirst.click()
      await page.getByText("改到明天", {exact:true}).waitFor()
      await pickFirst()
      await form.getByRole("button", {name:"发群方式"}).click()
      await menu.getByText("本轮同步到群").click()
      await form.getByTitle("本轮同步到「支付协作群」").waitFor()
      await form.getByRole("button", {name:"发群方式"}).click()
      await menu.getByText("取消本轮同步").click()
      await form.getByTitle("仅本人").waitFor()
      await clearFirst.waitFor()
      await send.click()
      await page.locator("[data-private]").waitFor()
      const projectPost = await page.evaluate(() => (window as FixtureWindow).fixture.sent.at(-1)!)
      assert.deepEqual(projectPost.slice(3,5), ["改到明天","app"])
      assert.deepEqual(projectPost[8], ["1".padStart(64, "0")])
      await projectRange.click()
      await menu.getByText("本轮同步到群").click()
      await text.fill("单次发群")
      await page.getByRole("button", { name: "添加文件" }).click()
      await form.getByText("评审材料.txt").waitFor()
      await send.click()
      await projectRange.waitFor()
      const once = await page.evaluate(() => (window as FixtureWindow).fixture.sent.at(-1)!)
      assert.deepEqual(once.slice(3,6), ["单次发群","group",["input-2e31f056-d6e5-4f12-b637-7182b9a82ea8"]])
      assert.equal(once[8], undefined)
      await projectRange.click()
      await menu.getByText("本轮同步到群").click()
      await pickFirst()
      await text.fill("请确认排期")
      await form.getByTitle("本轮同步到「支付协作群」").waitFor()
      await send.click()
      await projectRange.waitFor()
      const reminder = await page.evaluate(() => (window as FixtureWindow).fixture.sent.at(-1)!)
      assert.deepEqual(reminder.slice(3,5), ["请确认排期","group"])
      assert.deepEqual(reminder[8], ["1".padStart(64, "0")])
      await projectRange.click()
      await menu.getByText("同步工作交流", {exact:true}).click()
      const channels = form.getByRole("button", { name: "发群方式", exact: true })
      await channels.waitFor()
      assert.equal(await channels.innerText(), width === 360 ? "同步至招乎群" : "同步至支付协作群")
      assert.deepEqual(await page.evaluate(() => (window as FixtureWindow).fixture.modes), ["manual","key_updates","sync_conversation"])
      await channels.click()
      await menu.getByText("哪些内容同步到招乎群？").waitFor()
      assert.doesNotMatch(await menu.innerText(), /本轮同步到群|查看消息渠道/)
      await page.keyboard.press("Escape")
      assert(await form.evaluate(el => el.scrollWidth <= el.clientWidth))
      if (shots) await form.screenshot({ path: join(shots, "channel-hint-"+width+".png"), animations:"disabled" })
      if (width === 850) await page.setViewportSize({ width, height: 800 })
      await page.evaluate(() => (window as FixtureWindow).fixture.settings())
      const dialog = page.getByRole("dialog", {name:"招乎群设置 客户经营报表优化"})
      await dialog.getByRole("heading", {name:"招乎群设置 客户经营报表优化", exact:true}).waitFor()
      await dialog.getByText("已连接招乎").waitFor()
      assert.equal(await page.evaluate(() => (window as FixtureWindow).fixture.searches.length), 0)
      if (shots) await page.screenshot({ path: join(shots, "settings-"+width+".png"), animations:"disabled" })
      await dialog.getByRole("tab", {name:"群成员"}).click()
      const row = dialog.getByRole("button", {name:/^李明 · 测试组/})
      await row.waitFor()
      assert(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth))
      if (shots) await page.screenshot({ path: join(shots, "members-"+width+".png"), animations:"disabled" })
      await row.click()
      const editor = page.getByRole("dialog", {name:"李明的业务角色"})
      await editor.getByRole("button", {name:"产品", exact:true}).click()
      const custom = editor.getByRole("textbox", {name:"自定义角色"})
      await custom.fill("需求评审")
      await custom.press("Enter")
      await editor.getByRole("button", {name:"需求评审", pressed:true}).waitFor()
      if (shots) await page.screenshot({ path: join(shots, "roles-"+width+".png"), animations:"disabled" })
      await editor.getByRole("button", {name:"保存"}).click()
      await dialog.getByRole("button", {name:"需求评审", exact:true}).click()
      await row.waitFor()
      assert.equal(await dialog.getByRole("button", {name:/编辑角色/}).count(),1)
      const memberSearch = dialog.getByRole("textbox", {name:"搜索姓名或群昵称"})
      const filters = dialog.getByRole("group", {name:"按业务角色筛选"})
      const filter = (name: string) => filters.getByRole("button", {name, exact:true})
      const removeRole = async (name: string, role: string) => {
        const popup = page.getByRole("dialog", {name:name+"的业务角色"})
        await popup.getByRole("button", {name:role, exact:true, pressed:true}).click()
        await popup.getByRole("button", {name:"保存"}).click()
        await popup.waitFor({state:"hidden"})
      }
      await memberSearch.fill("李明")
      await row.click()
      await page.evaluate(legacy => { (window as FixtureWindow).fixture.legacy = legacy }, width === 360)
      await removeRole("李明", "需求评审")
      await page.evaluate(() => { (window as FixtureWindow).fixture.legacy = false })
      await filters.getByRole("button", {name:"全部", pressed:true}).waitFor()
      await row.waitFor()
      assert.equal(await filter("需求评审").count(),0)
      assert.equal(await memberSearch.inputValue(),"李明")
      assert.equal(await dialog.getByRole("button", {name:/编辑角色/}).count(),2)
      assert(await filter("终审").isVisible(), "another page still owns this role")
      await memberSearch.fill("不存在的名字")
      await dialog.getByText("没有匹配的群成员").waitFor()
      await memberSearch.press("Escape")
      await row.waitFor()
      const list = dialog.getByRole("list", {name:"招乎群成员"})
      for (const index of [21, 41]) {
        await list.evaluate(list => { list.scrollTop = list.scrollHeight })
        await page.waitForFunction(offset => (window as FixtureWindow).fixture.searches.some(s => s.offset === offset), index-1)
        await dialog.getByRole("button", {name:new RegExp("协作成员 " + index)}).waitFor()
      }
      const scroll = await list.evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop })
      const searches = await page.evaluate(() => (window as FixtureWindow).fixture.searches.length)
      await dialog.getByRole("button", {name:/^协作成员 43 ·/}).click()
      await removeRole("协作成员 43", "终审")
      await filter("终审").waitFor({state:"detached"})
      assert(await filter("联合验收").isVisible())
      assert(await list.evaluate((el, previous) => el.scrollTop > 0 && Math.abs(el.scrollTop - previous) <= 56, scroll))
      assert.equal(await page.evaluate(() => (window as FixtureWindow).fixture.searches.length), searches)
      await filter("联合验收").click()
      const member9 = dialog.getByRole("button", {name:/^协作成员 9 ·/})
      await member9.click()
      await removeRole("协作成员 9", "联合验收")
      await member9.waitFor({state:"detached"})
      assert.equal(await filter("联合验收").getAttribute("aria-pressed"),"true")
      await list.evaluate(el => { el.scrollTop = el.scrollHeight })
      await page.waitForFunction(() => (window as FixtureWindow).fixture.searches.some(s => s.role === "联合验收" && s.offset === 19))
      await dialog.getByRole("button", {name:/^协作成员 29 ·/}).waitFor()
      await dialog.getByRole("tab", {name:"连接设置"}).click()
      await dialog.getByRole("button", {name:"解除本群接入"}).waitFor()
      await page.evaluate(() => document.documentElement.classList.add("dark"))
      await dialog.getByRole("tab", {name:"群成员"}).click()
      await row.waitFor()
      await row.click()
      await editor.getByRole("button", {name:"测试", pressed:true}).waitFor()
      await editor.getByRole("button", {name:"测试", pressed:true}).click()
      await editor.getByRole("button", {name:"取消"}).click()
      await row.click()
      await editor.getByRole("button", {name:"测试", pressed:true}).waitFor()
      if (shots) await page.screenshot({ path: join(shots, "roles-dark-"+width+".png"), animations:"disabled" })
      await page.keyboard.press("Escape")
      await editor.waitFor({state:"hidden"})
      await dialog.waitFor()
      await page.evaluate(() => (window as FixtureWindow).fixture.projectMembers())
      await page.getByRole("button", {name:"管理支付协作群"}).click()
      await page.getByRole("menuitem", {name:"群成员"}).click()
      await page.getByRole("textbox", {name:"搜索姓名或群昵称"}).fill("林夏")
      await page.getByRole("button", {name:/编辑角色.*林夏|林夏.*编辑角色/}).waitFor()
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
      if (shots) await page.screenshot({path: join(shots, "project-members-" + width + ".png"), animations:"disabled"})
      await page.getByRole("button", {name:"返回消息渠道"}).click()
      await page.getByRole("button", {name:"管理支付协作群"}).waitFor()
      // A one-off post owns the editor across reload and edits, independent of its retry ID.
      await page.evaluate(() => {
        const state = (window as FixtureWindow).fixture
        state.failSend = true
        state.project("key_updates")
      })
      await projectRange.click()
      await menu.getByText("本轮同步到群").click()
      await text.fill("需要群确认")
      await send.click()
      await form.getByText("测试发送失败").waitFor()
      await page.reload()
      await page.addStyleTag({ content: styles + bundle.outputFiles.find(f => f.path.endsWith(".css"))!.text })
      await page.addScriptTag({ content: bundle.outputFiles[0].text })
      await page.evaluate(() => (window as FixtureWindow).fixture.project("key_updates"))
      await form.waitFor()
      await text.press("End")
      await text.pressSequentially("AB")
      assert.equal(await text.inputValue(), "需要群确认AB")
      await form.getByTitle("本轮同步到「支付协作群」").waitFor()
      await send.click()
      await projectRange.waitFor()
      const edited = await page.evaluate(() => (window as FixtureWindow).fixture.sent.at(-1)!)
      assert.deepEqual(edited.slice(3), ["需要群确认AB"])
      await projectRange.click()
      await menu.getByText("本轮同步到群").click()
      await text.fill("待重新确认")
      await page.evaluate(() => (window as FixtureWindow).fixture.project("key_updates", 2, false))
      await form.getByText(/请取消本轮同步/).waitFor()
      assert.equal(await send.isDisabled(), true)
      await form.getByRole("button", { name: "发群方式" }).click()
      await menu.getByText("取消本轮同步").click()
      await projectRange.waitFor()
      assert.equal(await page.evaluate(() => (window as FixtureWindow).fixture.sent.length), 1)
      assert.deepEqual(errors, [])
      await page.close()
    }
    console.log("PASS: Zhaohu mentions, role settings, filters, virtual scrolling, keyboard, draft isolation and stale bindings")
  } finally { await browser.close() }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
