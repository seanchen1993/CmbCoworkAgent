/** Real new-chat components, synthetic transport/File and navigation; no app/model or user files. */
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { build } from "esbuild"
import { chromium } from "playwright"
const repo = process.cwd()
async function main() {
  const result = await build({
    stdin: {
      resolveDir: repo,
      loader: "tsx",
      contents: `
import React,{useState} from 'react';import {createRoot} from 'react-dom/client';
import {BotsWorkspace} from './src/renderer/src/components/bots/BotsWorkspace';
import {BotSurfaceSwitcher} from './src/renderer/src/components/task-board/BotSurfaceSwitcher';
import {TaskBoardSidebar} from './src/renderer/src/components/task-board/TaskBoardSidebar';
import {useBotViewStore} from './src/renderer/src/components/bots/view-store';
import {useBotGroupDrafts,sendGroupDraft} from './src/renderer/src/lib/bot-group-drafts';
import {BotDraftFileTransfer,pendingNewChatHandoff,newChatFileLabels,newChatFileText} from './src/renderer/src/lib/bot-new-chat-files';
import {loadBotConversationDraft,saveBotConversationDraft} from './src/renderer/src/lib/bot-conversation-draft';
import {botSubmissionParts,saveBotEditorLayout} from './src/renderer/src/lib/bot-editor-layout';
import {useThreadContext} from '@/lib/thread-context';
const f=window.fixture={change:null,host:null,groups:[],imports:[],sent:[],creates:[],privateSent:[],opens:[],updates:[],createCalls:0,failBotCreate:false,failQueue:false,failImport:false,failGroupSend:false,deferCreate:false,deferBotCreate:false,releaseBot:null,release:null,store:useBotViewStore,groupStore:useBotGroupDrafts};
const clientFor=hostId=>({hostId,
 create:async input=>{f.createCalls++;if(f.failBotCreate){f.failBotCreate=false;if(f.deferBotCreate){f.deferBotCreate=false;await new Promise(resolve=>f.releaseBot=resolve)}throw new Error('synthetic create failed')}const bot={...input,id:'created-'+hostId+'-'+(f.creates.length+1),hostId,threadId:'created-thread-'+(f.creates.length+1),archived:false,deleting:false,version:1,createdAt:1,updatedAt:1};f.creates.push(bot);f.snapshots[hostId]={...f.snapshots[hostId],bots:[...f.snapshots[hostId].bots,bot]};if(f.deferBotCreate){f.deferBotCreate=false;await new Promise(resolve=>f.releaseBot=resolve)}return bot},
 update:async input=>{f.updates.push(input);const bot=f.snapshots[hostId].bots.find(b=>b.id===input.id);Object.assign(bot,input,{version:bot.version+1});return bot},
 open:async botId=>{f.opens.push({hostId,botId})},
 send:async input=>{f.privateSent.push({hostId,...input});return input},
 requestReceipts:async()=>[],
 saveGroup:async input=>{const group={...input,id:'synthetic-group-'+hostId+'-'+(f.groups.length+1),hostId,version:1,createdAt:1,updatedAt:1};f.groups.push(group);f.snapshots[hostId]={...f.snapshots[hostId],groups:[...f.snapshots[hostId].groups,group]};if(f.deferCreate){f.deferCreate=false;await new Promise(resolve=>f.release=resolve)}return group},
 attachFileBytes:async(botId,files,remaining,groupId)=>{f.imports.push({hostId,botId,groupId,files:await Promise.all(files.map(async x=>({name:x.fileName,bytes:Array.from(new Uint8Array(x.bytes))})))});if(f.failImport)throw new Error('synthetic import failure');return files.map(x=>({filename:x.fileName,filePath:'synthetic/'+x.fileName,content:'synthetic bytes only',mimeType:'text/plain',size:x.bytes.byteLength,truncated:false}))},
 sendGroup:async input=>{f.sent.push({hostId,...input});if(f.failGroupSend){f.failGroupSend=false;throw new Error('synthetic group send failed')}return []}
});
const clients={synthetic:clientFor('synthetic'),other:clientFor('other'),local:clientFor('local')};f.retryGroup=id=>{const group=f.groups.find(g=>g.id===id);return sendGroupDraft(clients[group.hostId],group)};
window.api={models:{getUserInfo:async()=>null}};window.electron={onNotifyMsg:()=>()=>{}};
f.seedDestination = (target,failSave) => {
  const bot=f.snapshots.local.bots[0], group={id:"existing",hostId:"local",name:"Existing group",
    memberIds:[bot.id],version:1,createdAt:1,updatedAt:1};
  const isGroup=target==="group", groupKey=JSON.stringify(["local",group.id]);
  const key=isGroup ? groupKey : "private:"+bot.threadId;
  const recordKey=isGroup ? "cmb-bot-group-draft-v1:"+key : "cmb-bot-conversation-draft-v1:"+JSON.stringify(["local",bot.id]);
  const attachmentId=crypto.randomUUID(), botInputId="input-"+crypto.randomUUID();
  const attachments=[{attachmentId,botInputId,filename:"image.png",filePath:"synthetic/image.png",
    mimeType:"image/png",size:1,content:"",truncated:false}];
  if(isGroup){
    f.snapshots.local={...f.snapshots.local,groups:[group]};
    f.groupStore.getState().edit(key,{text:"LR",attachments});
  } else {
    // A prepared private recipient retries the draft handoff instead of creating a group.
    f.store.getState().newChatDrafts.local.privateRecipient.current=bot;
    localStorage.setItem(recordKey,JSON.stringify({version:2,text:"LR",attachments}));
  }
  const left={type:"text",text:"L"}, right={type:"text",text:"R"};
  const atom={type:"botAttachment",attrs:{attachmentId}};
  saveBotEditorLayout(key,{text:"LR",mentions:[],from:2,to:2,
    doc:{type:"doc",content:[{type:"paragraph",content:[left,atom,right]}]},
    parts:[left,{type:"attachment",attachmentId},right]});
  f.destinationParts=()=>{
    const draft=JSON.parse(localStorage.getItem(recordKey));
    return botSubmissionParts(key,draft.text,draft.attachments).map(part=>part.text??part.attachmentId);
  };
  if(!failSave)return botInputId;
  const save=Storage.prototype.setItem;
  Storage.prototype.setItem=function(k,v){
    if(k===recordKey){Storage.prototype.setItem=save;throw Error("synthetic destination failure")}
    save.call(this,k,v);
  };
  return botInputId;
};
f.rejectFileHandoff=(concurrentEdit)=>{
  f.cancelled=[];f.accepted=[];
  window.api.file={
    reserveJobs:async (_scope,items)=>items.map(item=>({attachmentId:item.attachmentId,attempt:item.attempt,token:item.source.filename})),
    activateJob:async()=>{},
    runJob:async(ticket,bytes)=>({filename:ticket.token,filePath:'synthetic/'+ticket.token,content:'text',mimeType:'text/plain',size:bytes.byteLength,truncated:false}),
    cancelJob:async ticket=>{f.cancelled.push(ticket.token)},
    acceptJobs:async tickets=>{
      if(concurrentEdit==='group'){
        const store=f.groupStore.getState(),key=JSON.stringify(['local',f.groups[0].id]),draft=store.drafts[key];
        store.edit(key,{text:draft.text+'later text',attachments:[...draft.attachments,{...draft.attachments[0],filePath:'synthetic/later'}]});
      }else{
        const target=f.threads[f.creates[0].threadId];
        f.accepted.push({names:tickets.map(x=>x.token),queued:target.queuedMessages.length});
        if(concurrentEdit==='private'){
          target.draftInput='rewritten text';
          target.draftAttachments=[...target.draftAttachments,{...target.draftAttachments[0],filePath:'synthetic/later'}];
        }
      }
      throw new Error('synthetic handoff rejected')
    }
  };
};
// The browser reloads the React tree. Only these synthetic main-process rows survive it.
f.delayedHandoff = (confirmed=true) => {
  const stored=(name, fallback=null)=>JSON.parse(localStorage.getItem('fixture:batch:'+name)??'null')??fallback;
  const write=(name,value)=>localStorage.setItem('fixture:batch:'+name,JSON.stringify(value));
  const snapshot=stored('snapshot');
  if(snapshot) f.snapshots.local=snapshot;
  const files=new Map();
  const ticketKey=t=>[t.token,t.attachmentId,t.attempt].join('/');
  const match=(scope,tickets)=>{
    const row=stored('receipt');
    if(!row||row.scope.botId!==scope.botId||row.scope.groupId!==scope.groupId) return [];
    return tickets.filter(t=>row.tickets.some(old=>ticketKey(old)===ticketKey(t))).map(t=>t.attachmentId);
  };
  window.api.file={
    reserveJobs:async (_scope,items)=>items.map(item=>{
      const ticket={attachmentId:item.attachmentId,attempt:item.attempt,token:crypto.randomUUID()};
      files.set(ticket.token,item.source);return ticket;
    }),
    activateJob:async()=>{},
    runJob:async(ticket,bytes)=>({filename:files.get(ticket.token).filename,botInputId:'input-'+ticket.token,
      filePath:'batch/'+files.get(ticket.token).filename,content:'batch body',mimeType:'text/plain',size:bytes.byteLength,truncated:false}),
    cancelJob:async()=>{},
    acceptJobs:async tickets=>{
      const record=pendingNewChatHandoff();
      if(!record) throw Error('expected persisted owner before acceptance');
      write('accepts',stored('accepts',0)+1);write('owner',record);write('snapshot',f.snapshots.local);
      if(confirmed) write('receipt',{scope:record.scope,tickets});
      await new Promise(resolve=>f.releaseAck=resolve);
    },
    acceptedJobIds:async(scope,tickets)=>{
      const ids=match(scope,tickets);write('query',{scope,tickets,ids});return ids;
    },
    forgetAcceptedJobs:async(scope,tickets)=>{
      write('forgot',{scope,tickets});write('receipt',null);
    }
  };
  f.batchState=()=>{
    const record=stored('owner'),{scope,threadId}=record;
    let target;
    if(scope.groupId){
      const key=JSON.stringify(['local',scope.groupId]);
      f.groupStore.getState().restore(key);
      target=f.groupStore.getState().drafts[key];
    }else target=loadBotConversationDraft('local',scope.botId).draft;
    return {record,target:target.attachments.map(file=>file.botInputId),text:target.text,
      parts:botSubmissionParts(scope.groupId?JSON.stringify(['local',scope.groupId]):"private:"+threadId,
        target.text,target.attachments)?.map(part=>part.text??part.attachmentId),
      labels:newChatFileLabels('local').map(file=>file.name),sourceText:newChatFileText('local'),pending:!!pendingNewChatHandoff(),
      accepts:stored('accepts',0),query:stored('query'),forgot:stored('forgot'),opens:f.opens.length,view:f.store.getState().hosts.local};
  };
  f.appendTargetNeighbor=()=>{
    const {scope,threadId}=stored('owner');
    const append=files=>[...files,{...files[0],botInputId:'input-00000000-0000-4000-8000-000000000099'}];
    if(scope.groupId){
      const key=JSON.stringify(['local',scope.groupId]),store=f.groupStore.getState();
      store.edit(key,{text:store.drafts[key].text+" (later edit)",attachments:append(store.drafts[key].attachments)});
    }else{
      const ctx=useThreadContext(),current=ctx.getThreadState(threadId);
      ctx.getThreadActions(threadId).setDraftInput(current.draftInput+" (later edit)");
      ctx.getThreadActions(threadId).setDraftAttachments(append(current.draftAttachments));
      const error=saveBotConversationDraft(ctx,'local',scope.botId,threadId);
      if(error) throw Error(error);
    }
  };
};
f.nativeAbortProbe = async () => {
      const transfer = new BotDraftFileTransfer()
      const file = new File([new Uint8Array(1024 * 1024)], "abort.txt")
      const reader = FileReader.prototype.readAsArrayBuffer
      let nativeAbort = false, publishes = 0
      FileReader.prototype.readAsArrayBuffer = function(blob) {
        this.addEventListener("abort", () => { nativeAbort = true }, { once: true })
        this.addEventListener("loadstart", () => transfer.cancel(file), { once: true })
        return reader.call(this, blob)
      }
      const api = (window as any).api
      api.file = {
        reserveJobs: async (_scope: unknown, items: any[]) => items.map(item => ({ ...item, token: "test" })),
        activateJob: async () => {}, cancelJob: async () => {}, runJob: async () => { publishes++ }
      }
      try {
        await transfer.retain({ hostId: "local" }, "bot", undefined, [file], [], () => true).catch(() => {})
        return { nativeAbort, publishes, phase: transfer.state(file).phase, blocked: transfer.blocked([file]) }
      } finally {
        FileReader.prototype.readAsArrayBuffer = reader
        transfer.clear()
        delete api.file
      }
};
function Fixture(){
  const [view,setView]=useState('bots'),[host,setHost]=useState('synthetic'),[hub,setHub]=useState(null);
  f.change=setView;f.host=setHost;f.hub=setHub;
  const switcher=hub && <BotSurfaceSwitcher surface={hub} preference="remember" onSelectSurface={setHub} onChangePreference={()=>{}}/>;
  if(hub==="board")return <div className="bots-workspace"><TaskBoardSidebar scope="all" expanded={[]} surfaceSwitcher={switcher}/></div>;
  return <div data-fixture-host={host}>{view==='bots'?<BotsWorkspace client={clients[host]} surfaceSwitcher={switcher}/>:<button onClick={()=>setView('bots')}>Return synthetic Bots</button>}</div>
}
createRoot(document.getElementById('root')).render(<Fixture/>);
`
    },
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    alias: { "@": repo + "/src/renderer/src" },
    define: { "process.env.NODE_ENV": '"production"' },
    loader: { ".css": "empty" },
    plugins: [
      {
        name: "isolated-component-dependencies",
        setup(b) {
          b.onResolve(
            {
              filter:
                /(?:^@\/lib\/(?:store|thread-context)$|^\.\/use-bots$|^\.\/use-bot-read-state$|^\.\/use-bot-works$|^\.\/client$|^\.\/BoardBotConversation$|^\.\/Bot[A-Z]|^@\/components\/chat\/CustomModelDialog$)/
            },
            (a) => {
              if (["./BotNewChat", "./BotChatRecipientPicker", "./BotEditor", "./BotSkillSelect", "./BotGroupMentionInput", "./BotMentionLabel"].includes(a.path))
                return undefined
              return { path: a.path, namespace: "fixture" }
            }
          )
          b.onLoad({ filter: /.*/, namespace: "fixture" }, (a) => {
            let contents = ""
            if (a.path === "@/lib/store")
              contents = `const state={models:[],threads:[],mainView:'bots',showCustomizeView:false,setMainView:v=>window.fixture.change(v),setShowCustomizeView:()=>{},loadThreads:()=>{}};export const useAppStore=Object.assign(selector=>selector(state),{getState:()=>state,subscribe:()=>()=>{}});`
            else if (a.path === "@/lib/thread-context")
              contents = `const threads={};const current=id=>threads[id]??=( {messages:[],draftInput:'',draftAttachments:[],draftMentionedWorkspaceFiles:[],queuedMessages:[]});const context={initializeThread:id=>current(id),getThreadState:current,getThreadActions:id=>({setDraftInput:text=>current(id).draftInput=text,setDraftAttachments:files=>current(id).draftAttachments=files,addQueuedMessage:(draft,done)=>{if(window.fixture.failQueue)done('synthetic queue write failed');else{current(id).queuedMessages.push(draft);done(null)}},deleteQueuedMessage:(draftId,done)=>{current(id).queuedMessages=current(id).queuedMessages.filter(x=>x.id!==draftId);done?.(null)},getQueuedMessage:draftId=>current(id).queuedMessages.find(x=>x.id===draftId),updateQueuedMessage:(draftId,patch,done)=>{Object.assign(current(id).queuedMessages.find(x=>x.id===draftId),patch);done?.(null)}}),subscribeToThreadState:()=>()=>{}};export const useThreadContext=()=>(window.fixture.threads=threads,context);export const useThreadStateSummaries=()=>({});`
            else if (a.path === "./use-bots")
              contents = `const bot={id:'synthetic-bot',hostId:'synthetic',threadId:'synthetic-thread',name:'Synthetic Bot',instructions:'',modelRef:null,color:'#ed2040',shape:'drop',archived:false,deleting:false,version:1,createdAt:1,updatedAt:1};const snapshot={bots:[bot],groups:[],tasks:[],activities:[],workActivity:[],schedules:[],backgroundThreads:[],revision:1};const snapshots={};export const useBots=client=>(window.fixture.snapshots=snapshots,{snapshot:snapshots[client.hostId]??=({...snapshot,groups:[],bots:[{...bot,hostId:client.hostId,id:'synthetic-bot-'+client.hostId,threadId:'synthetic-thread-'+client.hostId}]}),error:null,retry:()=>{}});`
            else if (a.path === "./use-bot-read-state")
              contents = "export const useBotReadState=()=>{};"
            else if (a.path === "./use-bot-works")
              contents =
                "export const useBotWorks=()=>({items:[],priority:[],selected:null,loading:false,error:null});"
            else if (a.path === "./client")
              contents = 'export const localBotClient=()=>({hostId:"synthetic"});'
            else if (a.path === "./BotConversation")
              contents =
                "export const BotConversation=({onConfigureModel})=><button onClick={onConfigureModel}>Configure synthetic profile</button>;"
            else if (a.path === "./BotWorkPreview")
              contents = 'export const BotWorkPreview=()=>null,isBotDetailsOverlay=()=>false;export const isWorkDeletionPending=()=>false;export const BOT_WORK_DELETION_PENDING_MESSAGE="删除待完成";'
            else if (a.path === "./BotWorkspaceMenu")
              contents =
                "export const BotWorkspaceMenu=({onWorkbench})=><button onClick={onWorkbench}>Synthetic workbench menu</button>;"
            else {
              const names = [
                "BotConversation",
                "BotExecutionDetailsToggle",
                "BotGroupAvatar",
                "BotStorefrontIcon",
                "BotAvatar",
                "BotRuntimeAvatar",
                "BotAppearancePicker",
                "BotAvatarEditor",
                "BotDeleteDialog",
                "BotMemoryPanel",
                "BotMemoryNavigation",
                "BotSchedulePanel",
                "BotGroupEditor",
                "BotNameInput",
                "BotGroupMembers",
                "BotGroupConversation",
                "BotConversationHeader",
                "BotConversationDetails",
                "BoardBotConversation",
                "BotProjectConversationRows",
                "BotBrowserHelpCard",
                "BotRecentActivity",
                "BotShareWorkResult",
                "BotTemplateLibrary",
                "BotDetailsPane",
                "BotDetailCard",
                "BotDetailTabs",
                "BotDetailRow",
                "BotChannelEntry",
                "BotMessageChannelsDialog",
                "BotConnectorSelect",
                "BotSectionEditor",
                "BotRowMenu",
                "BotConversationList",
                "BotProfileLabel",
                "BotBrowserPanel",
                "BotFilesPanel",
                "BotWorkPanel",
                "BotWorkHeader",
                "BotTaskBrowser",
                "BotWorkQuestions",
                "BotContextBanner",
                "BotImChannelDialog",
                "BotImConversation",
                "BotImConversationRows",
                "SidebarTime",
                "BotImConversationDetails",
                "BotPanelDivider",
                "CustomModelDialog"
              ]
              contents = names
                .map((n) => "export const " + n + "=({children})=><>{children}</>;")
                .join("\n")
            }
            return { contents, loader: "tsx", resolveDir: repo }
          })
        }
      }
    ]
  })
  const browser = await chromium.launch({
    ...(!existsSync(chromium.executablePath()) ? { channel: "chrome" } : {}),
    headless: true
  })
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(8000)
    const errors: string[] = []
    page.on("pageerror", (e) => {
      errors.push(e.message)
      console.error("fixture page error:", e.message)
    })
    await page.route("**/*", (route) =>
      route.fulfill({
        status: 200,
        contentType: "text/html",
        body: '<html><body><div id="root"></div></body></html>'
      })
    )
    await page.goto("https://synthetic-fixture.invalid")
    await page.addScriptTag({ content: result.outputFiles[0].text })
    await page.getByRole("button", { name: "新建 Bot", exact: true }).waitFor()

    const toolbarStyles = await page.addStyleTag({
      content:
        readFileSync("src/renderer/src/components/bots/bots.css", "utf8") +
        "\n*, ::before, ::after { box-sizing: border-box; }\n.bots-sidebar { transition: none; }"
    })
    const toolbarLayout = (width: number, inset: number, safePadding = 0) =>
      page.evaluate(
        ({ width, inset, safePadding }) => {
          const workspace = document.querySelector<HTMLElement>(".bots-workspace")!
          workspace.style.setProperty("--bot-sidebar-width", width + "px")
          workspace.style.setProperty("--titlebar-inset-left", inset + "px")
          workspace.style.setProperty("--sidebar-safe-padding", safePadding + "px")
          return {
            sidebar: workspace.querySelector(".bots-sidebar")!.getBoundingClientRect().toJSON(),
            back: workspace.querySelector(".bot-toolbar-back")!.getBoundingClientRect().toJSON(),
            search: workspace
              .querySelector(".bot-toolbar-search")!
              .getBoundingClientRect()
              .toJSON(),
            create: workspace
              .querySelector('.bots-sidebar-toolbar button[aria-label="新建 Bot"]')!
              .getBoundingClientRect()
              .toJSON()
          }
        },
        { width, inset, safePadding }
      )

    const windows = await toolbarLayout(218, 0)
    assert.equal(windows.sidebar.right - windows.create.right, 15)
    assert.equal(windows.search.left - windows.back.right, 8)
    const macDefault = await toolbarLayout(218, 86)
    assert.equal(macDefault.back.width, 36)
    assert.ok(macDefault.back.left >= macDefault.sidebar.left + 86)
    await page.getByRole("button", { name: "返回工作台", exact: true }).hover()
    await page.getByRole("tooltip", { name: "返回工作台" }).waitFor({ state: "visible" })
    const macScaled = await toolbarLayout(218, 115)
    assert.equal(macScaled.back.width, 0)
    assert.ok(macScaled.search.left >= macScaled.sidebar.left + 115)
    await page.getByRole("tooltip", { name: "返回工作台" }).waitFor({ state: "hidden" })
    const macVerySmall = await toolbarLayout(218, 129, 24)
    assert.equal(macVerySmall.back.width, 0)
    assert.ok(macVerySmall.search.top >= macVerySmall.sidebar.top + 60)
    assert.equal(macVerySmall.search.top, macVerySmall.create.top)
    const fractional = await toolbarLayout(180.5, 86)
    assert.equal(fractional.back.width, 0)
    assert.equal(fractional.search.width, 0)
    assert.equal(fractional.create.width, 36)

    await toolbarLayout(264, 86)
    await page.getByRole("button", { name: "返回工作台", exact: true }).click()
    await page.getByRole("button", { name: "Return synthetic Bots", exact: true }).click()
    // Both hub surfaces reserve the same space, including during search and at reduced macOS zoom.
    await page.evaluate(() => Reflect.get(window, "fixture").hub("bots"))
    const guide = page.getByRole("dialog", { name: "了解 Bot 与项目" })
    await guide.getByRole("button", { name: "我知道了" }).click()
    await guide.waitFor({ state: "detached" })
    assert.equal(await page.evaluate(() =>
      JSON.parse(localStorage.getItem("cmb-bots-view-v1")!).state.projectGuideSeen
    ), true)
    const hubTop = (inset: number) =>
      page.locator(".bot-hub-toolbar").evaluate((toolbar, top) => {
        const sidebar = toolbar.closest<HTMLElement>(".bots-sidebar")!
        sidebar.style.setProperty("--titlebar-inset-top", top + "px")
        return toolbar.getBoundingClientRect().top - sidebar.getBoundingClientRect().top
      }, inset)
    assert.equal(await hubTop(0), 16)
    await page.getByRole("button", { name: "搜索 Bot", exact: true }).click()
    const hubSearch = page.getByRole("textbox", { name: "搜索 Bot" })
    await hubSearch.waitFor()
    assert.equal(await hubTop(0), 16)
    await hubSearch.press("Escape")
    await hubSearch.waitFor({ state: "detached" })
    assert.equal(await hubTop(40), 40)
    assert.equal(await hubTop(54), 54)
    await page.getByRole("button", { name: "任务视图", exact: true }).click()
    await page.getByLabel("任务看板导航").waitFor()
    assert.equal(await guide.count(), 0)
    await page.getByRole("button", { name: "设置", exact: true }).click()
    await page.getByRole("button", { name: "了解 Bot 与项目" }).click()
    await guide.waitFor()
    await page.locator("[data-bot-settings]").waitFor({ state: "detached" })
    await page.keyboard.press("Escape")
    await guide.waitFor({ state: "detached" })
    assert.equal(await hubTop(0), 16)
    assert.equal(await hubTop(40), 40)
    await page.evaluate(() => Reflect.get(window, "fixture").hub(null))
    await toolbarStyles.evaluate((node) => node.remove())
    await page.getByRole("button", { name: "新建 Bot", exact: true }).waitFor()

    await page.keyboard.press("Control+Shift+N")
    const draft = page.getByRole("textbox", { name: "新聊天草稿", exact: true })
    const authoredDraft = () => draft.evaluate(element => {
      if (element instanceof HTMLTextAreaElement) return element.value
      const copy = element.cloneNode(true) as HTMLElement
      for (const chip of copy.querySelectorAll("[data-bot-attachment]")) chip.remove()
      return copy.textContent ?? ""
    })
    await draft.fill("Synthetic unsent draft retained during navigation")
    await page.getByRole("combobox", { name: "选择聊天收件人", exact: true }).fill("Synthetic")
    await page.getByRole("option", { name: "Synthetic Bot", exact: true }).first().click()
    await page.locator('input[type="file"]').setInputFiles({
      name: "synthetic.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("synthetic bytes only")
    })
    assert.equal(await authoredDraft(), "Synthetic unsent draft retained during navigation")
    assert.equal(await page.getByLabel("移除 Synthetic Bot", { exact: true }).count(), 1)
    assert.equal(await page.getByLabel("移除附件 synthetic.txt", { exact: true }).count(), 1)
    await page.getByRole("button", { name: "Synthetic workbench menu", exact: true }).click()
    await page.getByRole("button", { name: "Return synthetic Bots", exact: true }).click()
    await page.getByRole("button", { name: "新建 Bot", exact: true }).waitFor()
    await page.keyboard.press("Control+Shift+N")
    assert.equal(await authoredDraft(), "Synthetic unsent draft retained during navigation")
    assert.equal(await page.getByLabel("移除 Synthetic Bot", { exact: true }).count(), 1)
    assert.equal(await page.getByLabel("移除附件 synthetic.txt", { exact: true }).count(), 1)
    assert.deepEqual(
      await page.evaluate(async () => {
        const file = (window as any).fixture.store.getState().newChatDrafts.synthetic.files[0]
        return { name: file.name, bytes: Array.from(new Uint8Array(await file.arrayBuffer())) }
      }),
      { name: "synthetic.txt", bytes: Array.from(Buffer.from("synthetic bytes only")) }
    )
    // Closing the composer retains the original draft, matching its existing text/file contract.
    await page.getByRole("button", { name: "关闭新聊天", exact: true }).click()
    await page.keyboard.press("Control+Shift+N")
    assert.equal(await authoredDraft(), "Synthetic unsent draft retained during navigation")
    assert.equal(await page.getByLabel("移除 Synthetic Bot", { exact: true }).count(), 1)
    // Different hosts must never see each other's unsubmitted source File or recipients.
    await page.evaluate(() => (window as any).fixture.host("other"))
    await page.locator('[data-fixture-host="other"]').waitFor()
    await page.getByRole("button", { name: "新建 Bot", exact: true }).waitFor()
    await page.keyboard.press("Control+Shift+N")
    assert.equal(await authoredDraft(), "")
    assert.equal(await page.getByLabel("移除附件 synthetic.txt", { exact: true }).count(), 0)
    assert.equal(await page.getByLabel("移除 Synthetic Bot", { exact: true }).count(), 0)
    await draft.fill("Other host draft")
    await page.evaluate(() => (window as any).fixture.host("synthetic"))
    await page.locator('[data-fixture-host="synthetic"]').waitFor()
    await page.getByRole("button", { name: "新建 Bot", exact: true }).waitFor()
    await page.keyboard.press("Control+Shift+N")
    assert.equal(await authoredDraft(), "Synthetic unsent draft retained during navigation")
    // New chat state does not write or serialize File references through view persistence.
    assert.deepEqual(
      await page.evaluate(() => JSON.parse(localStorage.getItem("cmb-bots-view-v1")!).state),
      { hosts: {}, projectGuideSeen: true }
    )
    // Session-only edits also work while the existing preferences storage is unavailable.
    await page.evaluate(() => {
      const f = (window as any).fixture
      f.oldSetItem = Storage.prototype.setItem
      f.storageWrites = 0
      Storage.prototype.setItem = function () {
        f.storageWrites++
        throw new Error("synthetic storage unavailable")
      }
    })
    await draft.fill("storage failure must not block editing")
    assert.equal(await authoredDraft(), "storage failure must not block editing")
    await draft.fill("Synthetic unsent draft retained during navigation")
    assert.equal(await page.evaluate(() => (window as any).fixture.storageWrites), 0)
    await page.evaluate(() => (Storage.prototype.setItem = (window as any).fixture.oldSetItem))
    // Failed preparation leaves the source intact; cached created group survives navigation retry.
    await page.evaluate(() => ((window as any).fixture.failImport = true))
    const recipients = page.getByRole("combobox", { name: "选择聊天收件人", exact: true })
    await recipients.press("Enter")
    await page.getByRole("alert").getByText("synthetic import failure", { exact: true }).waitFor()
    assert.equal(await page.getByRole("button", { name: "发送新聊天消息", exact: true }).isDisabled(), true)
    assert.equal(await recipients.isDisabled(), true)
    await draft.press("Enter")
    assert.equal(await page.evaluate(() => Reflect.get(window, "fixture").imports.length), 1)
    assert.equal(await authoredDraft(), "Synthetic unsent draft retained during navigation")
    assert.equal(await page.getByLabel("移除附件 synthetic.txt", { exact: true }).count(), 1)
    assert.equal(await page.evaluate(() => (window as any).fixture.groups.length), 1)
    await page.getByRole("button", { name: "Synthetic workbench menu", exact: true }).click()
    await page.getByRole("button", { name: "Return synthetic Bots", exact: true }).click()
    await page.getByRole("button", { name: "新建 Bot", exact: true }).waitFor()
    await page.keyboard.press("Control+Shift+N")
    await page.evaluate(() => ((window as any).fixture.failImport = false))
    assert.equal(await recipients.isDisabled(), true)
    await page.getByRole("button", { name: "重试", exact: true }).click()
    await recipients.press("Enter")
    await page
      .locator(".bot-new-chat")
      .waitFor({ state: "detached" })
      .catch(async (error) => {
        console.error(
          "handoff fixture state",
          await page.evaluate(() => ({
            alerts: Array.from(document.querySelectorAll('[role="alert"]')).map(
              (x) => x.textContent
            ),
            groups: (window as any).fixture.groups,
            source: Object.fromEntries(
              Object.entries((window as any).fixture.store.getState().newChatDrafts).map(
                ([id, draft]: [string, any]) => [
                  id,
                  { text: draft.text, busy: draft.busy, recipients: draft.recipients }
                ]
              )
            )
          }))
        )
        throw error
      })
    assert.equal(await page.evaluate(() => (window as any).fixture.groups.length), 1)
    assert.deepEqual(
      await page
        .evaluate(() => {
          const f = (window as any).fixture,
            s = f.store.getState().newChatDrafts.synthetic,
            target = f.groupStore.getState().drafts[JSON.stringify(["synthetic", f.groups[0].id])]
          return {
            source: [s.text, s.files.length, s.recipients.length, s.transfer.current],
            target: [target.text, target.attachments.length, target.attachments[0].filename]
          }
        })
        .then((x) => ({ source: x.source.slice(0, 3), target: x.target })),
      {
        source: ["", 0, 0],
        target: ["Synthetic unsent draft retained during navigation", 1, "synthetic.txt"]
      }
    )
    await page.keyboard.press("Control+Shift+N")
    assert.equal(await authoredDraft(), "")
    assert.equal(await page.getByLabel("移除 Synthetic Bot", { exact: true }).count(), 0)
    // A late group-create response cannot move data or send after workspace unmount/host switch.
    await draft.fill("Late creation draft")
    await recipients.fill("Synthetic")
    await page.getByRole("option", { name: "Synthetic Bot", exact: true }).first().click()
    await page.evaluate(() => ((window as any).fixture.deferCreate = true))
    await page.getByRole("button", { name: "发送新聊天消息", exact: true }).click()
    await page.getByText("正在准备聊天…", { exact: true }).waitFor()
    await page.getByRole("button", { name: "Synthetic workbench menu", exact: true }).click()
    await page.evaluate(() => (window as any).fixture.host("other"))
    await page.locator('[data-fixture-host="other"]').waitFor()
    await page.getByRole("button", { name: "Return synthetic Bots", exact: true }).click()
    await page.getByRole("button", { name: "新建 Bot", exact: true }).waitFor()
    await page.keyboard.press("Control+Shift+N")
    assert.equal(await authoredDraft(), "Other host draft")
    await draft.fill("Other host edited while old create pending")
    await page.evaluate(() => (window as any).fixture.release())
    await page.waitForFunction(
      () => !(window as any).fixture.store.getState().newChatDrafts.synthetic.busy
    )
    assert.equal(await authoredDraft(), "Other host edited while old create pending")
    assert.equal(await page.evaluate(() => (window as any).fixture.sent.length), 0)
    await page.evaluate(() => (window as any).fixture.host("synthetic"))
    await page.locator('[data-fixture-host="synthetic"]').waitFor()
    await page.getByRole("button", { name: "新建 Bot", exact: true }).waitFor()
    await page.keyboard.press("Control+Shift+N")
    assert.equal(await authoredDraft(), "Late creation draft")
    assert.equal(await page.getByLabel("移除 Synthetic Bot", { exact: true }).count(), 1)
    const beforeRetry = await page.evaluate(() => (window as any).fixture.groups.length)
    await page.getByRole("button", { name: "发送新聊天消息", exact: true }).click()
    await page
      .locator(".bot-new-chat")
      .waitFor({ state: "detached" })
      .catch(async (error) => {
        console.error(
          "handoff fixture state",
          await page.evaluate(() => ({
            alerts: Array.from(document.querySelectorAll('[role="alert"]')).map(
              (x) => x.textContent
            ),
            groups: (window as any).fixture.groups,
            source: Object.fromEntries(
              Object.entries((window as any).fixture.store.getState().newChatDrafts).map(
                ([id, draft]: [string, any]) => [
                  id,
                  { text: draft.text, busy: draft.busy, recipients: draft.recipients }
                ]
              )
            )
          }))
        )
        throw error
      })
    assert.equal(await page.evaluate(() => (window as any).fixture.groups.length), beforeRetry)
    assert.equal(await page.evaluate(() => (window as any).fixture.sent.length), 1)
    assert.equal(
      await page.evaluate(() => (window as any).fixture.sent[0].text),
      "Late creation draft"
    )
    await page.keyboard.press("Control+Shift+N")
    assert.equal(await authoredDraft(), "")
    assert.equal(await page.getByLabel("移除 Synthetic Bot", { exact: true }).count(), 0)
    // A new private Bot's first send keeps the established durable queue ownership contract.
    await draft.fill("Private synthetic first send")
    await recipients.fill("Synthetic")
    await page.getByRole("option", { name: "Synthetic Bot", exact: true }).first().click()
    await recipients.fill("Private synthetic")
    await page
      .getByRole("option", { name: "将“Private synthetic”添加为新 Bot", exact: true })
      .click()
    await page.getByLabel("移除 Synthetic Bot", { exact: true }).click()
    await page.locator('input[type="file"]').setInputFiles({
      name: "private.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("private synthetic bytes")
    })
    await page.evaluate(() => ((window as any).fixture.failQueue = true))
    await page.getByRole("button", { name: "发送新聊天消息", exact: true }).click()
    await page.getByRole("dialog").getByRole("button", { name: "创建", exact: true }).click()
    await page
      .getByRole("alert")
      .getByText("synthetic queue write failed", { exact: true })
      .waitFor()
    assert.equal(await authoredDraft(), "Private synthetic first send")
    assert.equal(await page.getByLabel("移除附件 private.txt", { exact: true }).count(), 1)
    const retainedFileImports = await page.evaluate(() => (window as any).fixture.imports.length)
    await page.getByRole("button", { name: "Synthetic workbench menu", exact: true }).click()
    await page.getByRole("button", { name: "Return synthetic Bots", exact: true }).click()
    await page.getByRole("button", { name: "新建 Bot", exact: true }).waitFor()
    await page.keyboard.press("Control+Shift+N")
    assert.equal(await authoredDraft(), "Private synthetic first send")
    assert.equal(await page.getByLabel("移除 Private synthetic", { exact: true }).count(), 1)
    await page.evaluate(() => ((window as any).fixture.failQueue = false))
    await page.getByRole("button", { name: "发送新聊天消息", exact: true }).click()
    await page
      .locator(".bot-new-chat")
      .waitFor({ state: "detached" })
      .catch(async (error) => {
        console.error(
          "handoff fixture state",
          await page.evaluate(() => ({
            alerts: Array.from(document.querySelectorAll('[role="alert"]')).map(
              (x) => x.textContent
            ),
            groups: (window as any).fixture.groups,
            source: Object.fromEntries(
              Object.entries((window as any).fixture.store.getState().newChatDrafts).map(
                ([id, draft]: [string, any]) => [
                  id,
                  { text: draft.text, busy: draft.busy, recipients: draft.recipients }
                ]
              )
            )
          }))
        )
        throw error
      })
    assert.deepEqual(
      await page.evaluate(() => {
        const f = (window as any).fixture
        return {
          creates: f.creates.length,
          sends: f.privateSent.length,
          queued: f.threads[f.creates[0].threadId].queuedMessages.length,
          imports: f.imports.length,
          opens: f.opens.length
        }
      }),
      { creates: 1, sends: 1, queued: 0, imports: retainedFileImports, opens: 0 }
    )
    await page.keyboard.press("Control+Shift+N")
    assert.equal(await authoredDraft(), "")
    assert.equal(await page.getByLabel("移除附件 private.txt", { exact: true }).count(), 0)
    await page.getByRole("button", { name: "Synthetic workbench menu", exact: true }).click()
    assert.equal(
      await page.evaluate(() => (window as any).fixture.store.getState().newChatDrafts.synthetic),
      undefined
    )
    const persisted = await page.evaluate(
      () => JSON.parse(localStorage.getItem("cmb-bots-view-v1") || "{}").state
    )
    assert.deepEqual(Object.keys(persisted).sort(), ["hosts", "projectGuideSeen"])
    // BotEditor client.create is a separate async entrance from the group prepare path above.
    const resetFixture = async () => {
      await page.goto("https://synthetic-fixture.invalid")
      await page.evaluate(() => localStorage.clear())
      await page.addScriptTag({ content: result.outputFiles[0].text })
      await page.getByRole("button", { name: "新建 Bot", exact: true }).waitFor()
      await page.keyboard.press("Control+Shift+N")
    }
    const stageNewRecipient = async (name: string, text: string, fileName: string) => {
      await draft.fill(text)
      await recipients.fill("Synthetic")
      await page.getByRole("option", { name: "Synthetic Bot", exact: true }).first().click()
      await recipients.fill(name)
      await page.getByRole("option", { name: `将“${name}”添加为新 Bot`, exact: true }).click()
      await page.getByLabel("移除 Synthetic Bot", { exact: true }).click()
      await page.locator('input[type="file"]').setInputFiles({
        name: fileName,
        mimeType: "text/plain",
        buffer: Buffer.from(fileName + " synthetic bytes")
      })
    }
    const startDeferredPrivateCreate = async () => {
      await page.getByRole("button", { name: "发送新聊天消息", exact: true }).click()
      await page.evaluate(() => ((window as any).fixture.deferBotCreate = true))
      await page.getByRole("dialog").getByRole("button", { name: "创建", exact: true }).click()
      await page.waitForFunction(() => typeof (window as any).fixture.releaseBot === "function")
    }
    // Before the recipient exists, review transfers the browser File and the question without dispatching.
    await resetFixture()
    await stageNewRecipient("Report reviewer", "Review this report", "report.docx")
    await page.getByRole("button", { name: "查看附件发送范围" }).click()
    const profile = page.getByRole("dialog")
    await profile.getByRole("button", { name: "创建", exact: true }).click()
    await page.locator(".bot-new-chat").waitFor({ state: "detached" })
    assert.deepEqual(await page.evaluate(() => {
      const f = Reflect.get(window, "fixture")
      const target = f.threads[f.creates[0].threadId]
      return [target.draftInput, target.draftAttachments.map((file: { filename: string }) => file.filename),
        f.privateSent.length, target.queuedMessages.length]
    }), ["Review this report", ["report.docx"], 0, 0])

    // Enter has the same review action for a group. Its durable draft owns the attachment.
    await resetFixture()
    await draft.fill("Check the chart")
    await recipients.fill("Synthetic")
    await page.getByRole("option", { name: "Synthetic Bot", exact: true }).first().click()
    await page.locator('input[type="file"]').setInputFiles({
      name: "chart.png", mimeType: "image/png", buffer: Buffer.from("synthetic chart")
    })
    await draft.press("Enter")
    await page.locator(".bot-new-chat").waitFor({ state: "detached" })
    assert.deepEqual(await page.evaluate(() => {
      const f = Reflect.get(window, "fixture")
      const target = f.groupStore.getState().drafts[JSON.stringify(["synthetic", f.groups[0].id])]
      return [target.text, target.attachments.map((file: { filename: string }) => file.filename),
        f.sent.length, target.request]
    }), ["Check the chart", ["chart.png"], 0, null])
    // Same-host remount: the old completion may cache its profile, but must not send old text,
    // overwrite recipients, or clear newly edited File/text. Explicit retry reuses that profile.
    await resetFixture()
    await stageNewRecipient("Private pending remount", "Old host unsent draft", "old.txt")
    await startDeferredPrivateCreate()
    await page.evaluate(() => (window as any).fixture.change("thread"))
    await page.getByRole("button", { name: "Return synthetic Bots", exact: true }).click()
    await page.getByRole("button", { name: "新建 Bot", exact: true }).waitFor()
    await page.keyboard.press("Control+Shift+N")
    await draft.fill("New source edited after remount")
    await page.getByLabel("移除附件 old.txt", { exact: true }).click()
    await page.locator('input[type="file"]').setInputFiles({
      name: "new.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("new replacement bytes")
    })
    // Retry before the old response: the staged recipient is still owned by that operation.
    await page.getByRole("button", { name: "发送新聊天消息", exact: true }).click()
    await page
      .getByRole("alert")
      .getByText(/这位 Bot 正在创建/)
      .waitFor()
    assert.equal(await page.getByRole("dialog").count(), 0)
    assert.equal(await draft.isEnabled(), true)
    assert.equal(await page.evaluate(() => (window as any).fixture.createCalls), 1)
    // Adding another staged recipient must not duplicate the still-pending one in group prepare.
    await recipients.fill("Another staged recipient")
    await page
      .getByRole("option", { name: "将“Another staged recipient”添加为新 Bot", exact: true })
      .click()
    await page.getByRole("button", { name: "发送新聊天消息", exact: true }).click()
    await page
      .getByRole("alert")
      .getByText(/这位 Bot 正在创建/)
      .waitFor()
    assert.equal(await page.evaluate(() => (window as any).fixture.createCalls), 1)
    assert.equal(await page.evaluate(() => (window as any).fixture.groups.length), 0)
    await page.getByLabel("移除 Another staged recipient", { exact: true }).click()
    await page.evaluate(() => {
      const f = (window as any).fixture,
        d = f.store.getState().newChatDrafts.synthetic,
        pending = d.pendingRecipients.current,
        remove = pending.delete
      pending.delete = function (key) {
        f.cacheBeforeRelease = d.createdRecipients.current.has(key)
        return remove.call(this, key)
      }
      f.releaseBot()
    })
    await page.waitForFunction(() =>
      (window as any).fixture.store
        .getState()
        .newChatDrafts.synthetic.createdRecipients.current.has("new:private pending remount")
    )
    assert.equal(await page.evaluate(() => (window as any).fixture.cacheBeforeRelease), true)
    assert.equal(await authoredDraft(), "New source edited after remount")
    assert.equal(await page.getByLabel("移除 Private pending remount", { exact: true }).count(), 1)
    assert.equal(await page.getByLabel("移除附件 new.txt", { exact: true }).count(), 1)
    assert.deepEqual(
      await page.evaluate(() => {
        const f = (window as any).fixture
        return {
          creates: f.creates.length,
          sends: f.privateSent.length,
          imports: f.imports.length,
          selected: f.store.getState().hosts.synthetic?.selectedId ?? null
        }
      }),
      { creates: 1, sends: 0, imports: 0, selected: null }
    )
    await page.getByRole("button", { name: "发送新聊天消息", exact: true }).click()
    await page.locator(".bot-new-chat").waitFor({ state: "detached" })
    assert.deepEqual(
      await page.evaluate(() => {
        const f = (window as any).fixture
        return {
          creates: f.creates.length,
          sends: f.privateSent.length,
          imports: f.imports.length,
          filename: f.imports[0].files[0].name,
          bytes: f.imports[0].files[0].bytes,
          hasNewText: f.privateSent[0].message.includes("New source edited after remount"),
          hasOldText: f.privateSent[0].message.includes("Old host unsent draft")
        }
      }),
      {
        creates: 1,
        sends: 1,
        imports: 1,
        filename: "new.txt",
        bytes: Array.from(Buffer.from("new replacement bytes")),
        hasNewText: true,
        hasOldText: false
      }
    )
    // Host switch: accepted old result stays in its original cache and never alters the new host.
    await resetFixture()
    await stageNewRecipient("Private pending host", "Old host kept draft", "host-old.txt")
    await startDeferredPrivateCreate()
    await page.evaluate(() => (window as any).fixture.host("other"))
    await page.locator('[data-fixture-host="other"]').waitFor()
    await page.getByRole("button", { name: "新建 Bot", exact: true }).waitFor()
    await page.keyboard.press("Control+Shift+N")
    await draft.fill("Other host independent draft")
    await page.locator('input[type="file"]').setInputFiles({
      name: "host-new.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("other host File")
    })
    await page.evaluate(() => (window as any).fixture.releaseBot())
    await page.waitForFunction(() =>
      (window as any).fixture.store
        .getState()
        .newChatDrafts.synthetic.createdRecipients.current.has("new:private pending host")
    )
    assert.equal(await authoredDraft(), "Other host independent draft")
    assert.equal(await page.getByLabel("移除附件 host-new.txt", { exact: true }).count(), 1)
    assert.deepEqual(
      await page.evaluate(() => {
        const f = (window as any).fixture
        return {
          sends: f.privateSent.length,
          oldText: f.store.getState().newChatDrafts.synthetic.text,
          oldRecipients: f.store.getState().newChatDrafts.synthetic.recipients,
          newRecipients: f.store.getState().newChatDrafts.other.recipients,
          imports: f.imports.length
        }
      }),
      {
        sends: 0,
        oldText: "Old host kept draft",
        oldRecipients: [{ kind: "new", name: "Private pending host" }],
        newRecipients: [],
        imports: 0
      }
    )
    await page.evaluate(() => (window as any).fixture.host("synthetic"))
    await page.locator('[data-fixture-host="synthetic"]').waitFor()
    await page.getByRole("button", { name: "新建 Bot", exact: true }).waitFor()
    await page.keyboard.press("Control+Shift+N")
    await recipients.press("Enter")
    await page.locator(".bot-new-chat").waitFor({ state: "detached" })
    assert.deepEqual(
      await page.evaluate(() => {
        const f = (window as any).fixture,
          t = f.threads[f.creates[0].threadId]
        return {
          creates: f.creates.length,
          sends: f.privateSent.length,
          opens: f.opens.length,
          text: t.draftInput,
          file: t.draftAttachments[0].filename,
          newHost: f.store.getState().newChatDrafts.other.text
        }
      }),
      {
        creates: 1,
        sends: 0,
        opens: 1,
        text: "Old host kept draft",
        file: "host-old.txt",
        newHost: "Other host independent draft"
      }
    )
    // Cancel a send-intent editor, close/reopen its source, then choose draft intent.
    // The current legal create must obey the new intent, not the cancelled send.
    await resetFixture()
    await stageNewRecipient("Private cancelled send", "Keep a draft only", "cancel.txt")
    await page.getByRole("button", { name: "发送新聊天消息", exact: true }).click()
    await page.getByRole("dialog").getByRole("button", { name: "取消", exact: true }).click()
    await page.getByRole("button", { name: "关闭新聊天", exact: true }).click()
    await page.keyboard.press("Control+Shift+N")
    assert.equal(await authoredDraft(), "Keep a draft only")
    assert.equal(await page.getByLabel("移除附件 cancel.txt", { exact: true }).count(), 1)
    await recipients.press("Enter")
    await page.getByRole("dialog").getByRole("button", { name: "创建", exact: true }).click()
    await page.locator(".bot-new-chat").waitFor({ state: "detached" })
    assert.deepEqual(
      await page.evaluate(() => {
        const f = (window as any).fixture,
          t = f.threads[f.creates[0].threadId]
        return {
          creates: f.creates.length,
          sends: f.privateSent.length,
          opens: f.opens.length,
          text: t.draftInput,
          file: t.draftAttachments[0].filename
        }
      }),
      { creates: 1, sends: 0, opens: 1, text: "Keep a draft only", file: "cancel.txt" }
    )
    // Empty direct-picker source still owns its pending create across unmount.
    await resetFixture()
    await recipients.fill("Empty source pending")
    await page
      .getByRole("option", { name: "创建名为“Empty source pending”的 Bot", exact: true })
      .click()
    await page.evaluate(() => ((window as any).fixture.deferBotCreate = true))
    await page.getByRole("dialog").getByRole("button", { name: "创建", exact: true }).click()
    await page.waitForFunction(() => typeof (window as any).fixture.releaseBot === "function")
    await page.evaluate(() => (window as any).fixture.change("thread"))
    assert.equal(
      await page.evaluate(
        () =>
          (window as any).fixture.store.getState().newChatDrafts.synthetic.pendingRecipients.current
            .size
      ),
      1
    )
    await page.getByRole("button", { name: "Return synthetic Bots", exact: true }).click()
    await page.getByRole("button", { name: "新建 Bot", exact: true }).waitFor()
    await page.keyboard.press("Control+Shift+N")
    await recipients.fill("Empty source pending")
    await page
      .getByRole("option", { name: "创建名为“Empty source pending”的 Bot", exact: true })
      .click()
    await page
      .getByRole("alert")
      .getByText(/这位 Bot 正在创建/)
      .waitFor()
    assert.equal(await page.getByRole("dialog").count(), 0)
    assert.equal(await page.evaluate(() => (window as any).fixture.createCalls), 1)
    await draft.fill("New text while original profile is pending")
    await page.locator('input[type="file"]').setInputFiles({
      name: "empty-later.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("editable source File")
    })
    await page.evaluate(() => (window as any).fixture.releaseBot())
    await page.waitForFunction(() =>
      (window as any).fixture.store
        .getState()
        .newChatDrafts.synthetic.createdRecipients.current.has("new:empty source pending")
    )
    await recipients.fill("Empty source pending")
    await page
      .getByRole("option", { name: "创建名为“Empty source pending”的 Bot", exact: true })
      .click()
    await page.locator(".bot-new-chat").waitFor({ state: "detached" })
    assert.deepEqual(
      await page.evaluate(() => {
        const f = (window as any).fixture,
          t = f.threads[f.creates[0].threadId]
        return {
          calls: f.createCalls,
          profiles: f.creates.length,
          sends: f.privateSent.length,
          text: t.draftInput,
          file: t.draftAttachments[0].filename,
          pending: f.store.getState().newChatDrafts.synthetic.pendingRecipients.current.size,
          cache: f.store.getState().newChatDrafts.synthetic.createdRecipients.current.size
        }
      }),
      {
        calls: 1,
        profiles: 1,
        sends: 0,
        text: "New text while original profile is pending",
        file: "empty-later.txt",
        pending: 0,
        cache: 0
      }
    )
    // A failed create releases just its own key; a current explicit retry may create again.
    await resetFixture()
    await stageNewRecipient("Failed pending recipient", "Retry original failure", "failure.txt")
    await page.evaluate(() => ((window as any).fixture.failBotCreate = true))
    await startDeferredPrivateCreate()
    await page.evaluate(() => (window as any).fixture.change("thread"))
    await page.getByRole("button", { name: "Return synthetic Bots", exact: true }).click()
    await page.getByRole("button", { name: "新建 Bot", exact: true }).waitFor()
    await page.keyboard.press("Control+Shift+N")
    await draft.fill("Edited after failed attempt")
    await page.evaluate(() => (window as any).fixture.releaseBot())
    await page.waitForFunction(
      () =>
        !(window as any).fixture.store.getState().newChatDrafts.synthetic.pendingRecipients.current
          .size
    )
    assert.equal(
      await page.evaluate(
        () =>
          (window as any).fixture.store.getState().newChatDrafts.synthetic.createdRecipients.current
            .size
      ),
      0
    )
    await page.getByRole("button", { name: "发送新聊天消息", exact: true }).click()
    await page.getByRole("dialog").getByRole("button", { name: "创建", exact: true }).click()
    await page.locator(".bot-new-chat").waitFor({ state: "detached" })
    assert.deepEqual(
      await page.evaluate(() => {
        const f = (window as any).fixture
        return {
          calls: f.createCalls,
          profiles: f.creates.length,
          sends: f.privateSent.length,
          currentText: f.privateSent[0].message.includes("Edited after failed attempt")
        }
      }),
      { calls: 2, profiles: 1, sends: 1, currentText: true }
    )
    // Unrelated staged keys can still prepare a group while an old private key is pending.
    await resetFixture()
    await stageNewRecipient(
      "Only pending key",
      "Group with different new recipients",
      "different.txt"
    )
    await startDeferredPrivateCreate()
    await page.evaluate(() => (window as any).fixture.change("thread"))
    await page.getByRole("button", { name: "Return synthetic Bots", exact: true }).click()
    await page.getByRole("button", { name: "新建 Bot", exact: true }).waitFor()
    await page.keyboard.press("Control+Shift+N")
    await page.getByLabel("移除 Only pending key", { exact: true }).click()
    await recipients.fill("Synthetic")
    await page.getByRole("option", { name: "Synthetic Bot", exact: true }).first().click()
    for (const name of ["Different group A", "Different group B"]) {
      await recipients.fill(name)
      await page.getByRole("option", { name: `将“${name}”添加为新 Bot`, exact: true }).click()
    }
    await page.getByRole("button", { name: "发送新聊天消息", exact: true }).click()
    await page.locator(".bot-new-chat").waitFor({ state: "detached" })
    assert.deepEqual(
      await page.evaluate(() => {
        const f = (window as any).fixture
        return {
          calls: f.createCalls,
          profiles: f.creates.length,
          groups: f.groups.length,
          groupSends: f.sent.length,
          privateSends: f.privateSent.length,
          pending: f.store.getState().newChatDrafts.synthetic.pendingRecipients.current.size
        }
      }),
      { calls: 3, profiles: 3, groups: 1, groupSends: 1, privateSends: 0, pending: 1 }
    )
    await page.evaluate(() => (window as any).fixture.releaseBot())
    await page.waitForFunction(
      () =>
        !(window as any).fixture.store.getState().newChatDrafts.synthetic.pendingRecipients.current
          .size
    )
    assert.deepEqual(
      await page.evaluate(() => {
        const f = (window as any).fixture,
          d = f.store.getState().newChatDrafts.synthetic
        return {
          sends: f.privateSent.length,
          cache: d.createdRecipients.current.size,
          text: d.text,
          recipients: d.recipients.length
        }
      }),
      { sends: 0, cache: 0, text: "", recipients: 0 }
    )
    // Ordinary explicit profile creation/editing does not share staged-recipient deduplication.
    await resetFixture()
    await stageNewRecipient(
      "Ordinary same display name",
      "Keep old source while configuring",
      "ordinary.txt"
    )
    await startDeferredPrivateCreate()
    await page.evaluate(() => (window as any).fixture.change("thread"))
    await page.getByRole("button", { name: "Return synthetic Bots", exact: true }).click()
    await page.getByRole("button", { name: "新建 Bot", exact: true }).click()
    await page
      .getByRole("dialog")
      .getByRole("textbox", { name: "Bot 名称", exact: true })
      .fill("Ordinary same display name")
    await page.getByRole("dialog").getByRole("button", { name: "创建", exact: true }).click()
    await page.getByRole("dialog").waitFor({ state: "detached" })
    await page.getByRole("button", { name: "Configure synthetic profile", exact: true }).click()
    await page
      .getByRole("dialog")
      .getByRole("textbox", { name: "Bot 名称", exact: true })
      .fill("Ordinary edited profile")
    await page.getByRole("dialog").getByRole("button", { name: "保存", exact: true }).click()
    await page.getByRole("dialog").waitFor({ state: "detached" })
    assert.deepEqual(
      await page.evaluate(() => {
        const f = (window as any).fixture
        return {
          calls: f.createCalls,
          profiles: f.creates.length,
          updates: f.updates.length,
          sends: f.privateSent.length,
          pending: f.store.getState().newChatDrafts.synthetic.pendingRecipients.current.size
        }
      }),
      { calls: 2, profiles: 2, updates: 1, sends: 0, pending: 1 }
    )
    await page.evaluate(() => (window as any).fixture.releaseBot())
    await page.waitForFunction(
      () =>
        !(window as any).fixture.store.getState().newChatDrafts.synthetic.pendingRecipients.current
          .size
    )
    assert.equal(await page.evaluate(() => (window as any).fixture.privateSent.length), 0)
    // Creating profiles returns a replacement snapshot, as the production IPC does.
    // The in-flight group attachment transfer must use the returned materialized identities.
    for (const scenario of [
      { mixed: false, file: true, failSend: false },
      { mixed: true, file: true, failSend: false },
      { mixed: false, file: true, failSend: true },
      { mixed: false, file: false, failSend: false }
    ]) {
      await resetFixture()
      await draft.fill("First group message with newly created recipients")
      await recipients.fill("Synthetic")
      await page.getByRole("option", { name: "Synthetic Bot", exact: true }).first().click()
      for (const name of ["Materialized A", "Materialized B"]) {
        await recipients.fill(name)
        await page.getByRole("option", { name: `将“${name}”添加为新 Bot`, exact: true }).click()
      }
      if (!scenario.mixed) await page.getByLabel("移除 Synthetic Bot", { exact: true }).click()
      const bytes = Buffer.from("\ufeffid,amount\r\nnew,4.25\r\n")
      if (scenario.file)
        await page.locator('input[type="file"]').setInputFiles({
          name: "materialized.csv",
          mimeType: "text/csv",
          buffer: bytes
        })
      await page.evaluate((failSend) => {
        const f = (window as any).fixture
        f.originalSnapshot = f.snapshots.synthetic
        f.failGroupSend = failSend
      }, scenario.failSend)
      await page.getByRole("button", { name: "发送新聊天消息", exact: true }).click()
      await page.locator(".bot-new-chat").waitFor({ state: "detached" })
      const state = await page.evaluate(() => {
        const f = (window as any).fixture,
          group = f.groups[0],
          target = f.groupStore.getState().drafts[JSON.stringify(["synthetic", group.id])],
          source = f.store.getState().newChatDrafts.synthetic
        return {
          creates: f.creates.length,
          groups: f.groups.length,
          imports: f.imports.length,
          sends: f.sent.length,
          oldBots: f.originalSnapshot.bots.length,
          oldGroups: f.originalSnapshot.groups.length,
          currentBots: f.snapshots.synthetic.bots.length,
          memberIds: group.memberIds,
          targetIds: f.sent[0].targetBotIds,
          imported: f.imports[0],
          source: [source.text, source.files.length, source.recipients.length],
          target: { text: target.text, files: target.attachments.length, error: target.error }
        }
      })
      assert.equal(state.creates, 2)
      assert.equal(state.groups, 1)
      assert.equal(state.imports, scenario.file ? 1 : 0)
      assert.equal(state.sends, 1)
      assert.equal(state.oldBots, 1)
      assert.equal(state.oldGroups, 0)
      assert.equal(state.currentBots, 3)
      assert.equal(state.memberIds.length, scenario.mixed ? 3 : 2)
      assert.deepEqual(state.targetIds, [...state.memberIds].sort())
      assert.deepEqual(state.source, ["", 0, 0])
      if (scenario.file) {
        assert.equal(state.memberIds.includes(state.imported.botId), true)
        assert.equal(state.imported.groupId, "synthetic-group-synthetic-1")
        assert.deepEqual(state.imported.files, [
          { name: "materialized.csv", bytes: Array.from(bytes) }
        ])
      }
      assert.deepEqual(state.target, {
        text: scenario.failSend ? "First group message with newly created recipients" : "",
        files: scenario.failSend && scenario.file ? 1 : 0,
        error: scenario.failSend ? "synthetic group send failed" : null
      })
      if (scenario.failSend) {
        // The original persistent target draft owns the failed request and its imported File.
        // Reload and retry that exact request through the production group send helper.
        const retained = await page.evaluate(() => {
          const f = (window as any).fixture,
            key = JSON.stringify(["synthetic", f.groups[0].id])
          f.groupStore.setState({ drafts: {} })
          f.groupStore.getState().restore(key)
          const target = f.groupStore.getState().drafts[key]
          return { text: target.text, files: target.attachments.length, id: target.request.id }
        })
        assert.deepEqual(retained, {
          text: "First group message with newly created recipients",
          files: 1,
          id: await page.evaluate(() => (window as any).fixture.sent[0].requestId)
        })
        await page.evaluate(() => {
          const f = (window as any).fixture
          return f.retryGroup(f.groups[0].id)
        })
        const retried = await page.evaluate(() => {
          const f = (window as any).fixture,
            target = f.groupStore.getState().drafts[JSON.stringify(["synthetic", f.groups[0].id])]
          return {
            creates: f.creates.length,
            groups: f.groups.length,
            imports: f.imports.length,
            sends: f.sent,
            target: [target.text, target.attachments.length, target.request, target.error]
          }
        })
        assert.equal(retried.creates, 2)
        assert.equal(retried.groups, 1)
        assert.equal(retried.imports, 1)
        assert.equal(retried.sends.length, 2)
        assert.deepEqual(retried.sends[1], retried.sends[0])
        assert.deepEqual(retried.target, ["", 0, null, null])
      }
    }
    // An existing group still resolves its ordinary member from the original snapshot.
    await resetFixture()
    await page.evaluate(() => {
      const f = (window as any).fixture,
        snapshot = f.snapshots.synthetic,
        group = {
          id: "preexisting-group",
          hostId: "synthetic",
          name: "Existing group",
          memberIds: [snapshot.bots[0].id],
          version: 1,
          createdAt: 1,
          updatedAt: 1
        }
      f.groups.push(group)
      f.snapshots.synthetic = { ...snapshot, groups: [group] }
      f.groupStore.getState().edit(JSON.stringify(["synthetic", group.id]), {
        text: "@甲 请看", mentions: [{ start: 0, end: 2, botId: group.memberIds[0], label: "甲" }]
      })
    })
    await draft.fill("左右")
    await draft.press("End")
    await draft.press("ArrowLeft")
    await page.locator('input[type="file"]').setInputFiles({
      name: "existing.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("existing group bytes")
    })
    await recipients.fill("Existing group")
    await page.getByRole("option", { name: "Existing group", exact: true }).click()
    await page.locator(".bot-new-chat").waitFor({ state: "detached" })
    assert.deepEqual(
      await page.evaluate(() => {
        const f = (window as any).fixture,
          target =
            f.groupStore.getState().drafts[JSON.stringify(["synthetic", "preexisting-group"])]
        return {
          creates: f.creates.length,
          groups: f.groups.length,
          imports: f.imports.length,
          sent: f.sent.length,
          member: f.imports[0].botId,
          bytes: f.imports[0].files[0].bytes,
          target: [target.text, target.attachments.length, target.mentions[0]?.botId],
          parts: JSON.parse(localStorage.getItem('bot-editor-v2:["synthetic","preexisting-group"]')!).parts
            .map((part: { type: string; text?: string }) => part.type === "text" ? part.text : "[file]")
        }
      }),
      {
        creates: 0,
        groups: 1,
        imports: 1,
        sent: 0,
        member: "synthetic-bot-synthetic",
        bytes: Array.from(Buffer.from("existing group bytes")),
        target: ["@甲 请看\n\n左右", 1, "synthetic-bot-synthetic"],
        parts: ["@甲 请看\n\n左右", "[file]"]
      }
    )
    await resetFixture()
    const openLocalComposer = async () => {
      await page.evaluate(() => {
        const f = Reflect.get(window, "fixture")
        f.rejectFileHandoff()
        f.host("local")
      })
      await page.locator('[data-fixture-host="local"]').waitFor()
      await page.getByRole("button", { name: "新建 Bot", exact: true }).waitFor()
      await page.keyboard.press("Control+Shift+N")
    }
    await openLocalComposer()
    const sourceStorage = () => page.evaluate(() => [
      localStorage.getItem("bot-new-chat-files:v1:local"),
      localStorage.getItem("bot-new-chat-file-text:v1:local"),
      localStorage.getItem("bot-editor-v2:new:local")
    ])
    await draft.fill("左右")
    assert.deepEqual(await sourceStorage(), [null, null, null])
    const inside = { name: "inside.txt", mimeType: "text/plain", buffer: Buffer.from("x") }
    await page.locator('input[type="file"]').setInputFiles(inside)
    assert.equal((await sourceStorage())[1], "左右")
    await page.getByLabel("移除附件 inside.txt", { exact: true }).click()
    assert.equal(await authoredDraft(), "左右")
    assert.deepEqual(await sourceStorage(), [null, null, null])
    await draft.click()
    await draft.press("End")
    await draft.press("ArrowLeft")
    // Chromium can fire a synthetic file change before the editor sees selectionchange.
    // Wait for the cursor between 左 and 右, then use the same picker as the user.
    await page.waitForFunction(() => {
      const editor = Reflect.get(document.activeElement!, "editor")
      return editor?.state.selection.empty && editor.state.selection.from === 2
    })
    const addInside = page.waitForEvent("filechooser")
    await page.getByRole("button", { name: "添加新聊天附件", exact: true }).click()
    await (await addInside).setFiles(inside)
    await draft.press("End")
    await draft.press("!")
    assert.deepEqual(JSON.parse((await sourceStorage())[2]!).parts.map(
      (part: { text?: string }) => part.text ?? "[file]"
    ), ["左", "[file]", "右!"])
    // Reload before choosing a recipient or starting a handoff. No live File survives.
    await page.reload()
    await page.addScriptTag({ content: result.outputFiles[0].text })
    await page.getByRole("button", { name: "新建 Bot", exact: true }).waitFor()
    await openLocalComposer()
    await page.getByText("原件需重新选择", { exact: true }).waitFor()
    assert.equal(await authoredDraft(), "左右!")
    assert.equal(await draft.textContent(), "左右!")
    assert.equal(await draft.locator("[data-bot-attachment]").isHidden(), true)
    assert.equal(await recipients.isDisabled(), true)
    await page.evaluate(() => {
      const f = Reflect.get(window, "fixture")
      const group = { id: "local-mentioned", hostId: "local", name: "Local mentioned", memberIds: ["synthetic-bot-local"],
        version: 1, createdAt: 1, updatedAt: 1 }
      f.groups.push(group)
      f.snapshots.local = { ...f.snapshots.local, groups: [group] }
      f.groupStore.getState().edit(JSON.stringify(["local", group.id]), { text: "@甲 请看",
        mentions: [{ start: 0, end: 2, botId: group.memberIds[0], label: "甲" }] })
      Reflect.get(window, "api").file.acceptJobs = async () => {}
    })
    const chooser = page.waitForEvent("filechooser")
    await page.getByRole("button", { name: "重新选择", exact: true }).click()
    await (await chooser).setFiles(inside)
    const removeInside = page.getByLabel("移除附件 inside.txt", { exact: true })
    await removeInside.click()
    await removeInside.waitFor({ state: "detached" })
    await draft.press("ControlOrMeta+z")
    await removeInside.waitFor()
    assert.deepEqual(JSON.parse((await sourceStorage())[2]!).parts.map(
      (part: { text?: string }) => part.text ?? "[file]"
    ), ["左", "[file]", "右!"])
    await draft.press("ControlOrMeta+Shift+z")
    await removeInside.waitFor({ state: "detached" })
    await draft.press("ControlOrMeta+z")
    await removeInside.waitFor()
    await recipients.fill("Local mentioned")
    await page.getByRole("option", { name: "Local mentioned", exact: true }).click()
    await page.locator(".bot-new-chat").waitFor({ state: "detached" })
    assert.deepEqual(await page.evaluate(() => {
      const layout = JSON.parse(localStorage.getItem('bot-editor-v2:["local","local-mentioned"]')!)
      return [layout.mentions[0].botId, ...layout.parts.map((part: { type: string; text?: string }) =>
        part.type === "text" ? part.text : "[file]")]
    }), ["synthetic-bot-local", "@甲 请看\n\n左", "[file]", "右!"])
    assert.deepEqual(await sourceStorage(), [null, null, null])
    const reloadHandoff = async () => {
      await page.reload()
      await page.addScriptTag({ content: result.outputFiles[0].text })
      await page.getByRole("button", { name: "新建 Bot", exact: true }).waitFor()
      await page.evaluate(() => {
        const f = Reflect.get(window, "fixture")
        f.delayedHandoff()
        f.host("local")
      })
      await page.waitForFunction(() => !!Reflect.get(window, "fixture").batchState().forgot)
    }
    for (const target of ["group", "private"]) for (const scenario of ["quota", "cold", "late"]) {
      const cold = scenario === "cold"
      const late = scenario === "late"
      await resetFixture()
      await openLocalComposer()
      if (target === "private") {
        await recipients.fill("Synthetic")
        await page.getByRole("option", { name: "Synthetic Bot", exact: true }).first().click()
      }
      const receipt = await page.evaluate(
        ({ target, cold, late }) => {
          const f = Reflect.get(window, "fixture")
          if (cold) f.delayedHandoff(false)
          if (late) {
            f.delayedHandoff()
            const file = Reflect.get(window, "api").file
            const run = file.runJob
            file.runJob = async (...args: unknown[]) => {
              file.runJob = run
              await new Promise(resolve => { f.releaseJob = resolve })
              return run(...args)
            }
          }
          return f.seedDestination(target, !cold && !late)
        },
        { target, cold, late }
      )
      await draft.fill("NEW")
      if (cold || late) await page.locator('input[type="file"]').setInputFiles(inside)
      const commit = async () => {
        if (target === "private") return recipients.press("Enter")
        await recipients.click()
        await recipients.fill("Existing group")
        await page.getByRole("option", { name: "Existing group", exact: true }).click()
      }
      const parts = () => page.evaluate(() => Reflect.get(window, "fixture").destinationParts())
      await commit()
      if (late) {
        await page.waitForFunction(() => !!Reflect.get(window, "fixture").releaseJob)
        await draft.click()
        await draft.press("End")
        await draft.evaluate(element => {
          const data = new DataTransfer()
          data.setData("text/plain", "pasted")
          data.items.add(new File(["second"], "second.txt", { type: "text/plain" }))
          element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }))
        })
        await page.locator(".bot-new-chat").getByText("second.txt", { exact: true }).waitFor()
        await page.evaluate(() => Reflect.get(window, "fixture").releaseJob())
        await page.getByRole("alert").getByText(/附件已变化/).waitFor()
        assert.equal(await authoredDraft(), "NEWpasted")
        assert.deepEqual(await parts(), ["L", receipt, "R"])
        assert.equal(await page.evaluate(() => !!Reflect.get(window, "fixture").releaseAck), false)
        await commit()
        await page.waitForFunction(() => !!Reflect.get(window, "fixture").releaseAck)
        const batch = await page.evaluate(() => Reflect.get(window, "fixture").batchState())
        assert.equal(batch.text, "LR\n\nNEWpasted")
        assert.equal(batch.accepts, 1)
        assert.equal(batch.target.length, 3)
        assert.equal(new Set(batch.target).size, 3)
        await page.evaluate(() => Reflect.get(window, "fixture").releaseAck())
        await page.locator(".bot-new-chat").waitFor({ state: "detached" })
        continue
      }
      if (cold) {
        await page.waitForFunction(() => !!Reflect.get(window, "fixture").releaseAck)
        const before = await page.evaluate(() => Reflect.get(window, "fixture").batchState())
        assert.equal(before.text, "LR\n\nNEW")
        await reloadHandoff()
        const after = await page.evaluate(() => Reflect.get(window, "fixture").batchState())
        assert.deepEqual(after.target, [receipt])
        assert.equal(after.text, "LR")
        assert.equal(after.sourceText, "NEW")
        assert.deepEqual(after.parts, ["L", receipt, "R"])
        continue
      }
      await page.getByRole("alert").getByText(/草稿暂未保存到本机/).waitFor()
      assert.deepEqual(await parts(), ["L", receipt, "R"])
      assert.equal(await authoredDraft(), "NEW")
      await commit()
      await page.locator(".bot-new-chat").waitFor({ state: "detached" })
      assert.deepEqual(await parts(), ["L", receipt, "R\n\nNEW"])
    }
    await resetFixture()
    await page.evaluate(() => Reflect.get(window, "fixture").host("local"))
    await page.locator('[data-fixture-host="local"]').waitFor()
    await page.getByRole("button", { name: "新建 Bot", exact: true }).waitFor()
    await page.keyboard.press("Control+Shift+N")
    await page.evaluate(() => Reflect.get(window, "fixture").rejectFileHandoff())
    await stageNewRecipient("Atomic handoff", "Keep both sources", "one.txt")
    await page.locator('input[type="file"]').setInputFiles({
      name: "two.txt", mimeType: "text/plain", buffer: Buffer.from("second")
    })
    await draft.press("Enter")
    await page.getByRole("dialog").getByRole("button", { name: "创建", exact: true }).click()
    await page.getByRole("alert").getByText("synthetic handoff rejected", { exact: true }).waitFor()
    assert.deepEqual(await page.evaluate(() => {
      const f = Reflect.get(window, "fixture")
      return [f.accepted, f.cancelled.sort(), f.privateSent.length, f.threads[f.creates[0].threadId].queuedMessages.length]
    }), [[{ names: ["one.txt", "two.txt"], queued: 1 }], ["one.txt", "two.txt"], 0, 0])
    assert.equal(await page.getByRole("button", { name: "重试", exact: true }).count(), 2)
    assert.equal(await page.getByRole("button", { name: "发送新聊天消息", exact: true }).isDisabled(), true)
    for (const target of ["private", "group"]) {
      await resetFixture()
      await page.evaluate(() => Reflect.get(window, "fixture").host("local"))
      await page.locator('[data-fixture-host="local"]').waitFor()
      await page.getByRole("button", { name: "新建 Bot", exact: true }).waitFor()
      await page.keyboard.press("Control+Shift+N")
      await page.evaluate(target => Reflect.get(window, "fixture").rejectFileHandoff(target), target)
      if (target === "private") {
        await stageNewRecipient("Edited target", "handoff", "report.docx")
        await draft.press("Enter")
        await page.getByRole("dialog").getByRole("button", { name: "创建", exact: true }).click()
      } else {
        await draft.fill("handoff")
        await recipients.fill("Synthetic")
        await page.getByRole("option", { name: "Synthetic Bot", exact: true }).first().click()
        await page.locator('input[type="file"]').setInputFiles({
          name: "report.docx", mimeType: "application/octet-stream", buffer: Buffer.from("fixture")
        })
        await draft.press("Enter")
      }
      await page.getByRole("alert").getByText("synthetic handoff rejected", { exact: true }).waitFor()
      assert.deepEqual(await page.evaluate(target => {
        const f = Reflect.get(window, "fixture")
        const current = target === "group" ? f.groupStore.getState().drafts[JSON.stringify(["local", f.groups[0].id])] :
          f.threads[f.creates[0].threadId]
        return [current.text ?? current.draftInput, (current.attachments ?? current.draftAttachments).map((file: { filePath: string }) => file.filePath)]
      }, target), [target === "group" ? "later text" : "rewritten text", ["synthetic/later"]])
    }
    for (const target of ["private", "group"]) {
      for (const outcome of ["late", "accepted-reload", "unconfirmed-reload"]) {
        await resetFixture()
        await page.evaluate(confirmed => {
          const f = Reflect.get(window, "fixture")
          f.delayedHandoff(confirmed)
          f.host("local")
        }, outcome !== "unconfirmed-reload")
        await page.locator('[data-fixture-host="local"]').waitFor()
        await page.getByRole("button", { name: "新建 Bot", exact: true }).waitFor()
        await page.keyboard.press("Control+Shift+N")
        const text = "Batch " + target + " " + outcome
        if (target === "private") await stageNewRecipient("Recipient " + outcome, text, "one.docx")
        else {
          await draft.fill(text)
          await recipients.fill("Synthetic")
          await page.getByRole("option", { name: "Synthetic Bot", exact: true }).first().click()
          await page.locator('input[type="file"]').setInputFiles({
            name: "one.docx", mimeType: "application/octet-stream", buffer: Buffer.from("first")
          })
        }
        await page.locator('input[type="file"]').setInputFiles({
          name: "two.txt", mimeType: "text/plain", buffer: Buffer.from("second")
        })
        await page.getByRole("button", { name: "查看附件发送范围" }).click()
        if (target === "private")
          await page.getByRole("dialog").getByRole("button", { name: "创建", exact: true }).click()
        await page.waitForFunction(() => !!Reflect.get(window, "fixture").releaseAck)
        const before = await page.evaluate(() => Reflect.get(window, "fixture").batchState())
        const ids = before.record.items.map((item: { inputId: string }) => item.inputId)
        const tickets = before.record.items.map((item: { ticket: unknown }) => item.ticket)
        assert.equal(ids.length, 2)
        assert.equal(new Set(ids).size, 2)
        assert.deepEqual(before.target, ids)
        assert.equal(before.text, text)
        assert.deepEqual(before.labels, ["one.docx", "two.txt"])
        if (outcome === "late") {
          await page.evaluate(() => Reflect.get(window, "fixture").change("thread"))
          const otherView = page.getByRole("button", { name: "Return synthetic Bots", exact: true })
          await otherView.waitFor()
          await page.evaluate(() => {
            const f = Reflect.get(window, "fixture")
            f.store.getState().update("local", { selectedId: "synthetic-bot-local", groupId: null })
            f.releaseAck()
          })
          await page.waitForFunction(() => !Reflect.get(window, "fixture").batchState().pending)
          assert.equal(await otherView.isVisible(), true)
        } else {
          // Same filename, distinct retained input. Only the failed batch may be withdrawn.
          if (outcome === "unconfirmed-reload") await page.evaluate(() => Reflect.get(window, "fixture").appendTargetNeighbor())
          await reloadHandoff()
        }
        const after = await page.evaluate(() => Reflect.get(window, "fixture").batchState())
        assert.equal(after.accepts, 1, "the two-file batch must reach host acceptance once")
        assert.deepEqual(after.target, outcome === "unconfirmed-reload"
          ? ["input-00000000-0000-4000-8000-000000000099"] : ids)
        assert.equal(after.text, outcome === "unconfirmed-reload" ? " (later edit)" : text)
        assert.equal(after.sourceText, outcome === "unconfirmed-reload" ? text : "")
        assert.deepEqual(after.labels, outcome === "unconfirmed-reload" ? ["one.docx", "two.txt"] : [])
        assert.equal(after.pending, false)
        assert.deepEqual(after.forgot, { scope: before.record.scope, tickets })
        if (outcome !== "late") assert.deepEqual(after.query, {
          scope: before.record.scope, tickets, ids: outcome === "accepted-reload" ? tickets.map((t: {attachmentId: string}) => t.attachmentId) : []
        })
        if (outcome === "late") {
          assert.equal(after.opens, before.opens, "no recipient may be reopened after leaving")
          assert.equal(after.view.selectedId, "synthetic-bot-local")
          assert.equal(after.view.groupId, null)
        }
      }
    }
    console.log("PASS private and group batch handoff after navigation, reload with receipt, and reload without receipt")

    // Abort a native Chromium FileReader while it is actively reading for a local new-chat job.
    assert.deepEqual(await page.evaluate(() => Reflect.get(window, "fixture").nativeAbortProbe()),
      { nativeAbort: true, publishes: 0, phase: "cancelled", blocked: true })
    assert.deepEqual(errors, [])
    console.log(
      "PASS actual new-chat draft/File/host handoff; editor pending-key ownership, editable retry, failure release, different-key and ordinary-profile controls, late-cache identity isolation; immutable all-new/mixed/existing group File transfer and persistent retry"
    )
  } finally {
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
