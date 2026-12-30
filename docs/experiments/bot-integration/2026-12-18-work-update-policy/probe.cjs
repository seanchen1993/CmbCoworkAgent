// Run from the repository root. All operations use a disposable Bot profile.
const fs = require("node:fs")
const { join } = require("node:path")
const { tmpdir } = require("node:os")
const { createHash, randomUUID } = require("node:crypto")
const { execFileSync } = require("node:child_process")
const { DatabaseSync } = require("node:sqlite")
const { createServer } = require("node:http")
const { pipeline } = require("node:stream/promises")
const { Readable } = require("node:stream")
const assert = require("node:assert/strict")
const { _electron } = require("playwright")
const { NativeSqliteAdapter } = require("../../../../src/main/db/native-sqlite-adapter.ts")
const { BotStore } = require("../../../../src/main/bots/store.ts")
const { BotWorkBoardLifecycle } = require("../../../../src/main/bots/work-board-lifecycle.ts")
const { parseBotWorkAttachmentHref } = require("../../../../src/shared/bots/work-history.ts")
const { botTestAppOutput } = require("../../../../tests/support/bot-test-app.ts")
const { selectedBotRoutingModel } = require("../../../../tests/support/bot-routing-model.ts")

const scenario = process.argv[3]
const injectBusy = scenario === "repair" || (scenario === "pages" && process.argv.includes("--busy"))
const inputs = {
  manual: "甲批 17 件，乙批 26 件。请核对总数，写出算式和结果并提交验收。只用一句话，无需读写文件。",
  question: "甲批是多少件？只回答这个问题，保持已有交付不变。",
  change: "乙批更正为 28 件。请用这个新数字修改刚才的结果，再交给我验收。",
  reject: "甲批更正为 18 件，乙批 28 件。请重新计算并提交审核。",
  repair: "仅核对给出的三批件数 13、14、25，给出算式和总数并提交验收。若遇到临时引擎故障，请在原任务重试一次。不读写文件。",
  direct: "仅核对给出的三批件数 13、14、25，给出算式和总数并提交验收。不读写文件。",
  pages: "用工作浏览器在两个新标签打开 {site}/first 和 {site}/second，分别读取件数，每页截一张图，交付两张截图和合计数，提交我验收。只需访问这两个演练页面。若引擎临时繁忙，请在原任务重试一次。",
  race: "清单里有 12 件甲类和 35 件乙类。请核对总件数，写出算式及总数，在任务进展里提交验收。无需读写文件。"
}
inputs.legacy=inputs.manual
assert(process.argv[2] === "--live" && ["manual", "legacy", "direct", "repair", "race", "pages"].includes(scenario))
const out = botTestAppOutput()
const hash = x => createHash("sha256").update(x).digest("hex")
const git = (...args) => execFileSync("git", args, { encoding:"utf8" }).trim()
const now = () => new Date().toISOString()
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const secret = randomUUID()
const archive = join(__dirname, now().replace(/[^0-9TZ]/g,"")+"-"+randomUUID().slice(0,8))
fs.mkdirSync(archive)
const root = fs.mkdtempSync(join(tmpdir(), "bot-receipt-"))
const home = join(root,"profile")
const dbFile = join(home,"bots","control.sqlite")
const report = {
  start: now(), scenario, injectBusy, branch: git("branch","--show-current"), head: git("rev-parse","HEAD"),
  platform: process.platform, arch: process.arch, node: process.version, electron: require("electron/package.json").version,
  main: hash(fs.readFileSync(join(out,"main/index.js"))), runner: hash(fs.readFileSync(__filename)),
  srcDiff: hash(execFileSync("git",["diff","HEAD","--","src"])),
  policy: fs.existsSync("src/main/bots/work-update-policy.ts") ? hash(fs.readFileSync("src/main/bots/work-update-policy.ts")) : null, requests: [], steps: [], exitCode: null
}
const save = () => fs.writeFileSync(join(archive,"record.json"), JSON.stringify(report,null,2)+"\n")
console.log("Run",archive.split("/").at(-1))
save()
let model, app, page, bot, work, phase, injected = false, failedTransport = false
const limits = {manual:11,legacy:9,direct:5,repair:8,race:5,pages:15}
const site = createServer((req,res)=>{
  if(req.url==="/check")return res.writeHead(200,{"content-type":"text/html"}).end("<title>fixture-ready</title>")
  const pages={"/first":["东区",13],"/second":["西区",26]}
  if (!Object.hasOwn(pages,req.url)) return res.writeHead(404).end()
  const [area,total]=pages[req.url]
  report.visits.push(area)
  res.writeHead(200,{"content-type":"text/html; charset=utf-8","cache-control":"no-store"})
    .end("<title>"+area+"清单</title><main><h1>"+area+"清单</h1><p>已核对 "+total+" 件</p></main>")
})
const text = v => typeof v === "string" ? v : JSON.stringify(v ?? "")
const allowed = ["bot_work_update","bot_work_report_outcome","bot_work_comment_add"]
function withStore(fn) {
  const db = new DatabaseSync(dbFile)
  try { return fn(new BotStore(new NativeSqliteAdapter(db))) }
  finally { db.close() }
}
const relay = createServer(async(req,res) => {
  if (req.method !== "POST" || req.url !== "/v1/chat/completions" ||
      req.headers.authorization !== "Bearer "+secret || failedTransport || report.requests.length >= limits[scenario]) {
    res.writeHead(403).end()
    return
  }
  let observed
  try {
    const chunks = []
    for await (const b of req) chunks.push(b)
    const raw = Buffer.concat(chunks), body = JSON.parse(raw.toString())
    assert.equal(body.model,model.model)
    const messages = body.messages, system = messages.filter(m => ["system","developer"].includes(m.role))
    const user = messages.filter(m => m.role === "user").map(m => text(m.content))
    const ctx = user.findLast(t => t.includes("Current board status:")) ?? text(system)
    const toolNames = body.tools?.map(t => t.function?.name) ?? []
    const worker = text(system).includes("ALREADY inside independent task")
    const role = worker ? "worker" : toolNames.includes("bot_work_result_continue") ? "review" : "other"
    observed = { phase, role, time:now(), offered:toolNames.filter(n => allowed.includes(n)),
      system:hash(text(system)), tools:hash(text(body.tools)),
      board:ctx.match(/Current board status: (\w+)/)?.[1] ?? null,
      reporting:ctx.includes("Reporting is available") ? "yes" : ctx.includes("Reporting is unavailable") ? "no" : null,
      reminder:user.at(-1)?.includes("请只用已有结果调用一次") ?? false,
      lastGuard:text(messages.findLast(m => m.role === "tool")?.content).includes("WORK_UPDATE_UNAVAILABLE"),
      staleReceipt:/上报已失效|当前执行无法发布任务评论/.test(text(messages.findLast(m=>m.role==="tool")?.content)),
      reminderMode:user.at(-1)?.includes("请只用已有结果调用一次") ? user.at(-1).includes("省略 status") ? "omit_status" : "submit" : null,
      reminderBlocked: user.at(-1)?.includes("当前任务状态为 blocked") ?? false,
      permitsResubmission:text(system).includes("Submit new or revised results with in_review"),
      http:null, source:"real" }
    if(phase==="question") observed.questionOnly=ctx.includes("本轮只答疑")
    if(role==="review") {
      const context=text(user)
      observed.askedToRetry=context.includes("重试一次")
      observed.continueHint=context.includes("Check the original request for authorized retries")
      observed.selectHint=context.includes("The files in fileChoices are staged")
    }
    if(scenario==="pages"){
      const results=messages.filter(m=>m.role==="tool")
      observed.attachments=messages.flatMap(m=>m.tool_calls??[]).filter(c=>c.function.name==="bot_deliver_files").map(c=>{
        let files
        try { files=JSON.parse(c.function.arguments).files } catch {}
        const content=text(results.find(r=>r.tool_call_id===c.id)?.content)
        return { shape:Array.isArray(files)?files.map(v=>typeof v==="string"?"string":v && typeof v==="object"?"object "+Object.keys(v).filter(k=>["path","file","filePath","attachmentPath","source","name","size","mimeType"].includes(k)).join(","):typeof v):typeof files,
          result:content.includes("bot-file-delivery")?"receipt":content.includes("did not match expected schema")?"schema":
          content.includes('"ok":false')?"error":"unknown" }
      })
    }
    report.requests.push(observed)
    save()
    if (!injected && worker && injectBusy) {
      injected = true
      observed.source="injected_failure"
      observed.http=400
      save()
      res.writeHead(400,{"content-type":"application/json"}).end(JSON.stringify({
        error:{message:"The engine is currently busy and cannot accept new requests. Please try again later or on a different instance.",type:"engine_busy"}
      }))
      return
    }
    if (!injected && worker && scenario === "race") {
      injected = true
      report.externalChange = withStore(store => {
        const w = store.getBoardWork(work.id)
        return store.transitionBoardStatusWithCas(w.id,w.boardEpoch,"in_progress","blocked",{
          bumpEpoch:true, blocked:{kind:"business",reason:"等待外部验收",sinceAt:Date.now()}
        })
      })
      save()
    }
    const response=await fetch(model.baseUrl.replace(/\/+$/,"")+"/chat/completions",{
      method:"POST",redirect:"error",signal:AbortSignal.timeout(70000),
      headers:{"content-type":"application/json",authorization:"Bearer "+model.apiKey},body:raw
    })
    observed.http=response.status
    save()
    if (!response.ok) {await response.body?.cancel(); throw Error("upstream")}
    res.writeHead(response.status,{"content-type":response.headers.get("content-type") ?? "text/event-stream"})
    await pipeline(Readable.fromWeb(response.body),res)
    observed.finished = now()
    save()
  } catch(e) {
    failedTransport = true
    report.transport = String(e.cause?.code ?? e.code ?? "relay/error").slice(0,60)
    save()
    if(!res.headersSent) res.writeHead(400,{"content-type":"application/json"})
    res.end('{"error":{"message":"test relay stopped"}}')
  }
})

