import assert from "node:assert/strict"
import { mkdtemp, writeFile, rm, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { createRequire } from "node:module"
import { build } from "esbuild"
import { _electron } from "playwright"
import type { BotImReplacement } from "../src/shared/bots/im-channel"
import type { CreateZhaohuGroupInput } from "../src/shared/bots/im-create-group"

type CreationWindow = typeof window & {
  fixture: {
    queries: string[]
    finishDirectory(): void
    newGroups: CreateZhaohuGroupInput[]
    openedGroups: string[]
    attempts: string[]
    replacements: Array<BotImReplacement | null | undefined>
    clipboard?: string
    clipboardDenied?: boolean
    mainOpened: number
    close: number
    createError?: string
    reason?: string
    pending?: boolean
    scope: string
    accountScope?: string
    available: boolean
    connected: boolean
  }
  prepareDirectory(): void
  showPicker(multiple: boolean): void
  showGroupDraft(): void
  setFixtureTheme(theme: string): void
  showDialog(): void
}

async function main() {
  const dir = await mkdtemp(join(tmpdir(), "bot-im-dialog-"))
  let app: Awaited<ReturnType<typeof _electron.launch>> | undefined
  try {
    const result = await build({
      stdin: {
        resolveDir: resolve("."),
        loader: "tsx",
        contents: `
import {createRoot} from 'react-dom/client';
import {BotSurfaceSwitcher} from './src/renderer/src/components/task-board/BotSurfaceSwitcher';
import {useBotViewStore} from './src/renderer/src/components/bots/view-store';
useBotViewStore.setState({projectGuideSeen:true});
import {BotImChannelDialog} from './src/renderer/src/components/bots/BotImChannelDialog';
import {UserPicker} from './src/renderer/src/components/user-directory/UserPicker';
import ZhaohuGroupDialog from './src/renderer/src/components/bots/ZhaohuGroupDialog';
import {useState} from 'react';
import {BotContextBanner} from './src/renderer/src/components/bots/BotContextBanner';
import {applyThemePreference} from './src/renderer/src/lib/theme-preference';
import {BotGroupImportWorkPicker} from './src/renderer/src/components/bots/BotGroupImportWorkPicker';
window.setFixtureTheme=applyThemePreference;applyThemePreference('cmbdevclaw-white');
const state=window.fixture={connected:false,available:false,settingsOpened:0,attempts:[],selections:[],bindings:[],opened:[],historyReads:0,openedGroups:[],mainOpened:0,close:0,lost:true,targets:[],replacements:[],scope:'test-environment'};
Object.defineProperty(navigator, 'clipboard', {value:{writeText:async text=>{if(state.clipboardDenied)throw Error('denied');state.clipboard=text}}});
const api={status:async()=>({connected:state.connected,available:state.available,scope:state.scope,accountScope:state.accountScope,groupCreation:state.groupCreation,groupCreationUnavailableReason:state.reason}),replacementTargets:async(kind)=>state.targets.filter(b=>b.kind===kind),
createGroup:async input=>{
  if(!state.groupCreation)return {status:'failed', unavailableReason:state.reason??'GROUP_CREATE_NOT_NEGOTIATED'};
  state.newGroups.push(input);
  if(state.createError)throw Error(state.createError);
  if(state.pending)return {status:'pending',message:'请在已创建的群中完成接入。'};
  return {status:'connected',bindingId:'created-binding',conversationId:'created-conversation',botId:input.botId};
},
list:async(_botId,before)=>{await state.listReady;return before?{items:state.older,before:null}:{items:state.bindings,before:state.older?'earlier':null}},
create:async(botId,kind,operationId,replace,selection)=>{
  state.selections.push(selection);state.attempts.push(operationId);state.replacements.push(replace);
  if(kind==='dm' && replace===null && state.targets.some(t=>t.kind==='dm'))
    return { kind:'dm_conflict', message:'当前绑定已变化' }
  if(state.lost){state.lost=false;throw new Error('回包丢失，请重试')}
  const target=replace??(kind==='dm'?state.targets.find(t=>t.kind==='dm'):undefined);
  const b={id:'binding-'+operationId,botId,kind,label:'测试 Bot',state:'pending',version:1,conversationKey:null,createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+600000).toISOString(),instruction:'/绑定Bot abcdefghijklmnopqrstuvwx',...(target?{replacedBindingId:target.bindingId??target.id}:{})};
  state.bindings=[selection && selection.mode!=='reconnect'?{...b,contextMode:'independent',...('workIds' in selection?{copiedWorkCount:selection.workIds.length,copiedPrivateHistory:selection.mode==='copy_private_history'}:{})}:b];
  if(target)state.targets=state.targets.filter(t=>t.id!==b.replacedBindingId);
  return b
},
revoke:async()=>{state.bindings=[{...state.bindings[0],state:'revoked',version:2,instruction:undefined}];return state.bindings[0]},
history:async()=>{state.historyReads++;return {items:state.bindings[0]?.state==='active'?[{id:'reply',kind:'bot',text:'这是群内通知的回复',senderId:'Bot',state:'accepted',replyToMessageId:null,createdAt:1,workId:'work-one'}]:[],before:null}}};
const bot={id:'bot',version:3,threadId:'native-original',name:'小 R',color:'#168e87',archived:false,threadContext:{revision:1,threadId:'native-original'}};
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
};
const root=createRoot(document.getElementById('root'));
window.showDetails=()=>root.render(<BotContextBanner bot={bot} client={client}/>);
window.showShared=()=>{bot.threadContext={...bot.threadContext,mode:'reuse_bot_thread',groupLabel:'支付研发群',connected:true};window.showDetails()};
window.showSurface=(surface)=>root.render(<BotSurfaceSwitcher key={surface} surface={surface} preference="bots"
  onToggleClosedColumns={()=>{}} onSelectSurface={()=>{}} onChangePreference={()=>{}}
  im={{getNotificationSettings:async()=>({attention:"group",featureProgress:{group:true,dm:true},featureReply:{group:false,dm:false}})}}/>);
window.showDialog=()=>root.render(<BotImChannelDialog client={client} bot={bot} onOpenSettings={()=>state.settingsOpened++} onClose={()=>state.close++} onOpenWork={id=>state.opened.push(id)} onOpenMain={()=>state.mainOpened++} onOpenConversation={async id=>{if(state.openGroupError)throw Error(state.openGroupError);state.openedGroups.push(id)}}/>);
window.showDedicated=()=>root.render(<BotImChannelDialog key="dedicated" bot={bot}
  client={{...client,im:{...api,
    conversationBinding:async()=>({id:"group-wire",version:3,state:"active",kind:"group"}),
    movePersonal:async(...args)=>{state.moved=args},
    setPublicationMode:async()=>{}
  }}}
  group={{id:"dedicated",botId:"bot",bindingId:"group-wire",bindingVersion:3,state:"active",connected:true,
    threadId:"group-thread",title:"支付协作群"+"名称很长".repeat(8),contextMode:"independent",publicationMode:"sync_conversation"}}
  onClose={()=>state.close++} onOpenWork={()=>{}}/>)
window.showProjectDialog=()=>root.render(<BotImChannelDialog key="project" client={client} bot={bot}
  spaceProject={{projectId:'alpha',spaceId:'space',projectName:'支付项目',initialKind:'group',onBound:()=>state.bound++}}
  onClose={()=>state.close++} onOpenWork={()=>{}}/>);
window.showProjectDm=()=>root.render(<BotImChannelDialog key="project-dm" bot={bot}
  client={{...client,projectConfig:{setSpaceImDmSync:async(...args)=>{state.dmSwitch=args}}}}
  spaceProject={{projectId:'alpha',spaceId:'space',projectName:'支付项目',initialKind:'dm',onBound:()=>state.bound++}}
  onClose={()=>state.close++} onOpenWork={()=>{}}/>);
window.showAfterSplit=()=>{bot.threadContext={threadId:bot.threadId,revision:2,privateHistoryAfter:15};state.recentIds=[];window.showDialog()};
window.showOlderDesktop=()=>{delete client.works.recentForGroupImport;bot.threadContext={threadId:bot.threadId,revision:3};window.showDialog()};
window.showLargeSelection=()=>root.render(<BotGroupImportWorkPicker works={client.works} bot={bot}
  selected={choices.filter(w=>w.id.startsWith('choice-')).map(w=>w.id)} onSelect={()=>{}} includePrivateWorkspace={false} legacyTaskRetry={false} noRecentRuns={false}/>);
function Picker({multiple}) {
  const candidates = Array.from({length: 41}, (_,i) => ({openId:'p'+i,name:'候选成员'+i,role:i===40?'方案评审':'开发'}))
  const [value, setValue] = useState([candidates[0]])
  return <UserPicker multiple={multiple} value={value} onChange={setValue} candidates={candidates}
    max={3} excludeOpenIds={['p1']} />
}
window.showPicker = multiple => root.render(<Picker key={String(multiple)} multiple={multiple}/>);
window.showGroupDraft = () => {
  Object.assign(state, {connected:false,available:false,scope:'offline',accountScope:'account-a',newGroups:[]})
  const options = {groupName:'业务群',candidates:[{openId:'preset',name:'预选成员',selected:true}]}
  root.render(<ZhaohuGroupDialog client={{...client,snapshot:async()=>({bots:[bot]})}}
    request={{id:'request',options,finish:()=>state.close++}} onOpen={()=>{}} />)
}
window.prepareDirectory = () => {
  const w = window
  Object.assign(w.fixture, { connected: false, available: false, pending: false, queries: [] })
  const user = (openId: string, userName: string, employeeId: string, org: string) =>
    ({ openId, userName, employeeId, pathName: "协作中心/" + org, orgName: org })
  w.api = { userDirectory: { search: async (key: string) => {
    w.fixture.queries.push(key)
    if (key === "慢查询") await new Promise(resolve => { w.fixture.finishDirectory = resolve })
    if (key === "故障" && !w.fixture.retried) {
      w.fixture.retried = true
      throw new Error("通讯录查询超时，请重试。")
    }
    if (key === "旧版") throw new Error("当前网关未提供通讯录，可先建群，再到招乎邀请成员。")
    const users = key === "陈晓" ? [
      user("a", "陈晓", "81000002", "产品体验组"), user("b", "陈晓", "81000003", "数据分析组"),
      { ...user("me", "本人", "81000005", "产品体验组"), isSelf: true },
      { ...user("robot", "机器人", "81000006", "产品体验组"), isRobot: true }
    ] : key === "慢查询" ? [user("late", "迟到的成员", "1", "研发组")]
      : key === "测试" ? [user("long", "测试".repeat(42), "81000004", "超长部门".repeat(40))]
      : [user("c", "林夏", "81000001", "应用研发组")]
    return { users, scope: "im-" + "a".repeat(64), hasMore: key === "测试" }
  }}}
}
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
    const bindingResult = async (update: Record<string, unknown>, heading: string) => {
      await page.evaluate(update => {
        const f = (window as any).fixture
        const previous = f.bindings[0]
        f.bindings = [{ ...previous, version: previous.version + 1, ...update }]
      }, update)
      await page.getByRole("dialog", { name: heading, exact: true }).waitFor()
    }
    await page.getByText("尚未连接招乎", { exact: true }).waitFor()
    assert(await page.getByRole("button", { name: "复制接入指令" }).isDisabled())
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
    assert(await page.getByRole("button", { name: "复制接入指令" }).isDisabled())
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
    const newGroup = page.getByRole("radio", { name: "创建新群", exact: true })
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
    assert(await newGroup.isEnabled(), "the new group option stays visible even on older gateways")
    await newGroup.check()
    const draftName = page.getByPlaceholder("输入群聊名称")
    await draftName.fill("保留的群名")
    await page.getByRole("button", { name: "预览和编辑" }).click()
    const draftGreeting = page.getByRole("textbox", { name: "群开场白", exact: true })
    await draftGreeting.fill("保留开场白")
    const submitDraft = page.getByRole("button", { name: "创建并接入", exact: true })
    await submitDraft.click()
    await page.getByRole("alert").filter({ hasText: "当前连接未提供建群能力" }).waitFor()
    assert.equal(await draftName.inputValue(), "保留的群名")
    assert.equal(await draftGreeting.inputValue(), "保留开场白")
    await page.evaluate(() => { (window as CreationWindow).fixture.reason = "GROUP_CREATOR_IDENTITY_MISMATCH" })
    await page.getByRole("button", { name: "刷新", exact: true }).click()
    await page.getByText(/当前连接未提供建群能力/).waitFor({state:"hidden"})
    await submitDraft.click()
    await page.getByRole("alert").filter({hasText:"招乎账号不一致"}).waitFor()
    assert.equal(await draftName.inputValue(), "保留的群名")
    await page.getByRole("radio", {name:"接入已有群", exact:true}).check()
    assert.equal(await page.getByRole("alert").count(), 0)
    assert(await copyGroup.isEnabled())
    await page.evaluate(() => { delete (window as CreationWindow).fixture.reason })
    const current = page.getByRole("radio", { name: "将群接到当前 Bot 对话", exact: true })
    await current.check()
    assert(await page.getByRole("button", { name: "确认并复制接入指令" }).isEnabled())
    assert.equal(await page.getByText("接入成功后，原招乎私聊连接会解除。").count(), 0)
    assert(await page.getByText(/在 App 或招乎私聊交办新任务时，Bot 默认把结果和交付文件发到群里/).isVisible())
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
    // The button returns to its copy icon while the receipt retains the result.
    const copiedNotice = page.getByRole("status").filter({ hasText: /^已复制$/ })
    await page.getByRole("button", { name: "复制绑定指令", exact: true }).waitFor()
    assert(await copiedNotice.isVisible())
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
    await bindingResult({ state: "active", conversationKey: "group", peerLabel: "工作组", copiedWorkspaceFileCount: 2 }, "群聊已接入")
    assert.equal(await copiedNotice.count(), 0)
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
    const archive = page.locator("summary").filter({ hasText: "历史接入记录" })
    const activeBindings = page.getByRole("region", { name: "当前接入" })
    const pendingBindings = page.getByRole("region", { name: "待绑定指令" })
    await archive.waitFor()
    assert.equal(await activeBindings.getByRole("button").count(), 0)
    assert.equal(await page.getByText("已撤销", { exact: true }).isVisible(), false)
    await archive.press("Enter")
    await page.getByText("已撤销", { exact: true }).waitFor()
    assert.equal(await page.getByRole("button", { name: "解除本群接入", exact: true }).count(), 0)
    await archive.click()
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
    await page.getByText("已接入 App 主对话。", { exact: true }).waitFor()
    if (process.env.BOT_TEST_APP_OUT)
      await page.screenshot({
        path: join(process.env.BOT_TEST_APP_OUT, "artifacts/bot-personal-im-dialog.png"),
        fullPage: true
      })
    const closedBeforeMain = await page.evaluate(() => (window as any).fixture.close)
    await page.getByRole("button", { name: "打开主对话", exact: true }).click()
    assert.equal(await page.evaluate(() => (window as any).fixture.mainOpened), 1)
    assert.equal(await page.evaluate(() => (window as any).fixture.close), closedBeforeMain + 1)
    // Release the fixture's active personal route before switching to a different Bot.
    await page.getByRole("button", { name: "撤销", exact: true }).click()
    await page.getByText("已接入 App 主对话，私聊回复会同步到招乎。", { exact: true }).waitFor({ state: "hidden" })
    // Both channels freeze the displayed replacement for the original operation.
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
      f.clipboard = ""
    })
    await directChat.check()
    const switchDm = page.getByRole("region", { name: "切换招乎私聊" })
    const confirmSwitch = switchDm.getByRole("button", { name: "确认切换并复制指令", exact: true })
    await confirmSwitch.waitFor()
    await switchDm.getByText("原服务 Bot", { exact: true }).waitFor()
    await switchDm.getByText("小 R", { exact: true }).waitFor()
    await switchDm.getByText(/新指令生成后，原私聊绑定会立即解除/).waitFor()
    await switchDm.getByText(/原绑定也不会自动恢复/).waitFor()
    assert.equal(await page.getByRole("button", { name: "复制接入指令", exact: true }).count(), 0)
    assert.equal(await page.getByRole("combobox", { name: "换绑目标" }).count(), 0)
    await page.getByRole("heading", { name: "目标 Bot 的接入 0" }).waitFor()
    await screenshot("bot-im-replace-dm.png", '[role="dialog"]')
    await page.setViewportSize({width: 380, height: 630})
    await page.evaluate(() => (window as CreationWindow).setFixtureTheme("codex-dark"))
    assert(await switchDm.evaluate(el => el.scrollWidth <= el.clientWidth))
    await screenshot("bot-im-replace-dm-narrow.png", '[role="dialog"]')
    await page.evaluate(() => (window as CreationWindow).setFixtureTheme("cmbdevclaw-white"))
    await page.setViewportSize({width:1100,height:950})
    const beforeCancel = await page.evaluate(() => (window as CreationWindow).fixture.attempts.length)
    await switchDm.getByRole("button", {name:"取消"}).click()
    assert.equal(await page.evaluate(() => (window as CreationWindow).fixture.attempts.length), beforeCancel)
    assert.equal(await page.evaluate(() => (window as CreationWindow).fixture.clipboard), "")
    await page.evaluate(() => (window as any).showDetails())
    await switchDm.waitFor({ state: "detached" })
    await page.evaluate(() => (window as any).showDialog())
    await confirmSwitch.click()
    await page.getByRole("alert").getByText("回包丢失，请重试").waitFor()
    await switchDm.getByText(/上次切换结果未确认/).waitFor()
    assert.equal(await page.evaluate(() => (window as CreationWindow).fixture.clipboard), "")
    await page.getByRole("button", { name: "重试复制接入指令", exact: true }).click()
    const dmReceipt = page.getByRole("dialog", { name: "在招乎私聊发送接入指令", exact: true })
    await dmReceipt.waitFor()
    assert.equal(await page.evaluate(() => (window as CreationWindow).fixture.clipboard), "/绑定Bot abcdefghijklmnopqrstuvwx")
    assert.equal(await dmReceipt.getByText("群内 Bot").count(), 0)
    assert.equal(await dmReceipt.getByRole("button", { name: "打开主对话" }).count(), 0)
    const copyAgain = dmReceipt.getByRole("button", { name: "复制绑定指令", exact: true })
    await copyAgain.waitFor()
    assert(await copiedNotice.isVisible())
    assert(await dmReceipt.getByText("发送后将自动更新绑定状态").isVisible())
    await screenshot("bot-im-dm-pending.png", '[role="dialog"]')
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
    const expectedDm = { botId: "old-bot", bindingId: "previous-dm", version: 1 }
    assert.deepEqual(await page.evaluate(() => (window as CreationWindow).fixture.replacements.slice(-2)), [
      expectedDm,
      expectedDm
    ])
    const beforeDmOpen = await page.evaluate(() => {
      const f = (window as CreationWindow).fixture
      return { openedGroups: f.openedGroups.length, mainOpened: f.mainOpened, close: f.close }
    })
    await bindingResult({ state: "active", conversationKey: "dm" }, "私聊已接入")
    assert.equal(await copiedNotice.count(), 0)
    assert.equal(await page.locator(".bot-im-connect-code").count(), 0)
    assert.equal(await openGroup.count(), 0)
    await screenshot("bot-im-dm-active.png", '[role="dialog"]')
    await page.getByRole("button", { name: "打开主对话", exact: true }).click()
    assert.deepEqual(await page.evaluate(() => {
      const f = (window as CreationWindow).fixture
      return { openedGroups: f.openedGroups.length, mainOpened: f.mainOpened, close: f.close }
    }), { ...beforeDmOpen, mainOpened: beforeDmOpen.mainOpened + 1, close: beforeDmOpen.close + 1 })
    await page.getByRole("button", { name: "返回接入设置" }).click()
    assert(await directChat.isChecked())
    await page.getByText("本人私聊已接入当前 Bot 主对话。", { exact: true }).waitFor()
    assert.equal(await page.getByRole("group", { name: "哪些内容同步到本人私聊？" }).count(), 0)
    assert(await page.getByText(/私聊接收 Bot 回复、任务进展和交付文件/).isVisible())
    await screenshot("bot-dm-sync.png", '[role="dialog"]')
    assert.equal(await copyGroup.count(), 0)
    assert.equal(await page.getByRole("button", { name: "换绑并复制指令", exact: true }).count(), 0)
    // Explicit revocation restores the normal entry. Re-entering settings alone never revokes.
    await page.getByRole("button", { name: "撤销", exact: true }).first().click()
    await copyGroup.waitFor()

    // A clipboard failure must not create a second pending binding.
    await page.evaluate(() => { (window as CreationWindow).fixture.clipboardDenied = true })
    await page.getByRole("button", { name: "复制接入指令", exact: true }).click()
    await dmReceipt.getByText("未能复制，请选中上方指令手动复制。").waitFor()
    assert.equal(await copiedNotice.count(), 0)
    assert.equal(await page.evaluate(() => (window as CreationWindow).fixture.replacements.at(-1)), null)
    const countAfterDm = await page.evaluate(() => (window as CreationWindow).fixture.attempts.length)
    await page.evaluate(() => { (window as CreationWindow).fixture.clipboardDenied = false })
    await dmReceipt.getByRole("button", { name: "复制绑定指令", exact: true }).click()
    await dmReceipt.getByRole("button", { name: "已复制", exact: true }).waitFor()
    assert(await copiedNotice.isVisible())
    await page.evaluate(() => { (window as CreationWindow).fixture.clipboardDenied = true })
    await dmReceipt.getByRole("button", { name: /^(复制绑定指令|已复制)$/ }).click()
    await dmReceipt.getByText("未能复制，请选中上方指令手动复制。").waitFor()
    assert.equal(await copiedNotice.count(), 0)
    await page.evaluate(() => { (window as CreationWindow).fixture.clipboardDenied = false })
    assert.equal(await page.evaluate(() => (window as CreationWindow).fixture.attempts.length), countAfterDm)
    await bindingResult({ state: "revoked", conversationKey: "dm" }, "私聊接入已撤销")
    assert.equal(await page.getByRole("button", { name: "打开主对话" }).count(), 0)
    await page.getByRole("button", { name: "返回接入设置" }).click()
    console.log("PASS: DM auto-copy, stable retry, manual copy recovery, active/revoked confirmation and main chat navigation")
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
    assert.deepEqual(await page.evaluate(() => (window as CreationWindow).fixture.replacements.at(-1)), {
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
    await page.getByRole("button", { name: "刷新", exact: true }).waitFor()
    assert.equal(await page.locator(".bot-im-connect-bindings").count(), 0)
    assert.equal(await page.getByRole("button", { name: "换绑并复制指令", exact: true }).count(), 0)
    await page.getByRole("button", { name: "复制接入指令", exact: true }).click()
    assert.equal(await page.evaluate(() => (window as CreationWindow).fixture.replacements.at(-1)), undefined)
    await page.getByText("/绑定Bot abcdefghijklmnopqrstuvwx", { exact: true }).waitFor()
    await page.getByRole("button", { name: "返回接入设置" }).click()
    assert(await blank.isChecked())
    await pendingBindings.getByText("等待绑定", { exact: true }).waitFor()
    assert.equal(await activeBindings.getByRole("button").count(), 0)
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
    await bindingResult({ state: "expired" }, "接入指令已过期")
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
    await bindingResult({ state: "active", peerLabel: "产品协作群", copiedPrivateHistory: undefined }, "群聊已接入")
    await page.getByText("私聊记录、1 项任务", { exact: true }).waitFor()
    await page.setViewportSize({ width: 1100, height: 950 })
    await page.evaluate(() => (window as any).setFixtureTheme("cmbdevclaw-white"))
    await screenshot("bot-im-receipt-active.png", '[role="dialog"]')
    await page.evaluate(() => (window as any).setFixtureTheme("codex-dark"))
    await page.setViewportSize({ width: 320, height: 480 })
    const longGroup = "研发协作群" + "ReleaseEngineering".repeat(6)
    await bindingResult({ peerLabel: longGroup }, "群聊已接入")
    await page.getByText(longGroup, { exact: true }).waitFor()
    for (const selector of ['[role="dialog"]', ".bot-im-receipt-body", ".bot-im-receipt-summary dd"]) {
      assert(await page.locator(selector).evaluateAll(nodes => nodes.every(el => el.scrollWidth <= el.clientWidth)))
    }
    await screenshot("bot-im-receipt-compact-dark.png", '[role="dialog"]')
    await page.setViewportSize({ width: 1100, height: 950 })
    await page.evaluate(() => (window as any).setFixtureTheme("cmbdevclaw-white"))
    await bindingResult({ localError: "任务文件复制失败。", peerLabel: "产品协作群" }, "群聊接入未完成")
    await page.getByRole("alert").getByText(/任务文件复制失败/).waitFor()
    assert.equal(await openGroup.count(), 0)
    assert.equal(await page.getByText("已带入", { exact: true }).count(), 0)
    await screenshot("bot-im-receipt-error.png", '[role="dialog"]')
    await page.getByRole("button", { name: "返回接入设置" }).click()
    await page.getByRole("region", { name: "需要处理" }).getByText("接入未完成", { exact: true }).waitFor()
    assert.equal(await activeBindings.getByText("产品协作群", { exact: true }).count(), 0)
    await directChat.check()
    await page.evaluate(() => {
      const f = (window as any).fixture
      localStorage.setItem(`bot-im-create:local:${f.scope}:bot:group`, JSON.stringify({
        operationId: "retry-previous-version", selection: { mode: "independent" }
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
      mode: "independent"
    })
    await bindingResult({ state: "revoked" }, "群聊接入已撤销")
    assert.equal(await page.locator(".bot-im-connect-code").count(), 0)
    assert.equal(await openGroup.count(), 0)
    await page.evaluate(()=>(window as any).showShared())
    await page.getByText("主对话与「支付研发群」共享",{exact:true}).waitFor()
    assert.equal(await page.getByRole("button", { name: "关联项目", exact: true }).count(), 0)
    await screenshot("bot-context-sharing-active.png", ".bot-context-banner")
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
    await page.getByRole("dialog").waitFor({state:"hidden"})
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
    await page.getByRole("dialog").waitFor({state:"hidden"})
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
    await page.evaluate(() => {
      const f = (window as CreationWindow).fixture
      Object.assign(f, { groupCreation: true, newGroups: [], scope: "create-test", bindings: [], targets: [] })
      ;(window as CreationWindow).showDialog()
    })
    await page.getByText("招乎服务已连接", { exact: true }).waitFor()
    assert(await directChat.isChecked())
    assert.equal(await newGroup.count(), 0)
    await groupChat.check()
    const existing = page.getByRole("radio", { name: "接入已有群", exact: true })
    assert(await existing.isChecked())
    await current.check()
    await newGroup.check()
    assert(await current.isChecked())
    assert.equal(await page.getByRole("dialog").count(), 1)
    assert.equal(await page.getByRole("button", { name: /复制接入指令/ }).count(), 0)
    const name = page.getByPlaceholder("输入群聊名称")
    assert.equal(await name.inputValue(), "小 R协作群")
    const createGroup = page.getByRole("button", { name: "创建并接入" })
    await name.fill("  ")
    assert(await createGroup.isDisabled())
    await name.fill("客户反馈回访")
    const editOpening = page.getByRole("button", { name: "预览和编辑" })
    await editOpening.click()
    const opening = page.getByRole("textbox", { name: "群开场白", exact: true })
    assert.match(await opening.inputValue(), /客户反馈回访/)
    await opening.fill("")
    assert(await createGroup.isDisabled())
    await opening.fill("大家好，今天讨论客户反馈。")
    await existing.check()
    assert(await current.isChecked())
    assert.equal(await name.count(), 0)
    await newGroup.check()
    assert.equal(await name.inputValue(), "客户反馈回访")
    await editOpening.click()
    assert.equal(await opening.inputValue(), "大家好，今天讨论客户反馈。")
    await blank.check()
    await createGroup.click()
    await page.getByText("群聊已创建，Bot 已接入", { exact: true }).waitFor()
    const sent = await page.evaluate(() => (window as CreationWindow).fixture.newGroups)
    assert.equal(sent.length, 1)
    assert.ok(sent[0].operationId)
    assert.deepEqual(sent[0], {
      botId: "bot", expectedScope: "create-test", groupName: "客户反馈回访", members: [],
      selection: { mode: "independent" }, openingMessage: "大家好，今天讨论客户反馈。",
      operationId: sent[0].operationId
    })
    await page.getByRole("button", { name: "打开群聊", exact: true }).click()
    assert.equal(await page.evaluate(() => (window as CreationWindow).fixture.openedGroups.at(-1)), "created-binding")
    await page.getByRole("button", { name: "返回接入设置" }).click()
    assert(await existing.isChecked())
    await newGroup.check()
    await page.getByRole("checkbox", { name: "发送群开场白" }).uncheck()
    await name.fill("未确认的群")
    await page.evaluate(() => { (window as CreationWindow).fixture.createError = "建群请求超时" })
    await createGroup.click()
    await page.getByText("未能完成建群", { exact: true }).waitFor()
    assert.equal(await page.evaluate(() => "openingMessage" in (window as CreationWindow).fixture.newGroups.at(-1)!), false)
    await page.getByRole("button", { name: "返回修改" }).click()
    assert(await newGroup.isChecked())
    assert.equal(await name.inputValue(), "未确认的群")
    assert.equal(await page.evaluate(() => (window as CreationWindow).fixture.newGroups.length), 2)
    await page.evaluate(() => { (window as CreationWindow).fixture.scope = "another-account" })
    await page.getByRole("button", { name: "刷新", exact: true }).click()
    await copyGroup.waitFor()
    assert(await existing.isChecked())
    await newGroup.check()
    assert.equal(await name.inputValue(), "小 R协作群")
    assert(await page.getByRole("checkbox", { name: "发送群开场白" }).isChecked())
    await page.evaluate(() => {
      const f = (window as CreationWindow).fixture
      delete f.createError
      f.pending = true
    })
    await current.check()
    await createGroup.click()
    await page.getByText("群聊已创建，Bot 待接入", { exact: true }).waitFor()
    assert.equal(await createGroup.count(), 0)
    assert.equal(await page.getByRole("button", { name: "打开群聊" }).count(), 0)
    await page.getByRole("button", { name: "返回接入设置" }).click()
    assert(await existing.isChecked())
    assert(await blank.isChecked())
    console.log("PASS: create in the group tab, shared context, retained drafts, optional opening, receipt navigation and no automatic retry")
    console.log("PASS: task search, stale response, cross-page selection, missing work removal and 96 selected tasks in three pages")
    console.log("PASS: group receipts from pending to active, expiry, revocation or local import error; group navigation, lazy delivery log, compact and dark layout")
    console.log("PASS: opt-in defaults, one advanced control, lazy reads, history-only and workspace-only choices, delayed defaults cannot overwrite manual edits, legacy sharing and empty recent list")
    console.log("PASS: binding never reads or edits projects, new group carries only conversation mode, legacy retry preserved, one-time private chat copy, optional scoped tasks, separate project editor")
    // The independent directory must stay usable before a WebSocket is available.
    await page.evaluate(() => {
      const w = window as CreationWindow
      w.prepareDirectory()
      Object.assign(w.fixture, { accountScope: "account-a", scope: "no-socket" })
    })
    await page.getByRole("button", { name: "刷新", exact: true }).click()
    await page.getByText("尚未连接招乎", { exact: true }).waitFor()
    await newGroup.check()
    const people = page.getByRole("combobox", { name: "搜索群成员" })
    const options = page.getByRole("option")
    await people.fill("陈")
    await page.waitForTimeout(360)
    assert.equal(await page.evaluate(() => (window as CreationWindow).fixture.queries.length), 0)
    await people.fill("慢查询")
    await page.waitForFunction(() => !!(window as CreationWindow).fixture.finishDirectory)
    await people.fill("8100")
    await page.waitForTimeout(400)
    await people.fill("陈晓")
    await page.waitForTimeout(400)
    assert.deepEqual(await page.evaluate(() => (window as CreationWindow).fixture.queries), ["慢查询"])
    await page.evaluate(() => (window as CreationWindow).fixture.finishDirectory())
    await options.filter({hasText:"数据分析组"}).waitFor()
    assert.deepEqual(await page.evaluate(() => (window as CreationWindow).fixture.queries), ["慢查询", "陈晓"])
    assert.equal(await options.count(), 2)
    await people.press("ArrowDown")
    await people.press("Enter")
    await page.getByRole("button", {name:"移除 陈晓 81000002"}).waitFor()
    assert.equal(await people.inputValue(), "")
    assert(await people.evaluate(el => el === document.activeElement))
    assert.equal(await options.count(), 0)
    await page.getByRole("button", { name: "设置 陈晓 81000002 的角色" }).click()
    const rolePicker = page.getByRole("dialog", { name: "陈晓的业务角色" })
    await rolePicker.getByRole("button", { name: "产品", exact: true }).click()
    await rolePicker.getByRole("textbox", { name: "自定义角色" }).fill("需求评审")
    if (process.env.BOT_TEST_APP_OUT) {
      assert.notEqual(await rolePicker.evaluate(el => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)")
      await screenshot("directory-set-roles.png", '[role="dialog"][data-bot-settings]:visible >> nth=0')
    }
    await rolePicker.getByRole("button", { name: "保存" }).click()
    await page.getByText("产品、需求评审", {exact:true}).waitFor()
    assert(await createGroup.isDisabled())
    await people.fill("未完成搜索")
    const beforeEscape = await page.evaluate(() => (window as CreationWindow).fixture.close)
    await people.press("Escape")
    assert.equal(await people.inputValue(), "")
    assert.equal(await page.evaluate(() => (window as CreationWindow).fixture.close), beforeEscape)
    await people.fill("陈晓")
    await options.nth(1).waitFor()
    await current.check()
    await page.evaluate(() => Object.assign((window as CreationWindow).fixture, { connected: true, available: true, scope: "another-account" }))
    await page.getByRole("button", { name: "刷新", exact: true }).click()
    await page.getByText("招乎服务已连接", { exact: true }).waitFor()
    await name.fill("客户经营分析报表优化")
    assert(await current.isChecked())
    await page.evaluate(() => Object.assign((window as CreationWindow).fixture, { connected: false, available: false, scope: "no-socket" }))
    await page.getByRole("button", { name: "刷新", exact: true }).click()
    await page.getByText("尚未连接招乎", { exact: true }).waitFor()
    assert(await current.isChecked())
    await page.evaluate(() => Object.assign((window as CreationWindow).fixture, { connected: true, available: true, scope: "another-account" }))
    await page.getByRole("button", { name: "刷新", exact: true }).click()
    await page.getByText("招乎服务已连接", { exact: true }).waitFor()
    assert(await current.isChecked())
    assert.equal(await name.inputValue(), "客户经营分析报表优化")
    await screenshot("directory-search.png", '[role="dialog"]')
    await people.fill("81000001")
    await options.filter({hasText:"林夏"}).click()
    assert.equal(await people.inputValue(), "")
    assert(await people.evaluate(el => el === document.activeElement))
    await page.getByRole("button", {name:"只看已选 · 2"}).click()
    assert.equal(await options.count(), 2)
    await page.getByRole("button", { name: "设置 林夏 81000001 的角色" }).click()
    const secondRolePicker = page.getByRole("dialog", { name: "林夏的业务角色" })
    await secondRolePicker.getByRole("button", { name: "需求评审", exact: true }).click()
    await secondRolePicker.getByRole("button", { name: "取消" }).click()
    await secondRolePicker.waitFor({ state: "hidden" })
    await page.getByRole("button", {name:"查看全部 · 2"}).click()
    await people.fill("测试")
    await page.getByText(/通讯录仅显示前/).waitFor()
    await page.setViewportSize({width:360,height:660})
    await page.evaluate(() => (window as CreationWindow).setFixtureTheme("codex-dark"))
    await options.first().scrollIntoViewIfNeeded()
    assert(await page.locator(".directory-picker").evaluate(el => el.scrollWidth <= el.clientWidth))
    assert(await createGroup.isVisible())
    await screenshot("directory-narrow.png", '[role="dialog"]')
    await people.fill("")
    await page.getByRole("button", { name: "设置 林夏 81000001 的角色" }).click()
    assert.equal(await secondRolePicker.getByRole("button", { name: "需求评审" }).getAttribute("aria-pressed"), "false")
    await secondRolePicker.getByRole("button", { name: "开发", exact: true }).click()
    await screenshot("directory-roles-dark.png")
    await secondRolePicker.getByRole("button", { name: "保存" }).click()
    await secondRolePicker.waitFor({ state: "hidden" })
    await page.evaluate(() => (window as CreationWindow).setFixtureTheme("cmbdevclaw-white"))
    await page.setViewportSize({width:1100,height:950})
    await people.fill("故障")
    await page.getByText(/通讯录查询超时/).waitFor()
    await page.locator(".directory-picker").getByRole("button", { name: "重试" }).click()
    await options.filter({hasText:"林夏"}).waitFor()
    await people.fill("旧版")
    await page.getByText(/当前网关未提供通讯录/).waitFor()
    assert(await createGroup.isEnabled())
    await people.fill("")
    await existing.check()
    await newGroup.check()
    await page.getByRole("button", {name:"只看已选 · 2"}).waitFor()
    await screenshot("directory-confirm.png", '[role="dialog"]')
    await createGroup.click()
    await page.getByText("群聊已创建，Bot 已接入", {exact:true}).waitFor()
    const createdWithUsers = await page.evaluate(() => (window as CreationWindow).fixture.newGroups.at(-1)!)
    assert.deepEqual(createdWithUsers.members, [{openId:"a",name:"陈晓",businessRoles:["产品","需求评审"]},{openId:"c",name:"林夏",businessRoles:["开发"]}])
    assert.equal(createdWithUsers.directoryScope, "im-" + "a".repeat(64))
    assert.equal(createdWithUsers.selection.mode, "connect_current")
    await page.getByRole("button", { name: "返回接入设置" }).click()
    await newGroup.check()
    await name.fill("原账号的群聊")
    await current.check()
    await people.fill("陈晓")
    await options.first().click()
    await page.evaluate(() => Object.assign((window as CreationWindow).fixture,
      { connected: false, available: false, scope: "no-socket", accountScope: "account-b" }))
    await page.getByRole("button", { name: "刷新", exact: true }).click()
    await page.getByText("尚未连接招乎", { exact: true }).waitFor()
    assert(await existing.isChecked())
    await newGroup.check()
    assert(await blank.isChecked())
    assert.equal(await people.inputValue(), "")
    assert.equal(await name.inputValue(), "小 R协作群")
    assert.equal(await page.getByRole("button", {name:/移除 陈晓/}).count(), 0)

    await page.evaluate(() => (window as CreationWindow).showPicker(true))
    const generic = page.getByRole("combobox", {name:"搜索成员"})
    await generic.waitFor()
    assert.equal(await options.count(), 20)
    assert.equal(await options.filter({hasText:/候选成员1开发/}).count(), 0)
    await page.getByRole("button", { name:"下一页成员" }).click()
    await options.last().click()
    await generic.fill("陈晓")
    await options.first().click()
    assert(await options.last().isDisabled())
    await page.getByRole("button", { name:"只看已选 · 3" }).click()
    assert.equal(await options.count(), 3)
    await page.evaluate(() => (window as CreationWindow).showPicker(false))
    await options.nth(2).click()
    assert.equal(await page.getByRole("option", { selected:true }).count(), 1)
    assert(await options.nth(2).getAttribute("aria-selected") === "true")
    console.log("PASS: offline directory, same-name users, identity exclusion, retry, stale results, selected members, single and multiple choice")
    // Caller-provided people have no directoryScope. Offline drafts still belong
    // to the account that opened the shared group dialog.
    const beforeDraft = await page.evaluate(() => {
      const win = window as CreationWindow
      win.showGroupDraft()
      return win.fixture.close
    })
    await people.fill("陈晓")
    await people.press("Escape")
    assert.equal(await people.inputValue(), "")
    assert.equal(await page.evaluate(() => (window as CreationWindow).fixture.close), beforeDraft)
    await page.evaluate(() => Object.assign((window as CreationWindow).fixture,
      {connected:true, available:true, scope:"online", accountScope:"account-b"}))
    await createGroup.click()
    await page.getByText("招乎账号或环境已变化，请重新打开建群窗口。").waitFor()
    assert.equal(await page.evaluate(() => (window as CreationWindow).fixture.newGroups.length), 0)
    await page.evaluate(() => { (window as CreationWindow).fixture.accountScope = "account-a" })
    await createGroup.click()
    await page.getByText("群聊已创建，Bot 已接入", {exact:true}).waitFor()
    const draft = await page.evaluate(() => (window as CreationWindow).fixture.newGroups.at(-1)!)
    assert.deepEqual(draft.members, [{openId:"preset",name:"预选成员"}])
    assert.equal(draft.expectedScope, "online")
    console.log("PASS: offline group draft preserves candidates and blocks another account")
    await page.evaluate(() => {
      const w = window as any, f = w.fixture
      const group = {
        botId: "bot", kind: "group", version: 1, createdAt: new Date().toISOString(),
        spaceProjectId: "alpha", conversationKey: "group", state: "active"
      }
      f.bound = 0
      f.bindings = [
        { ...group, id: "old", state: "revoked", peerLabel: "支付协作群 · 模拟" },
        { ...group, id: "dm", kind: "dm", peerLabel: "项目私聊" },
        { ...group, id: "other", spaceProjectId: "beta", peerLabel: "其他项目群" },
        { ...group, id: "bot-group", spaceProjectId: undefined, peerLabel: "非项目群" }
      ]
      w.showProjectDialog()
    })
    await archive.waitFor()
    await activeBindings.getByRole("heading", { name: "当前接入 0" }).waitFor()
    // Project settings use this same dialog without the Bots conversation's opt-in.
    assert.equal(await page.getByRole("radio", { name: "创建新群" }).count(), 0)
    await page.getByRole("button", { name: "复制接入指令", exact: true }).waitFor()
    assert.equal(await page.getByText(/其他项目群|项目私聊|非项目群/).count(), 0)
    assert.equal(await page.getByText("支付协作群 · 模拟").isVisible(), false)
    await screenshot("bot-im-project-archive.png", '[role="dialog"]')
    await archive.click()
    await page.getByRole("button", { name: /^支付协作群/ }).click()
    await page.getByText("已停止接收新消息，已有记录仍可查看。", { exact: true }).waitFor()
    assert.equal(await page.getByRole("button", { name: /重新接入此群|接回本群/ }).count(), 0)
    await archive.click()
    await page.evaluate(() => {
      const f = (window as any).fixture
      f.older = [{ ...f.bindings[0], id: "expired", state: "expired", conversationKey: null, peerLabel: undefined }]
      f.bindings.unshift({ ...f.bindings[0], id: "new", state: "pending", peerLabel: undefined,
        conversationKey: null, expiresAt: new Date(Date.now()+600000).toISOString(), instruction: "/绑定Bot test" })
    })
    const refresh = page.getByRole("button", { name: "刷新", exact: true })
    await refresh.click()
    await pendingBindings.getByText("等待绑定", { exact: true }).waitFor()
    await activeBindings.getByText("已加载 0", { exact: true }).waitFor()
    await page.getByRole("button", { name: "加载更多接入记录" }).click()
    await archive.getByText("2", { exact: true }).waitFor()
    await pendingBindings.getByRole("button", { name: /^招乎群/ }).click()
    await pendingBindings.getByText("/绑定Bot test", { exact: true }).waitFor()
    await screenshot("bot-im-project-pending.png", '[role="dialog"]')
    assert.equal(await page.evaluate(() => (window as any).fixture.bound), 0)
    await page.evaluate(() => {
      const f = (window as any).fixture
      Object.assign(f.bindings[0], { state: "active", version: 2, conversationKey: "new", instruction: undefined,
        peerLabel: "支付平台跨团队联合测试协作群".repeat(4) })
    })
    await refresh.click()
    await activeBindings.getByText("已绑定", { exact: true }).waitFor()
    await pendingBindings.waitFor({ state: "detached" })
    await page.waitForFunction(() => (window as any).fixture.bound === 1)
    await page.setViewportSize({ width: 390, height: 620 })
    await archive.press("Space")
    await page.getByText("指令已过期", { exact: true }).waitFor()
    assert(await page.locator(".bot-im-connect-body").evaluate(el => el.scrollWidth <= el.clientWidth))
    await screenshot("bot-im-project-active-narrow.png", '[role="dialog"]')
    console.log("PASS: scoped active, pending and archived project bindings, pagination, keyboard and activation")
    // Another Bot can take the DM between discovery and create. Do not retry
    // the unbound request or revoke the newcomer without fresh consent.
    const attemptsBefore = await page.evaluate(() => {
      const w = window as any, f = w.fixture
      Object.assign(f, { bindings: [], targets: [], older: undefined, lost: false, clipboard: "" })
      w.showProjectDm()
      return f.attempts.length
    })
    const copyDm = page.getByRole("button", { name: "复制接入指令", exact: true })
    await page.getByRole("heading", { name: /接入本人招乎私聊/ }).waitFor()
    await copyDm.waitFor()
    await page.evaluate(() => {
      const f = (window as any).fixture
      f.targets = [{id:"dm-other", botId:"another", label:"另一位助手", state:"active", kind:"dm", version:4}]
    })
    await copyDm.click()
    await confirmSwitch.waitFor()
    await switchDm.getByText("另一位助手", { exact: true }).waitFor()
    assert.equal(await page.getByRole("button", { name:"重试复制接入指令" }).count(), 0)
    assert.deepEqual(await page.evaluate(() => {
      const f = (window as any).fixture
      return [f.attempts.length, f.replacements.at(-1), f.clipboard,
        localStorage.getItem(`bot-im-create:local:${f.scope}:bot:dm:alpha:`)]
    }), [attemptsBefore + 1, null, "", null])
    await page.evaluate(() => (window as any).showProjectDialog())
    await confirmSwitch.waitFor({ state:"detached" })
    // Recover an operation saved by an earlier app version, even on reopen.
    await page.evaluate(() => {
      const w = window as any
      localStorage.setItem(`bot-im-create:local:${w.fixture.scope}:bot:dm:alpha:`,
        JSON.stringify({operationId:"stale",replace:null,selection:{mode:"space_connect",projectId:"alpha",spaceId:"space"}}))
      w.showProjectDm()
    })
    await confirmSwitch.click()
    const changed = await page.evaluate(() => {
      const f = (window as any).fixture
      return [f.attempts.slice(-2), f.replacements.at(-1), f.selections.at(-1)]
    })
    assert.notEqual(changed[0][0], changed[0][1])
    assert.notEqual(changed[0][1], "stale")
    assert.deepEqual(changed[1], { botId:"another", bindingId:"dm-other", version:4 })
    assert.deepEqual(changed[2], { mode:"space_connect", projectId:"alpha", spaceId:"space" })
    await page.evaluate(() => (window as any).showProjectDialog())
    await page.getByRole("heading", { name: /接入招乎群/ }).waitFor()
    // Moving the same Bot to a project keeps the original DM proof. No code is issued.
    const beforeProject = await page.evaluate(() => {
      const w = window as any, f = w.fixture
      f.older = undefined
      f.bindings = f.targets = [{id:"dm-main",botId:"bot",label:"小 R",state:"active",kind:"dm",version:1,
        conversationKey:"dm",createdAt:new Date().toISOString()}]
      w.showProjectDm()
      return f.attempts.length
    })
    await switchDm.getByText("项目 · 支付项目 · 小 R", { exact: true }).waitFor()
    assert.match(await switchDm.innerText(), /无需重新发送绑定指令/)
    assert.equal(await confirmSwitch.count(), 0)
    assert(await switchDm.evaluate(el => el.scrollWidth <= el.clientWidth))
    await switchDm.getByRole("button", { name: "确认切换", exact: true }).click()
    assert.deepEqual(await page.evaluate(() => (window as any).fixture.dmSwitch), ["alpha", true])
    assert.equal(await page.evaluate(() => (window as CreationWindow).fixture.attempts.length), beforeProject)
    await page.evaluate(() => (window as any).showDedicated())
    const attach = page.getByRole("button", {name:"接入招乎私聊", exact:true})
    await attach.waitFor()
    await screenshot("bot-im-group-owner.png", '[role="dialog"]')
    await attach.press("Enter")
    await switchDm.getByText(/^招乎群 · 支付协作群/).waitFor()
    await page.getByText(/App 和招乎私聊中的新消息/).waitFor()
    assert(await page.locator(".bot-im-connect-body").evaluate(el => el.scrollWidth <= el.clientWidth))
    await screenshot("bot-im-group-owner-switch.png", '[role="dialog"]')
    await switchDm.getByRole("button", {name:"取消"}).click()
    assert.equal(await page.evaluate(() => (window as any).fixture.moved), undefined)
    await attach.click()
    await switchDm.getByRole("button", { name: "确认切换", exact: true }).click()
    assert.deepEqual(await page.evaluate(() => (window as any).fixture.moved[1]), {id:"dedicated",version:3})
    assert.equal(await page.evaluate(() => (window as CreationWindow).fixture.attempts.length), beforeProject)
    for (const surface of ["board", "bots"]) {
      await page.evaluate(value => (window as any).showSurface(value), surface)
      await page.getByRole("button", { name: "设置", exact: true }).click()
      const panel = page.locator("[data-bot-popup][aria-label='设置']")
      await panel.waitFor()
      if (surface === "board") {
        await panel.getByText("项目招乎通知", { exact:true }).waitFor()
        await panel.getByText("Agent 每轮回复", { exact:true }).waitFor()
        await screenshot("bot-project-notification-settings.png", "[data-bot-popup][aria-label='设置']")
      }
      assert.doesNotMatch(await panel.innerText(), /Bot 对话|普通任务|任务进展/)
      assert.equal(await panel.getByRole("switch").count(), surface === "board" ? 5 : 0)
      await page.keyboard.press("Escape")
    }
    console.log("PASS: cancelling DM replacement issues no code, retry preserves the grant, moving within the same Bot needs no code")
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
