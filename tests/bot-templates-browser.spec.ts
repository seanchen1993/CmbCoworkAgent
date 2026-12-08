/** Exercise the shipping dialogs with a synthetic host and a background browser. */
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { build } from "esbuild"
import { chromium } from "playwright"

async function main() {
  const bundle = await build({
    stdin: {
      loader: "tsx",
      resolveDir: process.cwd(),
      contents: [
        'import React from "react";import {createRoot} from "react-dom/client";',
        'import {BotTemplateLibrary,BotTemplateShare} from "./src/renderer/src/components/bots/BotTemplates";',
        'const preview={installationId:"same",name:"代码评审助手".repeat(12),version:"1.0.0",memories:[{name:"对账经验",content:"优先核验差额"}],memoryMode:"disabled",skills:["java-review"],instructions:"评审所选 Java 文件。",files:["templates/report.md"],availableConnections:[{id:"mine",name:"我的工单账号"}],connections:[{key:"报表",required:true,remote:{url:"https://reports.example.test/mcp"},action:"add",approval:"report-approval"},{key:"工单",required:true}],needs:[],routines:[{key:"weekly",name:"周五汇总",message:"汇总本周评审"}]};',
        'const entries=(label,n)=>Array.from({length:n},(_,i)=>({id:label+i,name:label+i,selected:i===1,reason:i===2?"仅限本机":undefined}));',
        "const state=window.fixture={pending:[],calls:[],exports:[],published:[],listCalls:0,failDraft:true,failPublish:true,fail:true};",
        'const api={list:async()=>{state.listCalls++;return [{name:"from-market",description:"",chinese_name:"在线模板",id:"remote",user_id:"demo",version:"1.0.0"}]},pending:async()=>{if(state.failDraft){state.failDraft=false;throw Error("测试草稿不可读")};return state.pending},chooseZip:async()=>{state.pending=[preview];return preview},install:async (id,connections,accepted)=>{state.calls.push(id);state.setup={connections,accepted};if(state.fail){state.fail=false;throw Error("请连接模型后继续")};state.pending=[];return {name:"小审"}},choices:async()=>({suggestedKey:"author-kit",suggestedDescription:"代码检查",skills:entries("技能",1200),routines:entries("例行任务",300),assets:[],memories:[{name:"对账经验",content:"优先核验差额",id:"mem1",selected:false}],connectionChoices:[...entries("连接",80).map(c=>({...c,selected:false,required:true})),{id:"GitLab",name:"GitLab",selected:false,required:true,remote:{url:"https://git.example.test/mcp"},shareEndpoint:true}]}),chooseAssets:async()=>[{id:"new",name:"订单评审报告.pdf",selected:true}],reviewExport:async()=>({digest:"sample",files:["bot-package.json","bot/instructions.md"]}),publish:async plan=>{if(state.failPublish){state.failPublish=false;throw Error("上传失败 HTTP 400")};state.published.push(plan);return {name:"author-kit",version:"1.0.0"}},exportZip:async plan=>{state.exports.push(plan);return true}};',
        'function App(){const [mode,set]=React.useState("read");return <><button onClick={()=>set("share")}>分享到Bots市场</button><main style={{width:"min(100%,360px)"}}><BotTemplateLibrary api={api} market/></main>{mode==="share"&&<BotTemplateShare api={api} bot={{id:"author",name:"小审",memoryMode:"disabled",color:"#129a8c",instructions:"职责"}} onClose={()=>set("read")}/>}</>}',
        'createRoot(document.getElementById("root")).render(<App/>);'
      ].join("\n")
    },
    bundle: true,
    write: false,
    format: "iife",
    jsx: "automatic",
    platform: "browser",
    alias: { "@": process.cwd() + "/src/renderer/src" },
    define: { "process.env.NODE_ENV": '"production"' }
  })
  const browser = await chromium.launch({
    headless: true,
    ...(!existsSync(chromium.executablePath()) ? { channel: "chrome" } : {})
  })
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 780 } })
    const errors: string[] = []
    page.on("pageerror", (e) => errors.push(e.message))
    await page.setContent('<div id="root"></div>')
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    await page.getByText("在线模板", { exact: true }).waitFor()
    await page.getByRole("alert").filter({ hasText: "本机待安装" }).waitFor()
    await page.getByRole("button", { name: "刷新模板" }).click()
    await page.getByRole("alert").waitFor({ state: "hidden" })
    assert.equal(await page.evaluate(() => (window as any).fixture.listCalls), 2)
    await page.getByRole("button", { name: "从文件导入" }).focus()
    await page.keyboard.press("Enter")
    await page.getByText("随附记忆 · 1 条").click()
    await page.getByText("优先核验差额", { exact: true }).waitFor()
    await page.getByText("例行任务 · 默认暂停").waitFor()
    await page.getByText("https://reports.example.test/mcp").waitFor()
    assert.equal(await page.getByRole("button", { name: "创建我的 Bot" }).isDisabled(), true)
    await page.getByLabel("工单 的连接").selectOption("mine")
    await page.getByRole("button", { name: "创建我的 Bot" }).click()
    await page.getByRole("alert").filter({ hasText: "请连接模型" }).waitFor()
    await page.getByRole("button", { name: "返回", exact: true }).click()
    await page.getByRole("button", { name: /代码评审助手/ }).click()
    assert.equal(await page.getByRole("button", { name: "创建我的 Bot" }).isDisabled(), true)
    await page.getByLabel("工单 的连接").selectOption("mine")
    await page.getByRole("button", { name: "创建我的 Bot" }).click()
    await page.getByRole("status").filter({ hasText: "已创建" }).waitFor()
    assert.deepEqual(await page.evaluate(() => (window as any).fixture.setup), {
      connections: { 工单: "mine" },
      accepted: ["report-approval"]
    })
    assert.deepEqual(await page.evaluate(() => (window as any).fixture.calls), ["same", "same"])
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
    await dialog.locator("summary").filter({ hasText: "外部工具（MCP）" }).click()
    const mcpSearch = dialog.getByRole("searchbox", { name: "搜索MCP" })
    await mcpSearch.fill("自定义不存在")
    await dialog.getByText("没有找到匹配的MCP").waitFor()
    await mcpSearch.fill("gitlab")
    await dialog.getByRole("checkbox", { name: "GitLab", exact: true }).check()
    assert.equal(await dialog.getByLabel("随模板分享服务地址").isChecked(), true)
    await dialog.getByText("https://git.example.test/mcp").waitFor()
    await dialog.getByLabel("GitLab 的安装要求").selectOption("optional")
    await mcpSearch.fill("连接78")
    assert.equal(
      await dialog.getByRole("checkbox", { name: "连接78", exact: true }).isChecked(),
      false
    )
    await page.getByRole("button", { name: "查看分享内容" }).click()
    await page.getByText("将分享 2 个文件").waitFor()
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
    assert.deepEqual(input.connections, [{ kind: "GitLab", required: false, shareEndpoint: true }])
    assert.equal(input.expectedDigest, "sample")
    await dialog.getByRole("button", { name: "查看分享内容" }).click()
    await dialog.getByLabel("分享方式").selectOption("publish")
    await dialog.getByRole("button", { name: "发布此版本" }).click()
    await dialog.getByRole("alert").filter({ hasText: "HTTP 400" }).waitFor()
    await dialog.getByRole("heading", { name: "确认分享内容" }).waitFor()
    await dialog.getByRole("button", { name: "发布此版本" }).click()
    await dialog.getByRole("status").filter({ hasText: "已发布" }).waitFor()
    assert.deepEqual(await page.evaluate(() => (window as any).fixture.published), [input])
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