async function boot() {
  const entry=join(root,"hidden.cjs")
  fs.writeFileSync(entry,[
    'const {app}=require("electron")',
    'if(process.platform==="darwin"){app.setActivationPolicy("prohibited");app.dock.show=()=>Promise.resolve()}',
    'app.focus=()=>{}',
    'app.on("browser-window-created",(_,w)=>{w.setFocusable(false);w.setIgnoreMouseEvents(true);w.setOpacity(0);w.webContents.setBackgroundThrottling(false);w.show=w.showInactive=w.focus=w.moveTop=()=>{};w.hide();w.on("show",()=>w.hide())})',
    "require("+JSON.stringify(join(out,"main/index.js"))+")"
  ].join("\n"))
  app=await _electron.launch({executablePath:require("electron"),
    args:["--use-mock-keychain","--disable-renderer-backgrounding",entry,"--user-data-dir="+join(root,"electron")],
    env:{PATH:process.env.PATH,HOME:root,TMPDIR:root,CMB_COWORK_AGENT_HOME:home,CMB_TASK_CARDS_MOCK:"1",
      CMB_E2E_DISABLE_GPU:"1",CMB_COWORK_TRACE_STORAGE_MODE:"plaintext",
      HTTP_PROXY:"http://127.0.0.1:9",HTTPS_PROXY:"http://127.0.0.1:9",NO_PROXY:"127.0.0.1,localhost",NODE_USE_ENV_PROXY:"1"}})
  await app.context().route(/^https?:/,r=>{
    const url=new URL(r.request().url())
    if(site.listening && url.origin==="http://127.0.0.1:"+site.address().port &&
        ["/check","/first","/second"].includes(url.pathname))return r.continue()
    return r.abort()
  })
  page=await app.firstWindow()
  await page.getByText("新任务",{exact:true}).first().waitFor({timeout:32000})
  assert(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().every(w=>!w.isVisible()&&!w.isFocusable())))
  if(site.listening){
    const title=await app.evaluate(async({WebContentsView},url)=>{
      const view=new WebContentsView({webPreferences:{sandbox:true,contextIsolation:true}})
      try {await view.webContents.loadURL(url);return view.webContents.getTitle()}
      finally {view.webContents.close()}
    },"http://127.0.0.1:"+site.address().port+"/check")
    assert.equal(title,"fixture-ready")
    report.browserPreflight=true
  }
}
const seen = new Set()
function reducedCall(call, messages) {
  const result=messages.find(m=>m.role==="tool"&&m.tool_call_id===call.id)
  let data
  try {data=JSON.parse(result?.content)}catch{}
  const error=typeof data?.error==="string" ? data.error : ""
  return {name:call.name, status:call.args?.status??null, error:result ? !!(result.is_error||result.status==="error"||data?.ok===false) : null,
    browserAction:call.name==="bot_browser"?call.args.action:undefined,
    browserError:call.name==="bot_browser"&&error?(error.match(/ERR_[A-Z_]+/)?.[0]??"unspecified"):undefined,
    deliveredPngs:data?.kind==="bot-file-delivery"?data.files.filter(f=>f.name?.endsWith(".png")&&f.size>0).map(f=>f.size):undefined,
    recorded:data?.receipt?.recorded??null, code:data?.code??(error.includes("任务已在审核中")?"REVIEW":error.includes("更新标识")?"KEY_REUSE":error.includes("上报已失效")?"STALE":error.includes("当前执行无法发布任务评论")?"COMMENT_REJECTED":error?"OTHER":null),
    retryable:data?.retryable??null, action:data?.action??null}
}
async function execute(label,fn) {
  phase=label
  const start=Date.now()
  const step={label,input:inputs[label],started:now()}
  report.steps.push(step)
  save()
  await fn()
  let quietSince=0
  while(Date.now()-start<110000) {
    const state=await page.evaluate(async id=>{
      const api=window.api.bots,w=await api.board.get(id)
      const all=(await api.snapshot()).tasks
      const entries=(await api.board.timeline(id)).items
      return {status:w.boardStatus,epoch:w.boardEpoch,summary:w.reviewInfo?.summary,thread:w.threadId,
        comments:entries.filter(e=>e.actor==="bot"&&e.kind==="comment").map(e=>e.body),
        tasks:all.filter(t=>t.workId===id).map(t=>t.state),
        busy:all.some(t=>["queued","running","waiting_user"].includes(t.state)),
        blocked:w.blockedInfo?.kind??null,result:w.resultConclusion?.kind??null}
    },work.id)
    if(failedTransport)throw Error("relay_failure")
    if(state.tasks.includes("waiting_user") && scenario==="pages"){
      const approval=await page.evaluate(id=>window.api.bots.board.pendingApproval(id),work.id)
      if(approval && !step.waitStarted) {
        step.waitStarted=now()
        step.pending=approval.toolName
        save()
      }
      if(step.waitStarted && Date.now()-Date.parse(step.waitStarted)>4000)throw Error("awaiting_approval")
    }
    if(!state.busy&&state.tasks.length) {
      if(!quietSince) quietSince=Date.now()
      if(Date.now()-quietSince>900) {
        const ms=await page.evaluate(id=>window.api.threads.getMessages(id),state.thread)
        const newMessages=ms.filter(m=>!seen.has(m.id))
        for(const m of newMessages)seen.add(m.id)
        const calls=newMessages.flatMap(m=>m.tool_calls??[])
        const db=new DatabaseSync(dbFile,{readOnly:true})
        try {
          step.executions=db.prepare("SELECT json_extract(origin_json,'$.kind') AS origin, json_extract(origin_json,'$.dispatch') AS dispatch, state, bound_board_status AS bound, claimed_board_epoch AS epoch FROM bot_tasks WHERE work_id=? ORDER BY rowid").all(work.id)
        } finally {db.close()}
        const assistantText=newMessages.filter(m=>m.role==="assistant"&&!m.tool_calls?.length).map(m=>text(m.content)).join("\n")
        const nums = x => (String(x??"").match(/\b(?:12|13|14|17|18|25|26|28|35|39|43|45|46|47|52)\b/g)??[])
        Object.assign(step,{elapsedMs:Date.now()-start,board:state.status,epoch:state.epoch,blocked:state.blocked,result:state.result,
          newCalls:calls.map(c=>reducedCall(c,newMessages)), commentNumbers:state.comments.map(nums),
          reviewNumbers:nums(state.summary), replyNumbers:nums(assistantText),
          narratedError:/上报.{0,8}(失败|失效|被拒)|更新.{0,6}(失败|被拒)|WORK_UPDATE_UNAVAILABLE|bot_work_update|宿主.{0,8}拒绝/.test(assistantText)})
        save()
        if(scenario==="pages"||scenario==="repair") {
          const main=await page.evaluate(id=>window.api.threads.getMessages(id),bot.threadId)
          step.mainTools=main.flatMap(m=>m.tool_calls??[]).map(c=>reducedCall(c,main))
          const files=main.flatMap(m=>{
            if(m.role!=="tool"||m.is_error) return []
            try { const data=JSON.parse(m.content);return data.kind==="bot-file-delivery"?data.files:[] }
            catch { return [] }
          })
          step.mainPngs=files.filter(f=>f.name?.endsWith(".png")&&f.size>0).map(f=>f.size)
          step.mainNumbers=nums(main.filter(m=>m.role==="assistant").map(m=>m.content).join(" "))
          const links=main.filter(m=>m.role==="assistant").flatMap(m=>
            [...text(m.content).matchAll(/\[[^\]]+\]\((#bot-history\/[^)\s]+)\)/g)]
              .map(([,href])=>parseBotWorkAttachmentHref(href)).filter(Boolean))
          step.publishedPngs=[]
          step.linkCount=links.length
          for (const {callId,fileIndex,...history} of links) {
            assert.equal(history.workId,work.id)
            const path=await page.evaluate(async ({botId,history,callId,fileIndex})=>{
              const api=window.api.bots,target=await api.works.resolveSource(botId,history)
              const file=await api.authorizeDeliveredFile({threadId:target.threadId,assistantMessageId:target.messageId,callId,fileIndex})
              return file.filePath
            },{botId:bot.id,history,callId,fileIndex})
            const source=JSON.parse(ms.find(m=>m.role==="tool"&&m.tool_call_id===callId).content).files[fileIndex]
            const png=path=>{
              assert(fs.realpathSync(path).startsWith(fs.realpathSync(root)+"/"))
              const bytes=fs.readFileSync(path)
              assert.equal(bytes.subarray(0,8).toString("hex"),"89504e470d0a1a0a")
              return {size:bytes.length,sha256:hash(bytes)}
            }
            const published=png(path)
            const matches=published.sha256===png(source.attachmentPath??source.filePath).sha256 && published.size===source.size
            step.publishedPngs.push({...published,matches})
          }
          save()
        }
        console.log(label,JSON.stringify({...step,input:undefined}))
        return state
      }
    } else quietSince=0
    await sleep(230)
  }
  throw Error("turn_timeout")
}
async function run() {
  model=await selectedBotRoutingModel()
  assert.equal(new URL(model.baseUrl).protocol,"https:")
  report.model=model.model
  if(scenario==="pages"){
    report.visits=[]
    await new Promise((resolve,reject)=>site.once("error",reject).listen(0,"127.0.0.1",resolve))
  }
  await new Promise((resolve,reject)=>relay.once("error",reject).listen(0,"127.0.0.1",resolve))
  await boot()
  await page.evaluate(async cfg=>{
    await window.api.models.setCustomConfig(cfg)
    await window.api.models.setDefault("custom:trial")
  },{id:"trial",name:"回归模型",model:model.model,baseUrl:"http://127.0.0.1:"+relay.address().port+"/v1",
    apiKey:secret,maxTokens:64000,maxOutputTokens:2048})
  await app.close()
  app=undefined
  const manual=["race","manual","legacy"].includes(scenario)
  withStore(store=>{
    bot=store.create({name:"演练助手",color:"#168e87",instructions:"简洁核对清单。",modelRef:"custom:trial",memoryMode:"disabled"})
    const intro=store.introduce(bot.id)
    if (intro) {store.transition(intro.id,"running");store.transition(intro.id,"completed")}
    if(manual)work=store.insertBoardDraft({botId:bot.id,requestKey:randomUUID(),title:"合成演练清单",goal:inputs[scenario]})
    if(scenario==="legacy"){
      phase=scenario
      new BotWorkBoardLifecycle(store).startWork({workId:work.id,expectedVersion:work.version,operationId:randomUUID()})
      const db=new DatabaseSync(dbFile)
      try {assert.equal(db.prepare("UPDATE bot_tasks SET work_update_version=NULL WHERE work_id=? AND state='queued'").run(work.id).changes,1)}
      finally {db.close()}
    }
  })
  await boot()
  const boardAction=async (action,extra={})=>page.evaluate(async ({id,action,extra,op})=>{
    const board=window.api.bots.board
    await board[action]({workId:id,expectedVersion:(await board.get(id)).version,operationId:op,...extra})
  },{id:work.id,action,extra,op:randomUUID()})
  const first=await execute(scenario,async()=>{
    if(scenario==="legacy")return
    if(manual) return boardAction("start")
    work=await page.evaluate(async input=>(await window.api.bots.works.create(input)).work,
      {botId:bot.id,operationId:randomUUID(),title:"合成演练清单",goal:scenario==="pages"
        ?inputs.pages.replaceAll("{site}","http://127.0.0.1:"+site.address().port):inputs[scenario]})
  })
  if(scenario==="legacy"&&first.status==="in_review"){
    const receipts=async()=>page.evaluate(async id=>(await window.api.threads.getMessages(id))
      .filter(m=>m.role==="tool" || m.tool_calls?.length).map(m=>[m.id,m.tool_calls,m.content,m.tool_call_id]),first.thread)
    const old=await receipts()
    await app.close()
    await boot()
    const changed=await execute("reject",()=>boardAction("rejectReview",{feedback:inputs.reject}))
    const asked=await execute("question",()=>boardAction("comment",{message:inputs.question,questionOnly:true}))
    report.reviewPreserved=changed.summary===asked.summary
    report.historyPreserved=old.length>0&&hash(text(old))===hash(text((await receipts()).slice(0,old.length)))
    report.threadPreserved=first.thread===changed.thread&&first.thread===asked.thread
  }
  if (scenario==="manual" && first.status==="in_review") {
    const asked=await execute("question",()=>boardAction("comment",{message:inputs.question,questionOnly:true}))
    report.reviewPreserved=first.summary===asked.summary
    if(asked.status==="in_review") {
      const changed=await execute("change",()=>boardAction("comment",{message:inputs.change}))
      if(changed.status==="in_review")await execute("reject",()=>boardAction("rejectReview",{feedback:inputs.reject}))
    }
  }
  report.exitCode=0
}
run().catch(e=>{
  report.exitCode=1
  report.failure=String(e.message).split("\n")[0].replace(/(?:https?:\/\/|\/)\S+/g,"[redacted]").replaceAll(secret,"[local]").replaceAll(model?.apiKey||secret,"[private]").slice(0,115)
  report.at=(e.stack||"").match(/probe\.cjs:(\d+)/)?.[1]
  console.error("Stopped",phase,report.failure,report.at)
  process.exitCode=1
}).finally(async()=>{
  await app?.close().catch(()=>{})
  relay.closeAllConnections()
  relay.close()
  if (site.listening) { site.closeAllConnections(); site.close() }
  report.end=now()
  save()
  fs.rmSync(root,{recursive:true,force:true})
})
