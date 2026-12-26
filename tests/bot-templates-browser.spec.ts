/** Exercise the shipping dialogs with a synthetic host and a background browser. */
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { compile } from "@tailwindcss/node"
import { Scanner } from "@tailwindcss/oxide"
import { build } from "esbuild"
import { chromium, type Page } from "playwright"

async function checkShareLayout(page: Page) {
  const dialog = page.getByRole("dialog")
  const tabs = dialog.getByRole("tablist")
  const search = dialog.getByRole("searchbox")
  const submit = dialog.getByRole("button", { name: "查看分享内容" })
  const bounds = () => Promise.all([dialog, tabs, search, submit].map((el) => el.boundingBox()))
  const original = await bounds()
  const footer = original[3]!
  assert.ok(footer.y >= 0 && footer.y + footer.height <= page.viewportSize()!.height)
  await search.fill("无匹配的文件或技能")
  await dialog.getByText("没有找到匹配的技能").waitFor()
  assert.deepEqual(await bounds(), original)
  await search.fill("")
  await tabs.getByRole("tab", { name: /技能/ }).focus()
  for (const name of ["例行任务", "资料", "记忆", "连接应用", "技能"]) {
    await page.keyboard.press("ArrowRight")
    await tabs.getByRole("tab", { name: new RegExp(name), selected: true }).waitFor()
    assert.deepEqual(await bounds(), original, name)
    if (name === "例行任务" && process.env.BOT_MARKET_SCREENSHOT_DIR) {
      await dialog.screenshot({
        path:
          process.env.BOT_MARKET_SCREENSHOT_DIR + "/routine-" + page.viewportSize()!.width + ".png"
      })
    }
  }
}

async function checkInstallPreview(page: Page) {
  const duties = page.locator("summary").filter({ hasText: "Bot 职责" })
  const memories = page.locator("summary").filter({ hasText: "随附记忆" })
  const dutiesBody = page.getByRole("region", { name: "职责正文" })
  const memoryBody = page.getByRole("region", { name: "记忆内容" })
  const materials = page.getByRole("region", { name: /随附资料/ })
  const search = materials.getByRole("searchbox")
  const next = materials.getByRole("button", { name: "下一页" })
  assert.equal(await dutiesBody.isVisible(), false)
  await duties.press("Enter")
  await memories.press("Space")
  assert.ok((await dutiesBody.isVisible()) && (await memoryBody.isVisible()))
  assert.equal(await materials.getByRole("listitem").count(), 6)
  await next.click()
  await materials.getByText("显示 7–12 份").waitFor()
  await search.fill("release")
  await materials.getByText("签收记录.pdf").waitFor()
  assert.equal(await materials.getByRole("listitem").count(), 1)
  await search.fill("不存在的条目")
  await materials.getByText("没有找到匹配的资料").waitFor()
  await search.fill("")
  assert.ok(await materials.getByRole("button", { name: "上一页" }).isDisabled())
  assert.equal(await materials.getByText("评审清单.md", { exact: true }).count(), 2)
  const dir = process.env.BOT_MARKET_SCREENSHOT_DIR
  if (dir) {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 800 })
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      for (const body of [dutiesBody, memoryBody]) {
        assert.ok(
          await body.evaluate(
            (el) => el.scrollHeight > el.clientHeight && el.scrollWidth === el.clientWidth
          )
        )
        await body.press("End")
        await page.waitForFunction(
          (el) => el && el.scrollTop + el.clientHeight >= el.scrollHeight - 1,
          await body.elementHandle()
        )
        await body.press("Home")
        await page.waitForFunction((el) => el && el.scrollTop <= 1, await body.elementHandle())
        await body.blur()
      }
      await duties.evaluate((el) => el.scrollIntoView({ block: "start" }))
      await page.screenshot({ path: dir + "/preview-expanded-" + width + ".png" })
      await materials.screenshot({ path: dir + "/preview-files-" + width + ".png" })
      await next.click()
      assert.ok(await materials.evaluate((el) => el.scrollWidth === el.clientWidth))
      await materials.getByRole("button", { name: "上一页" }).click()
    }
  }
  await duties.press("Enter")
  await memories.press("Space")
  assert.equal(await memoryBody.isVisible(), false)
}

