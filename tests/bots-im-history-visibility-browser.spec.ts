/** Exercise the real IM history component/effect in React, with a paginated IPC substitute. */
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { createServer } from "node:http"
import { resolve } from "node:path"
import { build } from "esbuild"
import { chromium } from "playwright"

interface LibraryTest {
  library(): void
  show(mode: string): void
  emit(state: string): void
  posts: { source: { fileId?: string } }[]
  saved: unknown[]
  retries: unknown[]
}

async function main() {
  const bundle = await build({
    stdin: {
      resolveDir: resolve("."),
      loader: "tsx",
      contents: `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {BotImConversation,BotImConversationDetails} from './src/renderer/src/components/bots/BotImConversation';
import {BotDeliveredFiles} from './src/renderer/src/components/bots/BotDeliveredFile';
import {useBotViewStore} from './src/renderer/src/components/bots/view-store';
const root=createRoot(document.getElementById('root'));
const state=window.fixture={revision:0,hidden:false,calls:[],oldState:'completed',hold:false,release:null};
Object.defineProperty(document,'hidden',{configurable:true,get:()=>state.hidden});
const entry=(id,createdAt,status)=>({id,createdAt,kind:'user',text:id,state:status});
const client={hostId:'local',im:{conversationHistory:async (_bot,_conversation,before)=>{
 state.calls.push(before??'latest');
 if(state.hold){state.hold=false;await new Promise(done=>state.release=done)}
 return before==='older'?{items:[entry('old',1,state.oldState)],before:'oldest'}:
   {items:[entry('new',2,'completed')],before:'older'};
}}};
const conversation={id:'im-fixture',botId:'bot',threadId:'im-thread',title:'Fixture',state:'active',connected:true,activity:{unread:false,preview:''}};
const bot={id:'bot',name:'Bot',color:'#ea2845',shape:'circle'};
state.render=()=>root.render(<BotImConversation conversation={conversation} bot={bot} client={client} revision={state.revision} detailOpen={false} onDetails={()=>{}} onManage={()=>{}} onMain={()=>{}} onWork={()=>{}}/>);
state.bump=()=>{state.revision++;state.render()};
state.visibility=hidden=>{state.hidden=hidden;document.dispatchEvent(new Event('visibilitychange'))};
state.details=value=>useBotViewStore.getState().update('local',{showExecutionDetails:value});
state.unmount=()=>root.unmount();
state.library=()=>{
  const filesRoot=createRoot(document.getElementById('root'))
  const listeners=new Set(), file={filePath:'/group/测试文档.md',attachmentPath:'/group/.bot-deliveries/a/测试文档.md',name:'测试文档.md',size:331};
  const target={...conversation,title:'小N协作群',bindingVersion:3,contextMode:'independent'};
  state.posts=[];state.scans=[];state.saved=[];state.receipts=[];state.retries=[];
  let step=0;
  const paths=['/测试文档.md','/资料/阶段记录.txt','/资料/需求评审记录.md'];
  state.emit=delivery=>{state.receipts=[{id:'receipt',file,state:delivery,progress:45}];listeners.forEach(f=>f())};
  const local={hostId:'local',cancelFileList:async()=>{},subscribe(fn){listeners.add(fn);return()=>listeners.delete(fn)},im:{
    listGroupFiles:async(scope,cursor)=>{
      state.scans.push([scope,cursor]);
      if(!cursor)step=0;
      return {files:[{path:paths[step++],is_dir:false,size:331,modified_at:new Date().toISOString()}],
        cursor:step<paths.length?'next':null}
    },
    fileStatuses:async()=>state.receipts,groupFileStatuses:async()=>state.receipts,
    retryFile:async(...args)=>{state.retries.push(args);state.emit("pending")},
    exportFile:async(...args)=>state.saved.push(args),
    importGroupFiles:async()=>[],exportGroupFile:async(scope,path)=>state.saved.push([scope,path]),
    previewGroupFile:async(scope,path)=>({filePath:path,grant:'group-grant'}),
    sendGroupFile:async(scope,source)=>{
      state.posts.push({scope,source});state.emit('pending');return state.receipts[0]
    }
  }};
  state.show=(mode='independent')=>{
    const group={...target,contextMode:mode};
    filesRoot.render(<main data-testid="files" className="bots-workspace" style={{display:'flex',alignItems:'start',gap:32,padding:20}}>
      <div style={{width:330,maxWidth:'100%'}}><BotDeliveredFiles client={local} files={[file]} callId="call"
        imConversationId={group.id} botId={bot.id} imGroup={group} threadId={group.threadId} groupMessageId="assistant" /></div>
      <aside className="bot-details" style={{width:302}}><div className="bot-details-content">
        <BotImConversationDetails conversation={group} bot={{...bot,threadId:'private'}} client={local}
          controller={{priority:[],items:[]}} selectedWork={null} memoryGroupLabels={new Map()} /></div></aside>
    </main>);
  };
  state.show()
};
state.render();`
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    jsx: "automatic",
    alias: { "@": resolve("src/renderer/src") },
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [
      {
        name: "unrelated-surfaces",
        setup(build) {
          build.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "css" }))
          build.onResolve(
            {
              filter:
                /(?:BotAvatar|BotWorkPanel|BotBrowserPanel|BotSchedulePanel|BotMemoryPanel|BotConversationTools|BotMessageFilePreview|BotExecutionDetailsToggle|use-bot-read-state|ChatContainer|thread-context)$/
            },
            (args) => ({ path: args.path, namespace: "fixture" })
          )
          build.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
            resolveDir: resolve("."),
            loader: "tsx",
            contents: `
export const BotAvatar=()=>null, BotWorkPanel=()=>null, BotBrowserPanel=()=>null, BotSchedulePanel=()=>null,
BotMemoryPanel=()=>null,BotMessageFilePreview=()=>null,BotExecutionDetailsToggle=()=>null,ChatContainer=()=>null;
export const BotFileDeliveryPreview=({request,clear})=><button onClick={clear}>预览 {request.filePath}</button>;
const ctx={getThreadState:()=>({messages:[]}),initializeThread:()=>{}};
export const useThreadContext=()=>ctx;
export const BotConversationTools=({children})=>children; export const useBotReadState=()=>{}; export const useThreadStateSelector=()=>true;`
          }))
        }
      }
    ],
    outdir: "/virtual"
  })
  const script = bundle.outputFiles.find((file) => file.path.endsWith(".js"))!.text
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", req.url === "/entry.js" ? "text/javascript" : "text/html")
    res.end(
      req.url === "/entry.js"
        ? script
        : '<meta charset="utf-8"><div id="root"></div><script type="module" src="/entry.js"></script>'
    )
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  const address = server.address()
  assert(address && typeof address !== "string")
  const browser = await chromium.launch({
    headless: true,
    ...(existsSync(chromium.executablePath()) ? {} : { channel: "chrome" })
  })
  try {
    const page = await browser.newPage()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    const settle = () =>
      page.evaluate(
        () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
      )
    const count = () => page.evaluate(() => (window as any).fixture.calls.length)
    await page.goto(`http://127.0.0.1:${address.port}`)
    await page.locator('[data-im-message="new"]').waitFor()
    await page.getByRole("button", { name: "查看更早消息" }).click()
    await page.locator('[data-im-message="old"]').waitFor()
    assert.equal(await count(), 2)
    await page.evaluate(() => (window as any).fixture.visibility(true))
    await settle()
    for (let i = 0; i < 5; i++) {
      await page.evaluate(() => (window as any).fixture.bump())
      await settle()
    }
    assert.equal(await count(), 2, "hidden revisions must not read history")
    await page.evaluate(() => {
      const s = (window as any).fixture
      s.oldState = "cancelled"
      s.visibility(false)
    })
    await page.waitForFunction(() =>
      document.querySelector('[data-im-message="old"]')?.textContent?.includes("已停止")
    )
    assert.equal(await count(), 4, "return refreshes latest and already loaded mutable history")
    assert.equal(
      await page.getByRole("button", { name: "查看更早消息" }).count(),
      1,
      "cursor survives hiding"
    )
    await page.evaluate(() => (window as any).fixture.details(true))
    await settle()
    const beforeDetails = await count()
    await page.evaluate(() => (window as any).fixture.bump())
    await settle()
    assert.equal(await count(), beforeDetails, "execution view must not refresh hidden transcript")
    await page.evaluate(() => (window as any).fixture.details(false))
    await page.waitForFunction((n) => (window as any).fixture.calls.length === n + 2, beforeDetails)
    // An in-flight page may finish after hiding; it must not continue scanning older pages.
    await page.evaluate(() => {
      const s = (window as any).fixture
      s.hold = true
      s.release = null
      s.bump()
    })
    await page.waitForFunction(() => typeof (window as any).fixture.release === "function")
    const pendingCount = await count()
    await page.evaluate(() => {
      const s = (window as any).fixture
      s.visibility(true)
      s.release()
    })
    await settle()
    assert.equal(await count(), pendingCount, "hide invalidates pending pagination")
    await page.evaluate(() => (window as any).fixture.visibility(false))
    await page.waitForFunction((n) => (window as any).fixture.calls.length === n + 2, pendingCount)
    await page.evaluate(() => {
      const s = (window as any).fixture
      s.hold = true
      s.release = null
      s.bump()
    })
    await page.waitForFunction(() => typeof (window as any).fixture.release === "function")
    const unmountCount = await count()
    await page.evaluate(() => {
      const s = (window as any).fixture
      s.unmount()
      s.release()
      s.visibility(true)
      s.visibility(false)
    })
    await settle()
    assert.equal(await count(), unmountCount, "unmount removes listener and stops pagination")
    await page.evaluate(() => (window as unknown as {fixture: LibraryTest}).fixture.library())
    await page.getByRole("tab", { name: "资料库" }).click()
    const library = page.getByRole("region", { name: "工作资料" })
    const card = page.getByRole("group", { name: "工作成果：测试文档.md" })
    const menu = page.locator('[data-bot-popup][data-slot="popover-content"]')
    const cardActions = card.getByRole("button", { name: "测试文档.md的操作" })
    const libraryActions = library.getByRole("button", { name: /测试文档\.md的操作/ })
    const reportActions = library.getByRole("button", { name: /评审记录\.md的操作/ })
    const saveAction = menu.getByRole("button", { name: "保存到本机" })
    const sendAction = menu.getByRole("button", { name: "发送到群" })
    const retryAction = menu.getByRole("button", { name: "重试发送" })
    await card.getByText("仅在 App").waitFor()
    await libraryActions.waitFor()
    assert.equal(await card.getByRole("button").count(), 2)
    assert.equal(await library.locator(".bot-file-row button").count(), 2)
    await libraryActions.click()
    await sendAction.waitFor()
    assert.equal(await menu.getByRole("button", { name: "分享给 Bot" }).count(), 0)
    await saveAction.click()
    await menu.waitFor({ state: "detached" })
    await cardActions.press("Enter")
    await sendAction.waitFor()
    await page.keyboard.press("Escape")
    await menu.waitFor({ state: "detached" })
    await cardActions.click()
    await saveAction.click()
    await menu.waitFor({ state: "detached" })
    await library.getByText("测试文档.md", {exact:true}).click()
    await page.getByRole("button", { name: "预览 测试文档.md" }).click()
    await library.getByRole("button", { name: "下一页" }).click()
    await library.getByText("阶段记录.txt").waitFor()
    await library.getByRole("button", { name: "下一页" }).click()
    await library.getByText("需求评审记录.md").waitFor()
    await library.getByRole("searchbox").fill("不存在的文件")
    await library.getByText("未找到匹配的文件").waitFor()
    await library.getByRole("searchbox").fill("评审")
    await library.getByText("需求评审记录.md").waitFor()
    await reportActions.click()
    await sendAction.click()
    const dialog = page.getByRole("dialog", { name: "发送到群" })
    await menu.waitFor({ state: "detached" })
    await dialog.getByText("小N协作群").waitFor()
    await dialog.getByText("取消").click()
    assert.equal(await page.evaluate(() => (window as unknown as {fixture: LibraryTest}).fixture.posts.length), 0)
    await cardActions.click()
    await sendAction.click()
    await menu.waitFor({ state: "detached" })
    await dialog.getByRole("button", {name:"发送到群"}).click()
    await card.getByText("等待发送到招乎").waitFor()
    await page.evaluate(() => (window as unknown as {fixture: LibraryTest}).fixture.emit("sending"))
    await card.getByText("上传中 45%").waitFor()
    await page.evaluate(() => (window as unknown as {fixture: LibraryTest}).fixture.emit("accepted"))
    await card.getByText("网关已接收").waitFor()
    await page.evaluate(() => (window as unknown as {fixture: LibraryTest}).fixture.emit("sent"))
    await card.getByText("已送达招乎").waitFor()
    const assertSaveOnly = async () => {
      await cardActions.click()
      await saveAction.waitFor()
      assert.equal(await menu.getByRole("button").count(), 1)
      await page.keyboard.press("Escape")
      await menu.waitFor({ state: "detached" })
    }
    await assertSaveOnly()
    await page.evaluate(() => (window as unknown as {fixture: LibraryTest}).fixture.emit("unknown"))
    await card.getByText(/送达待核对/).waitFor()
    await assertSaveOnly()
    await page.evaluate(() => (window as unknown as {fixture: LibraryTest}).fixture.emit("failed"))
    await card.getByText("发送失败").waitFor()
    await cardActions.click()
    await retryAction.waitFor()
    assert.equal(await sendAction.count(), 0)
    await retryAction.click()
    await menu.waitFor({ state: "detached" })
    await card.getByText("等待发送到招乎").waitFor()
    assert.deepEqual(await page.evaluate(() => (window as unknown as {fixture: LibraryTest}).fixture.retries),
      [["bot", "receipt", "im-fixture"]])
    const scope = {botId:"bot",bindingId:"im-fixture",bindingVersion:3,threadId:"im-thread"}
    assert.deepEqual(await page.evaluate(() => (window as unknown as {fixture: LibraryTest}).fixture.posts),[
      {scope,source:{kind:"delivery",assistantMessageId:"assistant",callId:"call",fileIndex:0}}
    ])
    assert.deepEqual(await page.evaluate(() => (window as unknown as {fixture: LibraryTest}).fixture.saved),[
      [scope,"测试文档.md"], ["bot", "im-fixture", "/group/.bot-deliveries/a/测试文档.md", undefined, "测试文档.md"]
    ])
    await reportActions.click()
    await sendAction.click()
    await dialog.getByRole("button", {name:"发送到群"}).click()
    await dialog.getByText("等待发送到招乎").waitFor()
    await dialog.getByRole("button", {name:"关闭",exact:true}).first().click()
    assert.equal(await page.evaluate(() => (window as unknown as {fixture: LibraryTest}).fixture.posts[1].source.fileId),"资料/需求评审记录.md")
    await page.evaluate(() => (window as unknown as {fixture: LibraryTest}).fixture.show("connect_current"))
    await page.getByRole("tab",{name:"资料库"}).waitFor({state:"detached"})
    assert.equal(await library.count(),0)
    assert.deepEqual(errors, [])
    console.log(
      "PASS: IM history visibility and pagination, group file menus, save, preview, confirmation, status and scoped retry"
    )
  } finally {
    await browser.close()
    await new Promise<void>((done) => server.close(() => done()))
  }
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
