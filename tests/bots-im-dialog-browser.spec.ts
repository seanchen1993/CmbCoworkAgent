import assert from "node:assert/strict"
import { mkdtemp, writeFile, rm, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { createRequire } from "node:module"
import { build } from "esbuild"
import { _electron } from "playwright"

async function main() {
  const dir = await mkdtemp(join(tmpdir(), "bot-im-dialog-"))
  let app: Awaited<ReturnType<typeof _electron.launch>> | undefined
  try {
    const result = await build({
      stdin: {
        resolveDir: resolve("."),
        loader: "tsx",
        contents: `
import {pageBotProjects} from './src/shared/bots/project-page';import React from 'react';import {createRoot} from 'react-dom/client';import {BotImChannelDialog} from './src/renderer/src/components/bots/BotImChannelDialog';
import {BotContextProject,BotContextBanner} from './src/renderer/src/components/bots/BotContextProject';
import {applyThemePreference} from './src/renderer/src/lib/theme-preference';
import {BotGroupImportWorkPicker} from './src/renderer/src/components/bots/BotGroupImportWorkPicker';
window.setFixtureTheme=applyThemePreference;applyThemePreference('cmbdevclaw-white');
const state=window.fixture={connected:false,available:false,settingsOpened:0,attempts:[],selections:[],projectReads:0,projectUpdates:[],bindings:[],opened:[],historyReads:0,openedGroups:[],mainOpened:0,close:0,lost:true,targets:[],replacements:[],scope:'test-environment'};
Object.defineProperty(navigator, 'clipboard', {value:{writeText:async text=>{if(state.clipboardDenied)throw Error('denied');state.clipboard=text}}});
const api={status:async()=>({connected:state.connected,available:state.available,scope:state.scope}),replacementTargets:async(kind)=>state.targets.filter(b=>b.kind===kind),
list:async()=>{await state.listReady;return {items:state.bindings,before:null}},
create:async(botId,kind,operationId,replace,selection)=>{
  state.selections.push(selection);state.attempts.push(operationId);state.replacements.push(replace);
  if(state.lost){state.lost=false;throw new Error('回包丢失，请重试')}
  const target=replace??(kind==='dm'?state.targets.find(t=>t.kind==='dm'):undefined);
  const b={id:'binding-'+operationId,botId,kind,label:'测试 Bot',state:'pending',version:1,conversationKey:null,createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+600000).toISOString(),instruction:'/绑定Bot abcdefghijklmnopqrstuvwx',...(target?{replacedBindingId:target.bindingId??target.id}:{})};
  state.bindings=[selection && selection.mode!=='reconnect'?{...b,contextMode:'independent',...('workIds' in selection?{copiedWorkCount:selection.workIds.length,copiedPrivateHistory:selection.mode==='copy_private_history'}:{})}:b];
  if(target)state.targets=state.targets.filter(t=>t.id!==b.replacedBindingId);
  return b
},
revoke:async()=>{state.bindings=[{...state.bindings[0],state:'revoked',version:2,instruction:undefined}];return state.bindings[0]},
history:async()=>{state.historyReads++;return {items:state.bindings[0]?.state==='active'?[{id:'reply',kind:'bot',text:'这是群内通知的回复',senderId:'Bot',state:'accepted',replyToMessageId:null,createdAt:1,workId:'work-one'}]:[],before:null}}};
const bot={id:'bot',version:3,threadId:'native-original',name:'小 R',archived:false,defaultProjectId:'pay',threadContext:{revision:1,threadId:'native-original',projectId:'pay'}};
const choices=[{id:'private-work',parentThreadId:'native-original',title:'支付回归清单'},
  {id:'other-work',parentThreadId:'group-other',title:'群内隐藏任务'},
  ...Array.from({length:96},(_,i)=>({id:'choice-'+i,parentThreadId:'native-original',title:({1:'版本发布清单',2:'客户反馈整理',3:'接口回归检查',95:'历史归档 · 对账核验'})[i]??'迭代需求 '+i,
    state:'completed',updatedAt:Date.now()-i*86400000}))];
const client={hostId:'local',im:api,works:{
  recentForGroupImport:async()=>{
    state.recentReads=(state.recentReads||0)+1;
    if(state.delayRecent)await new Promise(resolve=>{state.releaseRecent=resolve});
    if(state.failRecent)throw new Error('暂时离线');
    return state.recentIds??['choice-1','choice-2','choice-3'];
  },
  list:async(_bot,cursor,query)=>{
    state.workReads=(state.workReads||0)+1;
    if(query==='延迟')await new Promise(resolve=>{state.releaseSearch=resolve});
    const items=choices.filter(w=>!query||w.title.includes(query)), start=Number(cursor||0);
    return {priority:[],items:items.slice(start,start+40),nextCursor:start+40<items.length?String(start+40):null}
  },
  summaries:async(_bot,ids)=>choices.filter(w=>w.id!==state.unavailable&&ids.includes(w.id))},
features:{projectPage:async(id,group,input)=>pageBotProjects(await client.features.projects(id,undefined,group),input),projects:async(_id,_group,_setup,ids)=>{state.projectReads++;const rows=[{id:'pay',name:'支付项目'},{id:'marketing',name:'营销项目'},...(state.extendedProjects?[{id:'ledger-a',name:'对账'},{id:'ledger-b',name:'对账'}]:[])];return ids?rows.filter(row=>ids.includes(row.id)):rows}},changeThreadProject:async(id,version,projectIds)=>{state.projectUpdates.push({id,version,projectIds});bot.threadContext={...bot.threadContext,projectIds}}};
const root=createRoot(document.getElementById('root'));
window.showDetails=()=>root.render(<><BotContextBanner bot={bot} client={client}/><BotContextProject bot={bot} client={client}/></>);
window.showShared=()=>{bot.threadContext={...bot.threadContext,mode:'reuse_bot_thread',groupLabel:'支付研发群',connected:true};window.showDetails()};
window.showDialog=()=>root.render(<BotImChannelDialog client={client} bot={bot} onOpenSettings={()=>state.settingsOpened++} onClose={()=>state.close++} onOpenWork={id=>state.opened.push(id)} onOpenMain={()=>state.mainOpened++} onOpenConversation={async id=>{if(state.openGroupError)throw Error(state.openGroupError);state.openedGroups.push(id)}}/>);
window.showAfterSplit=()=>{bot.threadContext={threadId:bot.threadId,revision:2,privateHistoryAfter:15,projectId:null};state.recentIds=[];window.showDialog()};
window.showOlderDesktop=()=>{delete client.works.recentForGroupImport;bot.threadContext={threadId:bot.threadId,revision:3,projectId:null};window.showDialog()};
window.showLargeSelection=()=>root.render(<BotGroupImportWorkPicker works={client.works} bot={bot}
  selected={choices.filter(w=>w.id.startsWith('choice-')).map(w=>w.id)} onSelect={()=>{}} includePrivateWorkspace={false} legacyTaskRetry={false} noRecentRuns={false}/>);
window.showDialog();`
      },
      bundle: true,
      format: "iife",
      platform: "browser",
      jsx: "automatic",
      write: false,
      outfile: join(dir, "fixture.js"),
      define: { "process.env.NODE_ENV": '"production"' },
      alias: { "@": resolve("src/renderer/src") }
    })
    const assets = process.env.BOT_TEST_APP_OUT
      ? join(process.env.BOT_TEST_APP_OUT, "renderer/assets")
      : undefined
    const css = assets
      ? (await readdir(assets)).filter((name) => name.startsWith("index-") && name.endsWith(".css"))
      : []
    await writeFile(
      join(dir, "index.html"),
      '<meta charset="UTF-8">' +
        css
          .map((name) => `<link rel="stylesheet" href="${pathToFileURL(join(assets!, name))}">`)
          .join("") +
        '<div id="root"></div><script>' +
        result.outputFiles.find((file) => file.path.endsWith(".js"))!.text +
        "</script><style>" +
        result.outputFiles
          .filter((file) => file.path.endsWith(".css"))
          .map((file) => file.text)
          .join("\n") +
        "</style>"
    )
    await writeFile(
      join(dir, "main.cjs"),
      `const {app,BrowserWindow,session}=require('electron');app.setPath('userData',${JSON.stringify(join(dir, "profile"))});app.whenReady().then(()=>{session.defaultSession.webRequest.onBeforeRequest((request,done)=>done({cancel:!request.url.startsWith('file:')&&!request.url.startsWith('data:')}));new BrowserWindow({show:false,width:1100,height:950,webPreferences:{backgroundThrottling:false}}).loadFile(${JSON.stringify(join(dir, "index.html"))})})`
    )
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    app = await _electron.launch({
      executablePath: createRequire(import.meta.url)("electron"),
      args: [join(dir, "main.cjs")],
      env,
      timeout: 15000
    })
    const page = await app.firstWindow({ timeout: 15000 }),
      errors: string[] = []
    page.setDefaultTimeout(15000)
    page.on("pageerror", (error) => errors.push(error.message))
    const screenshot = async (name: string, selector?: string) => {
      if (process.env.BOT_TEST_APP_OUT)
        await (selector ? page.locator(selector) : page).screenshot({
          path: join(process.env.BOT_TEST_APP_OUT, "artifacts", name),
          animations: "disabled"
        })
    }
    // Deliver a new gateway response and let the open dialog discover it by polling.
    const groupResult = async (update: Record<string, unknown>, heading: string) => {
      await page.evaluate(update => {
        const f = (window as any).fixture
        const previous = f.bindings[0]
        f.bindings = [{ ...previous, version: previous.version + 1, ...update }]
      }, update)
      await page.getByRole("dialog", { name: heading, exact: true }).waitFor()
    }
    await page.getByText("尚未连接招乎", { exact: true }).waitFor()
    assert(await page.getByRole("button", { name: "生成绑定指令" }).isDisabled())
    await screenshot("bot-im-connect-offline.png")
    await page.getByRole("radio", { name: "招乎群聊", exact: true }).check()
    await page.getByText("连接招乎后，即可复制指令。", { exact: true }).waitFor()
    assert(await page.getByRole("button", { name: "复制接入指令", exact: true }).isDisabled())
    await screenshot("bot-im-group-offline.png", '[role="dialog"]')
    await page.getByRole("radio", { name: "本人私聊", exact: true }).check()
    await page.getByRole("button", { name: "去设置", exact: true }).click()
    assert.equal(await page.evaluate(() => (window as any).fixture.settingsOpened), 1)
    await page.evaluate(() => {
      ;(window as any).fixture.connected = true
    })
    await page.getByRole("button", { name: "刷新", exact: true }).click()
    await page
      .getByText("当前网关尚未开启 Bot 接入，请升级并启用后重试。", { exact: true })
      .waitFor()
    assert(await page.getByRole("button", { name: "生成绑定指令" }).isDisabled())
    await page.evaluate(() => {
      ;(window as any).fixture.available = true
    })
    await page.getByRole("button", { name: "刷新", exact: true }).click()
    await page.getByText("招乎服务已连接", { exact: true }).waitFor()
    const directChat = page.getByRole("radio", { name: "本人私聊", exact: true })
    const groupChat = page.getByRole("radio", { name: "招乎群聊", exact: true })
    const blank = page.getByRole("radio", { name: "从空白开始", exact: true })
    const bring = page.getByRole("radio", { name: "从私聊带入内容", exact: true })
    const copyGroup = page.getByRole("button", { name: "复制接入指令", exact: true })
    const sharedChat = page.getByRole("checkbox", { name: "私聊记录", exact: true })
    const groupProject = page.getByRole("dialog").getByRole("combobox", { name: /项目/ })
    assert(await directChat.isChecked())
    const advanced = page.getByRole("button", { name: "高级设置", exact: true })
    const files = page.getByRole("checkbox", { name: "私聊工作区文件", exact: true })
    assert.equal(await advanced.count(), 0)
    assert.equal(await sharedChat.count(), 0)
    assert.equal(await groupProject.count(), 0)
    await groupChat.check()
    assert(await blank.isChecked())
    const current = page.getByRole("radio", { name: "将群接到当前 Bot 对话", exact: true })
    await current.check()
    assert(await page.getByRole("button", { name: "确认并复制接入指令" }).isEnabled())
    assert(await page.getByText("接入成功后，原招乎私聊连接会解除。").isVisible())
    assert.equal(await advanced.count(), 0)
    await blank.check()
    assert.equal(await sharedChat.count(), 0)
    assert.equal(await advanced.count(), 0)
    assert.equal(await page.getByRole("button", { name: "选择独立任务" }).count(), 0)
    assert(await copyGroup.isEnabled())
    await screenshot("bot-im-connect-ready.png")
    await screenshot("bot-im-group-independent.png", '[role="dialog"]')
    assert.equal(await page.evaluate(() => (window as any).fixture.recentReads || 0), 0)
    await page.evaluate(() => { (window as any).fixture.delayRecent = true })
    await blank.focus()
    await blank.press("ArrowDown")
    assert(await bring.isChecked())
    await page.getByText("正在读取最近运行的任务…", { exact: true }).waitFor()
    assert(await copyGroup.isDisabled())
    await page.waitForFunction(() => typeof (window as any).fixture.releaseRecent === "function")
    await page.evaluate(() => { const f = (window as any).fixture; f.delayRecent = false; f.releaseRecent() })
    const defaults = page.getByText(/私聊记录、工作区文件和最近运行的 3 项任务会带入群聊/)
    await defaults.waitFor()
    assert(await copyGroup.isEnabled())
    assert.equal(await page.evaluate(() => (window as any).fixture.workReads || 0), 0)
    assert.equal(await advanced.getAttribute("aria-expanded"), "false")
    assert.equal(await sharedChat.count(), 0)
    assert.equal(await page.locator(".bot-im-start-choices button:visible").count(), 1)
    await page.getByText("群聊怎么开始？", { exact: true }).click()
    await screenshot("bot-im-group-import-default.png", ".bot-im-connect-group-chat")
    await advanced.click()
    assert(await sharedChat.isChecked())
    assert(await files.isChecked())
    await page.getByRole("checkbox", { name: "客户反馈整理", exact: true }).waitFor()
    assert(await page.getByRole("checkbox", { name: "客户反馈整理", exact: true }).isChecked())
    await screenshot("bot-im-group-import-settings.png", ".bot-im-connect-group-chat")
    const clearTasks = page.getByRole("button", { name: "清空已选任务" })
    await clearTasks.click()
    await files.uncheck()
    await page.getByText(/聊天记录只保留文字/).waitFor()
    await sharedChat.uncheck()
    await page.getByText("请至少选一项要带入的内容。", { exact: true }).waitFor()
    assert(await copyGroup.isDisabled())
    await sharedChat.check()
    await page.getByText(/^私聊记录会带入群聊/).waitFor()
    await screenshot("bot-im-group-history-only.png", '[role="dialog"]')
    await files.check()
    await advanced.click()
    await page.getByText(/^私聊记录和工作区文件会带入群聊/).waitFor()
    assert.equal(await groupProject.count(), 0)
    assert.equal(await page.getByText("支付项目", { exact: true }).count(), 0)
    await page.getByRole("button", { name: "复制接入指令", exact: true }).waitFor()
    await screenshot("bot-im-group-copy.png", '[role="dialog"]')
    await page.setViewportSize({ width: 360, height: 700 })
    await page.evaluate(() => (window as any).setFixtureTheme("codex-dark"))
    assert(await page.locator(".bot-im-connect-body").evaluate(el => el.scrollWidth === el.clientWidth))
    await page.getByRole("button", { name: "复制接入指令", exact: true }).scrollIntoViewIfNeeded()
    await screenshot("bot-im-group-copy-compact-dark.png", '[role="dialog"]')
    await page.setViewportSize({ width: 1100, height: 950 })
    await page.evaluate(() => (window as any).setFixtureTheme("cmbdevclaw-white"))
    assert.equal(await page.evaluate(() => (window as any).fixture.attempts.length), 0)
    await blank.check()
    assert.equal(await sharedChat.count(), 0)
    assert.equal(await advanced.count(), 0)
    await bring.check()
    await page.getByText(/^私聊记录和工作区文件会带入群聊/).waitFor()
    await advanced.click()
    assert(await sharedChat.isChecked() && await files.isChecked())
    assert.equal(await clearTasks.count(), 0)
    await page.evaluate(() => { (window as any).fixture.available = false })
    await page.getByRole("button", { name: "刷新", exact: true }).click()
    await page.getByText("需要启用 Bot 接入", { exact: true }).waitFor()
    assert(await copyGroup.isDisabled())
    await page.evaluate(() => { (window as any).fixture.available = true })
    await page.getByRole("button", { name: "刷新", exact: true }).click()
    await page.getByText("招乎服务已连接", { exact: true }).waitFor()
    assert(await bring.isChecked())
    assert(await sharedChat.isChecked())
    await sharedChat.uncheck()
    assert.equal(await sharedChat.isChecked(), false)
    await page.getByRole("button", { name: "复制接入指令" }).click()
    await page.getByRole("alert").getByText("回包丢失，请重试").waitFor()
    assert(await sharedChat.isDisabled())
    await page.getByRole("button", { name: "重试复制接入指令" }).click()
    await page.getByText("/绑定Bot abcdefghijklmnopqrstuvwx", { exact: true }).waitFor()
    await page.getByRole("heading", { name: "在招乎群发送接入指令", exact: true }).waitFor()
    assert.equal(await page.evaluate(() => (window as any).fixture.clipboard), "/绑定Bot abcdefghijklmnopqrstuvwx")
    await page
      .getByText("在目标招乎群 @CMBDevClaw Bot，粘贴并发送这条指令。", { exact: true })
      .waitFor()
    assert.equal(await page.evaluate(() => new Set((window as any).fixture.attempts).size), 1)
    assert.deepEqual(await page.evaluate(() => (window as any).fixture.selections.slice(0, 2)), [
      { mode: "independent", includeWorkspaceFiles: true }, { mode: "independent", includeWorkspaceFiles: true }
    ])
    assert.equal(await advanced.count(), 0)
    await page.getByRole("button", { name: /^(复制绑定指令|已复制)$/ }).click()
    await page.getByRole("button", { name: "已复制", exact: true }).waitFor()
    await screenshot("bot-im-connect-pending.png")
    await page.evaluate(() => (window as any).setFixtureTheme("codex-dark"))
    await screenshot("bot-im-connect-pending-dark.png")
    await page.setViewportSize({ width: 420, height: 760 })
    await screenshot("bot-im-connect-compact.png")
    assert.equal(
      await page.locator("[role=dialog]").evaluate((el) => el.scrollWidth > el.clientWidth),
      false
    )
    assert.equal(
      await page.locator(".bot-im-connect-body").evaluate((el) => el.scrollWidth > el.clientWidth),
      false
    )
    await page.setViewportSize({ width: 1100, height: 950 })
    await page.evaluate(() => (window as any).setFixtureTheme("cmbdevclaw-white"))
    await groupResult({ state: "active", conversationKey: "group", peerLabel: "工作组", copiedWorkspaceFileCount: 2 }, "群聊已接入")
    await page.getByText("2 个工作空间文件", { exact: true }).waitFor()
    assert.equal(await page.locator(".bot-im-connect-code, .bot-im-connect-help, .bot-im-connect-history, .bot-im-connect-status").count(), 0)
    assert.equal(await page.evaluate(() => (window as any).fixture.historyReads), 0)
    const openGroup = page.getByRole("button", { name: "打开群对话", exact: true })
    const closedBeforeGroup = await page.evaluate(() => (window as any).fixture.close)
    await page.evaluate(() => { (window as any).fixture.openGroupError = "群对话暂时无法打开" })
    await openGroup.click()
    await page.getByRole("alert").getByText("群对话暂时无法打开").waitFor()
    assert.equal(await page.evaluate(() => (window as any).fixture.close), closedBeforeGroup)
    await page.evaluate(() => { (window as any).fixture.openGroupError = null })
    await openGroup.click()
    assert.equal(await page.evaluate(() => (window as any).fixture.openedGroups[0] === (window as any).fixture.bindings[0].id), true)
    assert.equal(await page.evaluate(() => (window as any).fixture.close), closedBeforeGroup + 1)
    await page.getByRole("button", { name: "返回接入设置", exact: true }).click()
    await page.getByRole("button", { name: /^工作组/ }).click()
    assert.equal(await page.evaluate(() => (window as any).fixture.historyReads), 0)
    await page.getByText("消息收发记录", { exact: true }).click()
    await page.getByText("这是群内通知的回复", { exact: true }).waitFor()
    await page.getByText("网关已接收", { exact: true }).waitFor()
    if (process.env.BOT_TEST_APP_OUT)
      await page.screenshot({
        path: join(process.env.BOT_TEST_APP_OUT, "artifacts/bot-im-dialog.png"),
        fullPage: true
      })
    await page.getByRole("button", { name: "打开独立任务" }).click()
    assert.deepEqual(await page.evaluate(() => (window as any).fixture.opened), ["work-one"])
    await page.getByRole("button", { name: "解除本群接入", exact: true }).click()
    await page.getByText("已撤销", { exact: true }).waitFor()
    assert.equal(await page.getByRole("button", { name: "解除本群接入", exact: true }).count(), 0)
    await page.evaluate(() => {
      ;(window as any).fixture.bindings = [
        {
          id: "owner-dm",
          botId: "bot",
          kind: "dm",
          label: "本人",
          state: "active",
          version: 1,
          conversationKey: "dm",
          createdAt: new Date().toISOString()
        }
      ]
    })
    await page.getByRole("button", { name: "刷新", exact: true }).click()
    await page.getByRole("button", { name: /^本人私聊/ }).click()
    await page.getByText("已接入 App 主对话，私聊回复会同步到招乎。", { exact: true }).waitFor()
    if (process.env.BOT_TEST_APP_OUT)
      await page.screenshot({
        path: join(process.env.BOT_TEST_APP_OUT, "artifacts/bot-personal-im-dialog.png"),
        fullPage: true
      })
    const closedBeforeMain = await page.evaluate(() => (window as any).fixture.close)
    await page.getByRole("button", { name: "打开主对话", exact: true }).click()
    assert.equal(await page.evaluate(() => (window as any).fixture.mainOpened), 1)
    assert.equal(await page.evaluate(() => (window as any).fixture.close), closedBeforeMain + 1)
    // Private binding keeps the original generate-and-send path, with no
    // replacement selector. Retry keeps the exact old target.
    await page.evaluate(() => {
      const f = (window as any).fixture
      f.targets = [
        {
          id: "previous-dm",
          botId: "old-bot",
          kind: "dm",
          label: "原服务 Bot",
          state: "active",
          version: 1
        },
        {
          id: "previous-group",
          botId: "old-bot",
          kind: "group",
          peerLabel: "产品协作群",
          label: "原服务 Bot",
          state: "active",
          version: 1
        }
      ]
      f.lost = true
    })
    await directChat.check()
    await page.getByRole("button", { name: "生成绑定指令", exact: true }).waitFor()
    await page
      .getByText("用本人账号，将指令私发给 @CMBDevClaw Bot。", { exact: true })
      .waitFor()
    await page
      .getByText("生成新指令会自动解除原私聊绑定；发送后连接此 Bot，历史消息与任务保留。", {
        exact: true
      })
      .waitFor()
    assert.equal(await page.getByRole("combobox", { name: "换绑目标" }).count(), 0)
    // Private target resolution belongs to the main process, not renderer metadata.
    await page.evaluate(() => {
      const f = (window as any).fixture
      f.targets = f.targets.map((binding: any) =>
        binding.kind === "dm" ? { ...binding, version: 2 } : binding
      )
    })
    await screenshot("bot-im-replace-dm.png")
    await page.getByRole("button", { name: "生成绑定指令", exact: true }).click()
    await page.getByRole("alert").getByText("回包丢失，请重试").waitFor()
    await page.getByRole("button", { name: "生成绑定指令", exact: true }).click()
    await page
      .getByText("原私聊绑定已解除。发送下方指令后连接此 Bot，历史消息与任务保留。", {
        exact: true
      })
      .waitFor()
    await page
      .getByText("在招乎打开与 @CMBDevClaw Bot 的私聊，粘贴并发送这条指令。", { exact: true })
      .waitFor()
    const attempts = await page.evaluate(() => (window as any).fixture.attempts.slice(-2))
    assert.equal(attempts[0], attempts[1])
    assert.deepEqual(await page.evaluate(() => (window as any).fixture.replacements.slice(-2)), [
      undefined,
      undefined
    ])
    await groupChat.check()
    await page.getByText("更换已接入群的 Bot", {exact: true}).click()
    await page.getByRole("combobox", { name: "换绑目标" }).waitFor()
    assert.equal(await page.getByRole("combobox", { name: "换绑目标" }).inputValue(), "")
    await page.getByRole("combobox", { name: "换绑目标" }).selectOption("previous-group")
    await bring.check()
    await defaults.waitFor()
    await page.getByRole("button", { name: "换绑并复制指令", exact: true }).waitFor()
    await blank.check()
    await screenshot("bot-im-replace-group.png")
    await page.evaluate(() => (window as any).setFixtureTheme("codex-dark"))
    await screenshot("bot-im-replace-group-dark.png")
    await page.setViewportSize({ width: 420, height: 760 })
    await screenshot("bot-im-replace-compact.png")
    assert.equal(
      await page.locator(".bot-im-connect-body").evaluate((el) => el.scrollWidth > el.clientWidth),
      false
    )
    await page.getByRole("button", { name: "换绑并复制指令", exact: true }).click()
    assert.deepEqual(await page.evaluate(() => (window as any).fixture.selections.at(-1)), { mode: "independent" })
    assert.deepEqual(await page.evaluate(() => (window as any).fixture.replacements.at(-1)), {
      botId: "old-bot",
      bindingId: "previous-group",
      version: 1
    })
    await page
      .getByText("原接入已解除。发送下方指令后完成换绑，原会话记录会保留。", { exact: true })
      .waitFor()
    // An in-place gateway switch must discard old history and retry operations.
    await page.evaluate(() => {
      const f = (window as any).fixture
      f.scope = "production-environment"
      f.bindings = []
      f.targets = []
    })
    await page.getByRole("button", { name: "刷新状态", exact: true }).click()
    await page.getByRole("region", { name: "已有接入" }).waitFor({ state: "detached" })
    assert.equal(await page.getByRole("button", { name: "换绑并复制指令", exact: true }).count(), 0)
    await page.getByRole("button", { name: "复制接入指令", exact: true }).click()
    assert.equal(await page.evaluate(() => (window as any).fixture.replacements.at(-1)), undefined)
    await page.getByText("/绑定Bot abcdefghijklmnopqrstuvwx", { exact: true }).waitFor()
    await page.getByRole("button", { name: "返回接入设置" }).click()
    assert(await blank.isChecked())
    await page.getByText("/绑定Bot abcdefghijklmnopqrstuvwx", { exact: true }).waitFor({ state: "hidden" })
    assert.equal(await groupProject.count(), 0)
    await page.evaluate(() => { (window as any).fixture.clipboardDenied = true })
    await page.evaluate(() => { (window as any).fixture.failRecent = true })
    await bring.check()
    await page.getByText(/未能读取最近任务/).waitFor()
    assert(await copyGroup.isDisabled())
    await page.evaluate(() => { (window as any).fixture.failRecent = false; (window as any).fixture.delayRecent = true; delete (window as any).fixture.releaseRecent })
    await page.getByRole("button", { name: "重试", exact: true }).click()
    await page.waitForFunction(() => typeof (window as any).fixture.releaseRecent === "function")
    await advanced.click()
    await sharedChat.uncheck()
    await files.uncheck()
    await page.getByRole("checkbox",{name:"支付回归清单"}).check()
    await page.evaluate(() => { const f = (window as any).fixture; f.delayRecent = false; f.releaseRecent() })
    await page.getByText(/共用私聊工作区的任务只带入已交付附件/).waitFor()
    assert.equal(await page.getByText("群内隐藏任务").count(),0)
    await page.getByText("已选 1 项", {exact: true}).waitFor()
    await screenshot("bot-group-copy-selection.png", '[role="dialog"]')
    await advanced.click()
    await page.getByText(/^1 项任务会带入群聊/).waitFor()
    await screenshot("bot-im-group-task-only.png", ".bot-im-connect-setup")
    await advanced.click()
    await page.getByRole("button", { name: "查看全部任务", exact: true }).click()
    const search = page.getByRole("searchbox", { name: "搜索可带入的任务" })
    const chosen = page.getByRole("button", { name: "只看已选" })
    await page.getByRole("button", { name: "下一页任务" }).click()
    await page.getByText("第 2 页").waitFor()
    await page.getByRole("checkbox", { name: "迭代需求 42", exact: true }).check()
    assert.ok(await page.locator(".bot-im-copy-list input[type=checkbox]").count() <= 40)
    await screenshot("bot-group-task-picker.png", ".bot-im-copy-works")
    await page.getByRole("button", { name: "上一页任务" }).click()
    assert.ok(await page.getByRole("checkbox", { name: "支付回归清单" }).isChecked())
    await search.fill("延迟")
    await page.waitForFunction(() => typeof (window as any).fixture.releaseSearch === "function")
    await search.fill("对账核验")
    await page.getByRole("checkbox", { name: "历史归档 · 对账核验" }).check()
    await page.evaluate(() => (window as any).fixture.releaseSearch())
    await chosen.click()
    await page.getByRole("checkbox", { name: "支付回归清单" }).waitFor()
    assert.equal(await page.locator(".bot-im-copy-list input:checked").count(), 3)
    await screenshot("bot-group-import-selected.png", ".bot-im-work-picker")
    await page.getByRole("checkbox", { name: "迭代需求 42", exact: true }).click()
    await page.getByText("已选 2 项", {exact: true}).waitFor()
    await page.getByRole("button", { name: "查看全部任务" }).click()
    await search.fill("不存在的名称")
    await page.getByText("没有匹配的任务").waitFor()
    await page.evaluate(() => { (window as any).fixture.unavailable = "choice-95" })
    await chosen.click()
    await page.getByRole("button", { name: "从已选中移除" }).click()
    await page.getByText("已选 1 项", {exact: true}).waitFor()
    // create() returns the wire receipt. The annotated list may arrive later.
    await page.evaluate(() => {
      const f = (window as any).fixture
      f.listReady = new Promise<void>(resolve => { f.releaseList = resolve })
    })
    await page.getByRole("button",{name:"复制接入指令"}).click()
    assert.deepEqual(await page.evaluate(()=>(window as any).fixture.selections.at(-1)),{mode:"copy_tasks",workIds:["private-work"],useOriginalTaskWorkspaces:true})
    await page.getByText("1 项任务", { exact: true }).waitFor()
    await page.getByText("未能复制，请选中上方指令手动复制。", { exact: true }).waitFor()
    const attemptsBeforeCopy = await page.evaluate(() => (window as any).fixture.attempts.length)
    await page.evaluate(() => { (window as any).fixture.clipboardDenied = false })
    await page.getByRole("button", { name: /^(复制绑定指令|已复制)$/ }).click()
    assert.equal(await page.evaluate(() => (window as any).fixture.attempts.length), attemptsBeforeCopy)
    await page.evaluate(() => (window as any).fixture.releaseList())
    await page.getByRole("button", { name: "返回接入设置" }).click()
    await page.getByRole("button", { name: "复制绑定指令", exact: true }).waitFor({state: "hidden"})
    await bring.check()
    await defaults.waitFor()
    await copyGroup.click()
    await page.getByRole("heading", { name: "在招乎群发送接入指令", exact: true }).waitFor()
    assert.deepEqual(await page.evaluate(() => (window as any).fixture.selections.at(-1)), {
      mode: "copy_private_history", workIds: ["choice-1","choice-2","choice-3"], useOriginalTaskWorkspaces: true, includeWorkspaceFiles: true
    })
    await groupResult({ state: "expired" }, "接入指令已过期")
    assert.equal(await openGroup.count(), 0)
    assert.equal(await page.locator(".bot-im-connect-code").count(), 0)
    await screenshot("bot-im-receipt-expired.png", '[role="dialog"]')
    await page.getByRole("button", { name: "返回接入设置" }).click()
    await directChat.check()
    await page.evaluate(() => {
      const f = (window as any).fixture
      localStorage.setItem(`bot-im-create:local:${f.scope}:bot:group`, JSON.stringify({
        operationId: "retry-task-without-folder", selection: { mode: "copy_private_history", workIds: ["private-work"] }
      }))
    })
    await groupChat.check()
    await page.getByRole("button", { name: "重新选择接入" }).waitFor()
    assert(await bring.isChecked())
    await page.getByText(/^私聊记录和1 项任务会带入群聊/).waitFor()
    await page.getByRole("button", { name: "重试复制接入指令", exact: true }).click()
    assert.deepEqual(await page.evaluate(() => (window as any).fixture.selections.at(-1)), {
      mode: "copy_private_history", workIds: ["private-work"]
    })
    await groupResult({ state: "active", peerLabel: "产品协作群", copiedPrivateHistory: undefined }, "群聊已接入")
    await page.getByText("私聊记录、1 项任务", { exact: true }).waitFor()
    await page.setViewportSize({ width: 1100, height: 950 })
    await page.evaluate(() => (window as any).setFixtureTheme("cmbdevclaw-white"))
    await screenshot("bot-im-receipt-active.png", '[role="dialog"]')
    await page.evaluate(() => (window as any).setFixtureTheme("codex-dark"))
    await page.setViewportSize({ width: 320, height: 480 })
    const longGroup = "研发协作群" + "ReleaseEngineering".repeat(6)
    await groupResult({ peerLabel: longGroup }, "群聊已接入")
    await page.getByText(longGroup, { exact: true }).waitFor()
    for (const selector of ['[role="dialog"]', ".bot-im-receipt-body", ".bot-im-receipt-summary dd"]) {
      assert(await page.locator(selector).evaluateAll(nodes => nodes.every(el => el.scrollWidth <= el.clientWidth)))
    }
    await screenshot("bot-im-receipt-compact-dark.png", '[role="dialog"]')
    await page.setViewportSize({ width: 1100, height: 950 })
    await page.evaluate(() => (window as any).setFixtureTheme("cmbdevclaw-white"))
    await groupResult({ localError: "任务文件复制失败。", peerLabel: "产品协作群" }, "群聊接入未完成")
    await page.getByRole("alert").getByText(/任务文件复制失败/).waitFor()
    assert.equal(await openGroup.count(), 0)
    assert.equal(await page.getByText("已带入", { exact: true }).count(), 0)
    await screenshot("bot-im-receipt-error.png", '[role="dialog"]')
    await page.getByRole("button", { name: "返回接入设置" }).click()
    await directChat.check()
    await page.evaluate(() => {
      const f = (window as any).fixture
      localStorage.setItem(`bot-im-create:local:${f.scope}:bot:group`, JSON.stringify({
        operationId: "retry-previous-version", selection: { mode: "independent", projectId: "pay" }
      }))
    })
    await groupChat.check()
    await page.getByRole("button", { name: "重新选择接入" }).waitFor()
    assert(await blank.isChecked())
    assert.equal(await sharedChat.count(), 0)
    assert.equal(await groupProject.count(), 0)
    await page.getByRole("button", { name: "重试复制接入指令", exact: true }).click()
    assert.equal(await page.evaluate(() => (window as any).fixture.attempts.at(-1)), "retry-previous-version")
    assert.deepEqual(await page.evaluate(() => (window as any).fixture.selections.at(-1)), {
      mode: "independent", projectId: "pay"
    })
    assert.equal(await page.evaluate(() => (window as any).fixture.projectReads), 0)
    await groupResult({ state: "revoked" }, "群聊接入已撤销")
    assert.equal(await page.locator(".bot-im-connect-code").count(), 0)
    assert.equal(await openGroup.count(), 0)
    assert.deepEqual(await page.evaluate(() => (window as any).fixture.projectUpdates), [])
    await page.evaluate(()=>(window as any).showShared())
    await page.getByText("主对话与「支付研发群」共享",{exact:true}).waitFor()
    await page.getByRole("button", {name:"关联项目", exact:true}).getByText("已关联 1 个", {exact:true}).waitFor()
    assert.equal(await page.evaluate(() => (window as any).fixture.projectReads), 0)
    await screenshot("bot-context-sharing-active.png", ".bot-context-banner")
    await page.getByRole("button",{name:"关联项目",exact:true}).click()
    const pay = page.getByRole("checkbox", {name:"支付项目", exact:true})
    assert(await pay.isChecked())
    const projectSearch = page.getByRole("textbox", { name: "搜索项目" })
    await projectSearch.waitFor()
    assert.equal(await page.getByRole("checkbox").count(), 2, "Search is always available even with just two projects")
    await page.evaluate(() => (window as any).setFixtureTheme("codex-dark"))
    await page.setViewportSize({ width: 320, height: 400 })
    await projectSearch.fill("找不到的项目")
    await page.getByText("没有匹配的项目").waitFor()
    const projectDialog = page.getByRole("dialog", { name: "关联项目", exact: true })
    const compactBounds = await projectDialog.evaluate(async el => {
      await Promise.allSettled(el.getAnimations().map(animation => animation.finished))
      const { left, right, top, bottom } = el.getBoundingClientRect()
      return {left, right, top, bottom, width: innerWidth, height: innerHeight, scroll: el.scrollWidth, client: el.clientWidth}
    })
    assert(compactBounds.left >= 0 && compactBounds.top >= 0 && compactBounds.right <= compactBounds.width &&
      compactBounds.bottom <= compactBounds.height && compactBounds.scroll <= compactBounds.client, JSON.stringify(compactBounds))
    await page.getByRole("button", { name: "清除搜索" }).click()
    await screenshot("bot-project-picker-dark-compact.png", '[role="dialog"]')
    await page.setViewportSize({ width: 1100, height: 950 })
    await page.evaluate(() => (window as any).setFixtureTheme("cmbdevclaw-white"))
    await pay.uncheck()
    await page.getByText("取消关联只影响新任务，已有任务可以继续。").waitFor()
    await page.getByRole("button",{name:"保存",exact:true}).click()
    assert.deepEqual(await page.evaluate(()=>(window as any).fixture.projectUpdates),[{id:"bot",version:3,projectIds:[]}])
    await page.evaluate(() => { (window as any).fixture.extendedProjects = true })
    await page.getByRole("button",{name:"关联项目",exact:true}).click()
    await pay.check()
    await projectSearch.fill("营销")
    await page.getByRole("checkbox",{name:"营销项目"}).check()
    await projectSearch.fill("对账")
    await page.getByRole("checkbox", { name: /对账.*ledger-/ }).nth(1).waitFor()
    assert.equal(await page.getByRole("checkbox", { name: /对账.*ledger-/ }).count(), 2)
    await page.getByRole("button", { name: "已选 2 个", exact: true }).waitFor()
    await page.getByRole("button",{name:"保存",exact:true}).click()
    assert.deepEqual(await page.evaluate(()=>(window as any).fixture.projectUpdates.at(-1).projectIds),["pay","marketing"])
    await page.evaluate(() => {
      const f = (window as any).fixture
      localStorage.setItem(`bot-im-create:local:${f.scope}:bot:group`, JSON.stringify({
        operationId: "retry-reconnect",
        selection: { mode: "reconnect", previousBindingId: "prior-group" }
      }))
      ;(window as any).showDialog()
    })
    await page.getByText(/主对话也与「支付研发群」共享/).waitFor()
    await groupChat.check()
    await page.getByText(/重新接入原群后/).waitFor()
    assert.equal(await advanced.count(), 0)
    assert.equal(await sharedChat.count(), 0)
    assert.equal(await groupProject.count(), 0)
    await page.getByRole("button", { name: "重试接入原群", exact: true }).click()
    assert.deepEqual(await page.evaluate(() => (window as any).fixture.selections.at(-1)), {
      mode: "reconnect", previousBindingId: "prior-group"
    })
    await page.getByRole("button", { name: "返回接入设置" }).click()
    await bring.check()
    await advanced.click()
    assert(await files.isDisabled() && !await files.isChecked())
    assert(await sharedChat.isDisabled() && !await sharedChat.isChecked())
    assert(await copyGroup.isDisabled())
    await page.evaluate(() => (window as any).showDetails())
    await page.getByRole("button", { name: "关联项目", exact: true }).waitFor()
    await page.evaluate(() => (window as any).showAfterSplit())
    await groupChat.check()
    assert(await current.isEnabled())
    await current.check()
    await page.getByText(/可以参考之前的私聊和群聊记录/).waitFor()
    await bring.check()
    await page.getByText(/^恢复私聊后的聊天记录会带入群聊/).waitFor()
    assert(await copyGroup.isEnabled())
    await advanced.click()
    await page.getByText(/近 30 天没有运行过的私聊任务/).waitFor()
    assert(await sharedChat.isChecked() && await files.isDisabled() && !await files.isChecked())
    await copyGroup.click()
    await page.getByRole("heading", { name: "在招乎群发送接入指令" }).waitFor()
    assert.deepEqual(await page.evaluate(() => (window as any).fixture.selections.at(-1)),
      { mode: "copy_private_history", workIds: [] })
    await page.evaluate(() => (window as any).showDetails())
    await page.getByRole("button", { name: "关联项目", exact: true }).waitFor()
    await page.evaluate(() => (window as any).showOlderDesktop())
    await groupChat.check()
    await bring.check()
    await advanced.click()
    await page.getByText(/更新并重启 App 后可自动勾选最近任务/).waitFor()
    assert(await copyGroup.isEnabled())
    await page.getByRole("checkbox", { name: "支付回归清单", exact: true }).check()
    await page.getByText("已选 1 项", { exact: true }).waitFor()
    await page.evaluate(() => { (window as any).fixture.unavailable = null; (window as any).showLargeSelection() })
    await page.getByText("已选 96 项", {exact: true}).waitFor()
    await page.getByRole("button", { name: "查看全部任务", exact: true }).waitFor()
    await page.getByRole("checkbox", { name: "迭代需求 0", exact: true }).waitFor()
    assert.equal(await page.locator(".bot-im-copy-list input:checked").count(), 40)
    await page.getByRole("button", { name: "下一页任务" }).click()
    await page.getByRole("checkbox", { name: "迭代需求 40", exact: true }).waitFor()
    assert.equal(await page.locator(".bot-im-copy-list input:checked").count(), 40)
    await page.getByRole("button", { name: "下一页任务" }).click()
    await page.getByRole("checkbox", { name: "历史归档 · 对账核验" }).waitFor()
    assert.equal(await page.locator(".bot-im-copy-list input:checked").count(), 16)
    assert.ok(await page.getByRole("button", { name: "下一页任务" }).isDisabled())
    console.log("PASS: task search, stale response, cross-page selection, missing work removal and 96 selected tasks in three pages")
    console.log("PASS: group receipts from pending to active, expiry, revocation or local import error; group navigation, lazy delivery log, compact and dark layout")
    console.log("PASS: opt-in defaults, one advanced control, lazy reads, history-only and workspace-only choices, delayed defaults cannot overwrite manual edits, legacy sharing and empty recent list")
    console.log("PASS: binding never reads or edits projects, new group carries only conversation mode, legacy retry preserved, one-time private chat copy, optional scoped tasks, separate project editor")
    assert.deepEqual(errors, [])
    console.log(
      "PASS: IM dialog capability fallback, stable replacement retry, selected group replacement, environment isolation, reply status and navigation"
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