async function main() {
  const bundle = await build({
    stdin: {
      loader: "tsx",
      resolveDir: process.cwd(),
      contents: [
        'import React from "react";import {createRoot} from "react-dom/client";',
        'import {BotEditor} from "./src/renderer/src/components/bots/BotEditor";',
        'import {BotTemplateLibrary,BotTemplateShare} from "./src/renderer/src/components/bots/BotTemplates";',
        'const preview={installationId:"same",name:"代码评审助手".repeat(12),version:"1.0.0",memories:[{name:"对账经验",content:"优先核验差额"}],memoryMode:"disabled",skills:["java-review"],instructions:"评审所选 Java 文件。",files:["templates/report.md"],connections:[{key:"报表",required:true,remote:{url:"https://reports.example.test/mcp"},action:"add",approval:"report-approval"},{key:"工单",required:false,action:"reuse",localName:"我的工单",approval:"issue-approval",remote:{url:"https://issues.example.test/mcp"}},{key:"本地浏览器",required:false,setupHint:"local-command"},{key:"个人工单",required:false,setupHint:"service-url"}],needs:[],routines:[{key:"weekly",name:"周五汇总",message:"汇总本周评审"}]};',
        'const entries=(label,n)=>Array.from({length:n},(_,i)=>({id:label+i,name:label+i,selected:i===1,reason:i===2?"仅限本机":undefined}));',
        "const state=window.fixture={pending:[],calls:[],exports:[],published:[],listCalls:0,failDraft:true,failPublish:true,fail:true};",
        "state.profileCalls=[];window.api={dashboard:{userProfiles:async(ids,options)=>{state.profileCalls.push({ids,options});if(state.directoryOffline)throw Error('mock directory offline');return {success:true,data:(state.people??[]).filter(p=>ids.includes(p.sapId))}}}};",
        'const api={remove:async(row)=>{state.removed=row.id;state.catalog=state.catalog.filter(item=>item.id!==row.id)},list:async()=>{state.listCalls++;return state.catalog ? [...state.catalog] : [{name:"from-market",description:"",chinese_name:"在线模板",id:"remote",user_id:"demo",version:"1.0.0"}]},download:async row=>({...preview,name:row.chinese_name,key:row.name,instructions:"逐个检查文件，并给出修复建议。",description:row.description,publisher:row.user_id,color:row.color,shape:row.shape,...state.marketDetail}),pending:async()=>{if(state.failDraft){state.failDraft=false;throw Error("测试草稿不可读")};return state.pending},releasePreview:async()=>{},refreshPreview:async()=>state.pending[0]??preview,configure:async(id,selected)=>{const p={...preview,savedConnections:selected};state.pending=[p];return p},chooseZip:async()=>preview,install:async (id,connections,accepted)=>{state.calls.push(id);state.setup={connections,accepted};if(state.fail){state.fail=false;throw Error("请连接模型后继续")};state.pending=[];return {name:"小审"}},choices:async()=>state.shareChoices??({suggestedKey:"author-kit",suggestedDescription:"代码检查",skills:entries("技能",1200),routines:entries("例行任务",300),assets:[],memories:[{name:"对账经验",content:"优先核验差额",id:"mem1",selected:false}],connectionChoices:[...entries("连接",80).map(c=>({...c,selected:false,remote:{url:"https://team.example.test/mcp"}})),{id:"GitLab",name:"GitLab",selected:false,remote:{url:"https://git.example.test/mcp"}},{id:"local",name:"本地浏览器",selected:false,setupHint:"local-command"}]}),chooseAssets:async()=>[{id:"new",name:"订单评审报告.pdf",selected:true}],reviewExport:async()=>({digest:"sample",connections:[{name:"GitLab",remote:{url:"https://git-reviewed.example.test/mcp"}},{name:"本地浏览器",setupHint:"local-command"}],files:["bot-package.json","bot/instructions.md"]}),publish:async plan=>{if(state.failPublish){state.failPublish=false;throw Error("上传失败 HTTP 400")};state.published.push(plan);return {name:"author-kit",version:"1.0.0"}},exportZip:async plan=>{state.exports.push(plan);return true}};',
        'function App(){const [mode,set]=React.useState("read");return <><button onClick={()=>set("create")}>创建 Bot</button><button onClick={()=>set("share")}>分享到Bots市场</button><main style={{maxWidth:1160,margin:"auto",padding:16}}><BotTemplateLibrary api={api} market onOpenBot={b=>state.opened=b.name}/></main>{mode==="create"&&<BotEditor bot={null} client={{hostId:"test",templates:api}} onClose={()=>set("read")} onSaved={b=>{state.created=b.name;set("read")}}/>}{mode==="share"&&<BotTemplateShare api={api} onViewMarket={item=>{state.viewed=item.name;set("read")}} bot={{id:"author",name:"小审",memoryMode:"disabled",color:"#129a8c",instructions:"职责",...state.shareBot}} onClose={()=>set("read")}/>}</>}',
        'createRoot(document.getElementById("root")).render(<App/>);'
      ].join("\n")
    },
    bundle: true,
    loader: { ".svg": "dataurl" },
    write: false,
    format: "iife",
    jsx: "automatic",
    platform: "browser",
    alias: { "@": process.cwd() + "/src/renderer/src" },
    define: { "process.env.NODE_ENV": '"production"' }
  })
  const browser = await chromium.launch({
    headless: true,
    args: ["--disable-smooth-scrolling"],
    ...(!existsSync(chromium.executablePath()) ? { channel: "chrome" } : {})
  })
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 780 } })
    page.setDefaultTimeout(10_000)
    const errors: string[] = []
    page.on("pageerror", (e) => {
      console.error(e.message)
      errors.push(e.message)
    })
    await page.setContent('<div id="root"></div>')
    if (process.env.BOT_MARKET_TEST_CSS) {
      await page.addStyleTag({ path: process.env.BOT_MARKET_TEST_CSS })
    } else {
      const base = resolve("src/renderer/src")
      const stylesheet = await compile(await readFile(resolve(base, "index.css"), "utf8"), {
        base,
        onDependency() {}
      })
      const classes = new Scanner({
        sources: [{ base, pattern: "**/*.tsx", negated: false }]
      }).scan()
      await page.addStyleTag({ content: stylesheet.build(classes) })
    }
    await page.addStyleTag({ path: "src/renderer/src/components/bots/bots.css" })
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    await page.getByText("在线模板", { exact: true }).waitFor()
    await page.getByRole("alert").filter({ hasText: "本机待安装" }).waitFor()
    await page.getByRole("button", { name: "刷新模板" }).click()
    await page.getByRole("alert").waitFor({ state: "hidden" })
    assert.equal(await page.evaluate(() => (window as any).fixture.listCalls), 2)
    const catalogSearch = page.getByRole("searchbox", { name: "搜索 Bot 模板" })
    await page.evaluate(() => {
      const examples = [
        [
          "Java 代码评审助手",
          "逐个检查 Java 文件，按文件和行号给出可复现的评审建议。",
          "林澄",
          "#00bca6",
          "squircle"
        ],
        ["会议纪要助手", "从会议记录中整理决定、待办事项和负责人。", "陈遥", "#9159fe", "cloud"],
        ["账单核对助手", "比对两份账单，标出金额差异和缺失记录。", "周舟", "#ff9800", "drop"],
        ["周报助手", "把本周完成的工作整理成一份可分享的周报。", "徐宁", "#1084fe", "hexagon"]
      ]
      const f = (window as any).fixture
      const checks = [
        ["先确认评审范围", "优先评审本次变更涉及的 Java 文件，并记录评审基于哪个版本。"],
        ["每条发现附上位置", "写明文件、行号和触发条件，让提交人能复现。"],
        ["区分结论与待确认项", "上下文不足时列出需要补充的材料。"],
        ["报告使用团队模板", "按严重程度排序，同一根因合并描述。"],
        ["检查异常处理", "关注超时、重试，以及重复提交后的结果。"],
        ["核对金额精度", "涉及金额的计算同时检查舍入规则与边界值。"],
        ["保留复验依据", "给出能验证修复结果的最小操作步骤。"]
      ]
      f.marketDetail = {
        memoryMode: "enabled",
        instructions: [
          "评审同事提交的 Java 代码，帮助提交人定位问题，交付一份可以逐项复验的报告。",
          "开始前，先和同事确认本次变更的范围、目标分支，以及最想确认的问题。从实际改动和相关测试着手。",
          "优先查找会影响运行结果的问题。说明什么情况下会触发、影响哪些使用者，再给出可以验证的修复建议。",
          "整理报告时，把同一根因的发现放在一起。每项都附上文件名、行号和最短复现步骤。",
          "遇到缺少运行环境或测试数据的情况，把已经核实的事实和仍需确认的内容分开写。",
          "最后列出复验步骤，让提交人可以逐项核对修复结果。",
          "参考编号 " + "ReviewReference".repeat(12)
        ].join("\n\n"),
        memories: checks.map(([name, content]) => ({ name, content })),
        files: [
          "templates/代码评审报告.md",
          "references/团队规范/评审清单.md",
          "references/支付业务/评审清单.md",
          "examples/异常处理示例.java",
          "references/接口兼容性指南.pdf",
          "templates/回归测试记录.xlsx",
          "references/" + "ReviewReference".repeat(10) + ".md",
          ...Array.from({ length: 192 }, (_, i) => "archive/历史记录-" + (i + 1) + ".md"),
          "archive/Release/签收记录.pdf"
        ]
      }
      f.people = examples.map(([, , userName], i) => ({
        sapId: String(i + 1).padStart(6, "0"),
        userName,
        orgName: ["工程研发", "协同办公", "结算业务", "产品设计"][i]
      }))
      ;(window as any).fixture.catalog = examples.map(([name, description, , color, shape], i) => ({
        name: "example-" + i,
        id: String(i),
        version: "1.0.0",
        chinese_name: name,
        description,
        user_id: "80" + f.people[i].sapId,
        color,
        shape,
        canDelete: i === 0
      }))
    })
    await page.getByRole("button", { name: "刷新模板" }).click()
    const card = page.getByRole("button", { name: "Java 代码评审助手", exact: true })
    await card.waitFor()
    await page.getByText("林澄", { exact: true }).waitFor()
    await page.getByText("工程研发", { exact: true }).waitFor()
    const profileCalls = await page.evaluate(() => (window as any).fixture.profileCalls)
    assert.deepEqual(profileCalls.at(-1), {
      ids: ["80000001", "000001", "80000002", "000002", "80000003", "000003", "80000004", "000004"],
      options: { family: "customize-market" }
    })
    assert.equal(await page.getByRole("button", { name: "从文件导入" }).count(), 0)
    const marketCards = page.locator(".bot-market-card")
    const actions = page.getByRole("button", { name: "Java 代码评审助手的更多操作" })
    const delist = page.getByRole("menuitem", { name: "从市场下架" })
    assert.ok(await actions.isEnabled())
    assert.equal(await delist.count(), 0)
    assert.equal(
      await marketCards
        .filter({ hasText: "周报助手" })
        .getByRole("button", { name: /更多操作/ })
        .count(),
      0
    )
    if (process.env.BOT_MARKET_SCREENSHOT_DIR) {
      await page.setViewportSize({ width: 1280, height: 750 })
      await page
        .locator("main")
        .screenshot({ path: process.env.BOT_MARKET_SCREENSHOT_DIR + "/bots-market-desktop.png" })
    }
    await actions.press("ArrowDown")
    await delist.locator(":scope:focus").waitFor()
    if (process.env.BOT_MARKET_SCREENSHOT_DIR)
      await page.locator("main").screenshot({
        path: process.env.BOT_MARKET_SCREENSHOT_DIR + "/bots-market-menu.png",
        animations: "disabled"
      })
    await page.keyboard.press("Escape")
    await actions.locator(":scope:focus").waitFor()
    await card.focus()
    await page.keyboard.press("Enter")
    await page.getByRole("heading", { name: "Java 代码评审助手" }).waitFor()
    await page.getByText("林澄", { exact: true }).waitFor()
    if (process.env.BOT_MARKET_SCREENSHOT_DIR) {
      await page.setViewportSize({ width: 1280, height: 1250 })
      await page
        .locator("main")
        .screenshot({ path: process.env.BOT_MARKET_SCREENSHOT_DIR + "/bots-market-detail.png" })
    }
    await checkInstallPreview(page)
    await page.getByRole("button", { name: "返回 Bots 市场" }).click()
    assert.equal(await page.getByText("继续上次安装").count(), 0)
    await page.setViewportSize({ width: 390, height: 780 })
    await catalogSearch.fill("林澄")
    assert.equal(await page.locator(".bot-market-card").count(), 1)
    if (process.env.BOT_MARKET_SCREENSHOT_DIR)
      await page
        .locator("main")
        .screenshot({ path: process.env.BOT_MARKET_SCREENSHOT_DIR + "/bots-market-narrow.png" })
    await actions.press("Enter")
    await delist.press("Enter")
    const confirmDialog = page.getByRole("dialog", { name: "下架「Java 代码评审助手」？" })
    await confirmDialog.getByRole("button", { name: "取消" }).locator(":scope:focus").waitFor()
    if (process.env.BOT_MARKET_SCREENSHOT_DIR)
      await confirmDialog.screenshot({
        path: process.env.BOT_MARKET_SCREENSHOT_DIR + "/bots-market-confirm.png",
        animations: "disabled"
      })
    await page.keyboard.press("Enter")
    await actions.locator(":scope:focus").waitFor()
    assert.equal(await page.evaluate(() => (window as any).fixture.removed), undefined)
    await catalogSearch.fill("无匹配项")
    await page.getByText("没有找到匹配的 Bot，可更换关键词。").waitFor()
    assert.equal(
      await page.evaluate(() => (window as any).fixture.profileCalls.length),
      profileCalls.length
    )
    await catalogSearch.fill("")
    await page.evaluate(() => {
      const f = (window as any).fixture
      f.catalog = Array.from({ length: 51 }, (_, i) => ({
        ...f.catalog[0],
        id: String(i),
        name: "bot-" + i,
        chinese_name: "项目评审".repeat(18) + i
      }))
    })
    await page.getByRole("button", { name: "刷新模板" }).click()
    await page.getByRole("button", { name: "下一页" }).click()
    assert.equal(await page.locator(".bot-market-card").count(), 12)
    await catalogSearch.fill("bot-50")
    assert.equal(await page.locator(".bot-market-card").count(), 1)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    assert.deepEqual(await page.evaluate(() => (window as any).fixture.profileCalls.at(-1).ids), [
      "80000001",
      "000001"
    ])
    await page.evaluate(() => {
      ;(window as any).fixture.directoryOffline = true
    })
    await page.getByRole("button", { name: "刷新模板" }).click()
    await page.locator(".bot-market-card").getByText("80000001", { exact: true }).waitFor()
    await page.getByRole("button", { name: /更多操作$/ }).click()
    await delist.click()
    await page.getByRole("dialog").getByRole("button", { name: "确认下架" }).click()
    await page.getByText("没有找到匹配的 Bot，可更换关键词。").waitFor()
    await catalogSearch.locator(":scope:focus").waitFor()
    assert.equal(await page.evaluate(() => (window as any).fixture.removed), "50")
    await catalogSearch.fill("")
    await page.getByRole("button", { name: "创建 Bot", exact: true }).click()
    await page.getByRole("button", { name: "从模板创建", exact: true }).click()
    assert.equal(await page.getByRole("dialog").getByRole("button", { name: /更多操作/ }).count(), 0)
    await page.getByRole("button", { name: "从文件导入" }).focus()
    await page.keyboard.press("Enter")
    assert.equal(await page.getByRole("searchbox", { name: "搜索随附资料" }).count(), 0)
    await page.getByText("report.md", { exact: true }).waitFor()
    await page.locator("summary").filter({ hasText: "随附记忆" }).click()
    await page.getByText("优先核验差额", { exact: true }).waitFor()
    await page.getByText("例行任务 · 默认暂停").waitFor()
    await page.getByText("连接应用(MCP)", { exact: true }).waitFor()
    await page.getByText("https://reports.example.test/mcp").waitFor()
    await page.getByText("复用「我的工单」", { exact: true }).waitFor()
    await page.getByText("新增连接", { exact: true }).waitFor()
    await page.getByText("需填写本机的启动命令和参数", { exact: true }).waitFor()
    await page.getByText("需填写自己的服务地址", { exact: true }).waitFor()
    assert.equal(await page.getByRole("combobox").count(), 0)
    assert.equal(await page.getByRole("button", { name: "创建我的 Bot" }).isEnabled(), true)
    await page.getByRole("button", { name: "创建我的 Bot" }).click()
    await page.getByRole("alert").filter({ hasText: "请连接模型" }).waitFor()
    await page.getByRole("button", { name: "返回模板列表", exact: true }).click()
    await page.getByRole("button", { name: /代码评审助手/ }).click()
    assert.equal(await page.getByRole("button", { name: "创建我的 Bot" }).isEnabled(), true)
    await page.getByRole("button", { name: "创建我的 Bot" }).click()
    await page.getByRole("dialog").waitFor({ state: "hidden" })
    assert.equal(await page.evaluate(() => (window as any).fixture.created), "小审")
    await marketCards.first().locator("button[data-open-template]").click()
    await page.getByRole("button", { name: "创建我的 Bot" }).click()
    await page.getByRole("status").filter({ hasText: "已创建" }).waitFor()
    await page.getByRole("button", { name: "打开 Bot" }).click()
    assert.equal(await page.evaluate(() => (window as any).fixture.opened), "小审")
    assert.deepEqual(await page.evaluate(() => (window as any).fixture.setup), {
      connections: {},
      accepted: ["report-approval", "issue-approval"]
    })
    assert.deepEqual(await page.evaluate(() => (window as any).fixture.calls), [
      "same",
      "same",
      "same"
    ])
    await page.getByRole("button", { name: "分享到Bots市场" }).click()
    const dialog = page.getByRole("dialog")
    assert.equal(await dialog.getByLabel("Bot 模板标识").isVisible(), false)
    assert.equal(await dialog.getByRole("checkbox").count(), 12)
    assert.equal(
      await dialog.getByRole("checkbox", { name: /^技能2\s*仅限本机$/ }).isDisabled(),
      true
    )
    await dialog.getByRole("button", { name: "下一页" }).click()
    await dialog.getByLabel("技能12", { exact: true }).check()
    const search = dialog.getByRole("searchbox", { name: "搜索技能" })
    await search.fill("技能1199")
    await dialog.getByLabel("技能1199", { exact: true }).check()
    await search.fill("没有这个名字")
    await dialog.getByText("没有找到匹配的技能").waitFor()
    await search.fill("")
    await dialog.getByRole("button", { name: "仅看已选" }).click()
    assert.equal(await dialog.getByRole("checkbox").count(), 3)
    await dialog.getByLabel("技能12", { exact: true }).click()
    assert.equal(await dialog.getByLabel("技能12", { exact: true }).count(), 0)
    await dialog.getByRole("tab", { name: /例行任务/ }).click()
    await dialog.getByRole("searchbox").fill("例行任务299")
    await dialog.getByLabel("例行任务299", { exact: true }).check()
    await dialog.getByRole("tab", { name: /资料/ }).click()
    await dialog.getByText("还没有随附资料，可从本机添加文件。").waitFor()
    await dialog.getByRole("button", { name: "添加文件" }).click()
    await dialog.getByRole("button", { name: "添加文件" }).click()
    await dialog.getByRole("searchbox").fill("报告")
    assert.equal(await dialog.getByRole("checkbox").count(), 1)
    assert.equal(await dialog.getByLabel("订单评审报告.pdf").isChecked(), true)
    await dialog.getByRole("tab", { name: /技能/ }).click()
    await dialog.getByRole("button", { name: "仅看已选" }).click()
    assert.equal(await dialog.getByLabel("技能1199", { exact: true }).isChecked(), true)
    await dialog.getByRole("tab", { name: /记忆/ }).click()
    await dialog.getByRole("searchbox", { name: "搜索记忆" }).fill("差额")
    const memory = dialog.getByRole("checkbox", { name: /对账经验/ })
    assert.equal(await memory.isChecked(), false)
    await memory.check()
    await dialog.getByText("长期记忆已关闭，安装后开启才会使用这些记忆。").waitFor()
    await dialog.locator("summary").filter({ hasText: "模板设置" }).click()
    assert.match(
      (await dialog.getByLabel("Bot 模板标识").getAttribute("aria-describedby")) ?? "",
      /.+/
    )
    await dialog.locator("summary").filter({ hasText: "模板设置" }).click()
    const connectionsTab = dialog.getByRole("tab", { name: /连接应用\(MCP\)/ })
    await connectionsTab.click()
    const mcpSearch = dialog.getByRole("searchbox", { name: "搜索连接应用" })
    await mcpSearch.fill("自定义不存在")
    await dialog.getByText("没有找到匹配的连接应用").waitFor()
    await mcpSearch.fill("gitlab")
    await dialog.getByRole("checkbox", { name: "GitLab", exact: true }).check()
    assert.equal(await dialog.getByRole("checkbox").count(), 1)
    assert.equal(await dialog.getByRole("combobox").count(), 0)
    const tabs = await dialog.getByRole("tablist").boundingBox()
    const tab = await connectionsTab.boundingBox()
    assert.ok(tabs && tab && tab.x >= tabs.x && tab.x + tab.width <= tabs.x + tabs.width + 1)
    await mcpSearch.fill("本地浏览器")
    await dialog.getByRole("checkbox", { name: /本地浏览器/ }).check()
    await mcpSearch.fill("连接78")
    assert.equal(
      await dialog.getByRole("checkbox", { name: "连接78", exact: true }).isChecked(),
      false
    )
    await page.getByRole("button", { name: "查看分享内容" }).click()
    await page.getByText("将分享 2 个文件").waitFor()
    await dialog.getByText(/连接应用\(MCP\) 2 项/).waitFor()
    const apps = dialog.getByRole("region", { name: "连接应用(MCP)" })
    await apps.getByText("本地浏览器", { exact: true }).waitFor()
    await apps.getByText("需填写本机的启动命令和参数").waitFor()
    await apps.getByText("GitLab", { exact: true }).waitFor()
    await apps.getByText("https://git-reviewed.example.test/mcp").waitFor()
    assert.equal(await dialog.getByLabel("分享方式").inputValue(), "publish")
    assert.equal(await page.evaluate(() => (window as any).fixture.published.length), 0)
    await dialog.getByLabel("分享方式").selectOption("local")
    await page.getByRole("button", { name: "保存模板" }).click()
    await page.getByRole("status").filter({ hasText: "模板 ZIP 已保存" }).waitFor()
    const [input] = await page.evaluate(() => (window as any).fixture.exports)
    assert.deepEqual(input.skillIds, ["技能1", "技能1199"])
    assert.deepEqual(input.routineIds, ["例行任务1", "例行任务299"])
    assert.deepEqual(input.memoryIds, ["mem1"])
    assert.deepEqual(input.assetIds, ["new"])
    assert.equal(input.key, "author-kit")
    assert.equal(input.version, "1.0.0")
    assert.equal(input.description, "代码检查")
    assert.deepEqual(input.connections, ["GitLab", "本地浏览器"])
    assert.equal(input.expectedDigest, "sample")
    await dialog.getByRole("button", { name: "查看分享内容" }).click()
    await dialog.getByLabel("分享方式").selectOption("publish")
    await dialog.getByRole("button", { name: "发布此版本" }).click()
    await dialog.getByRole("alert").filter({ hasText: "HTTP 400" }).waitFor()
    await dialog.getByRole("heading", { name: "确认分享内容" }).waitFor()
    await dialog.getByRole("button", { name: "发布此版本" }).click()
    await dialog.getByRole("status").filter({ hasText: "已发布" }).waitFor()
    assert.deepEqual(await page.evaluate(() => (window as any).fixture.published), [input])
    await dialog.getByRole("button", { name: "在市场查看" }).click()
    assert.equal(await page.evaluate(() => (window as any).fixture.viewed), "author-kit")
    await dialog.waitFor({ state: "hidden" })
    await page.evaluate(() => {
      const f = (window as any).fixture
      f.shareBot = {
        name: "Java 代码评审助手",
        instructions:
          "评审同事提交的 Java 文件，按文件和行号给出修改建议。需要评审报告时，使用随附模板整理发现和复现步骤。"
      }
      f.shareChoices = {
        suggestedKey: "java-reviewer",
        suggestedDescription: "评审 Java 代码并生成报告。",
        skills: [
          { id: "java-review", name: "Java 代码评审", selected: true },
          { id: "report", name: "生成评审报告", selected: false },
          ...["扫描重复代码", "生成回归用例", "整理变更记录", "检查接口兼容性", "核对依赖版本"].map(
            (name) => ({ id: name, name, selected: false })
          )
        ],
        routines: [{ id: "weekly", name: "每周五汇总评审结果", selected: false }],
        memories: [],
        assets: [{ id: "sample", name: "代码评审报告模板.md", selected: true }],
        connectionChoices: [
          {
            id: "reports",
            name: "团队报表",
            selected: true,
            remote: { url: "https://reports.example.test/mcp" }
          },
          {
            id: "issues",
            name: "工单系统",
            selected: false,
            remote: { url: "https://issues.example.test/mcp" }
          },
          {
            id: "local",
            name: "本地浏览器",
            selected: false,
            setupHint: "local-command"
          }
        ]
      }
    })
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.getByRole("button", { name: "分享到Bots市场" }).click()
    await dialog.getByRole("heading", { name: "随模板分享的职责" }).waitFor()
    await dialog.getByLabel("Java 代码评审", { exact: true }).waitFor()
    await checkShareLayout(page)
    if (process.env.BOT_MARKET_SCREENSHOT_DIR) {
      await dialog.screenshot({
        path: process.env.BOT_MARKET_SCREENSHOT_DIR + "/bot-share.png",
        animations: "disabled"
      })
      await dialog.locator("summary").filter({ hasText: "模板设置" }).click()
      await dialog.screenshot({
        path: process.env.BOT_MARKET_SCREENSHOT_DIR + "/bot-share-settings.png",
        animations: "disabled"
      })
      await dialog.locator("summary").filter({ hasText: "模板设置" }).click()
      await dialog.getByRole("tab", { name: /连接应用\(MCP\)/ }).click()
      await dialog.getByRole("checkbox", { name: /本地浏览器/ }).check()
      await dialog.getByRole("checkbox", { name: "团队报表", exact: true }).waitFor()
      await dialog.screenshot({
        path: process.env.BOT_MARKET_SCREENSHOT_DIR + "/bot-share-mcp.png",
        animations: "disabled"
      })
    }
    assert.equal(await dialog.getByRole("button", { name: "展开全文" }).count(), 0)
    await page.keyboard.press("Escape")
    await dialog.waitFor({ state: "hidden" })
    await page.evaluate(() => {
      const bot = (window as any).fixture.shareBot
      bot.name += " · 支付结算系统兼容性与服务稳定性专项"
      bot.instructions += "\n" + "每项发现都需附上文件名、行号及复现路径。".repeat(50)
    })
    await page.setViewportSize({ width: 390, height: 670 })
    await page.getByRole("button", { name: "分享到Bots市场" }).click()
    await dialog.getByLabel("Java 代码评审", { exact: true }).waitFor()
    await checkShareLayout(page)
    if (process.env.BOT_MARKET_SCREENSHOT_DIR) {
      const expand = dialog.getByRole("button", { name: "展开全文" })
      await expand.focus()
      await page.keyboard.press("Enter")
      assert.equal(
        await dialog.getByRole("button", { name: "收起职责" }).getAttribute("aria-expanded"),
        "true"
      )
      await page.keyboard.press("Enter")
      const bounds = await dialog.boundingBox()
      const action = await dialog.getByRole("button", { name: "查看分享内容" }).boundingBox()
      assert.ok(bounds && bounds.width <= 390 && action && action.y + action.height <= 670)
      assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth))
      await dialog.getByRole("heading").first().focus()
      await dialog.screenshot({
        path: process.env.BOT_MARKET_SCREENSHOT_DIR + "/bot-share-narrow.png",
        animations: "disabled"
      })
    }
    assert.deepEqual(errors, [])
    console.log(
      "Bot templates: keyboard import, paused routine preview, resume, large searchable lists, cross-page selection, prefilled metadata, and reviewed export passed at 390px."
    )
  } finally {
    await browser.close()
  }
}
void main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
