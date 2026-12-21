import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { build } from "esbuild"
import { chromium } from "playwright"

// Real right-panel component and CSS. Only main-process data and the navigation store are substituted.
async function main() {
  const result = await build({
    stdin: {
      resolveDir: resolve("."),
      loader: "tsx",
      contents: `
import {createRoot} from "react-dom/client";
import {BotWorkPanel} from "./src/renderer/src/components/bots/BotWorkPanel";
import "./src/renderer/src/components/bots/bots.css";
import {FeatureBotLinkButton} from "./src/renderer/src/components/harness-board/FeatureBotLinkButton";
import {useState} from "react";
const root=createRoot(document.getElementById("root"));
window.created=[];
const client={
  works:{create:async input=>{window.created.push(input);return {work:{id:"created-"+input.operationId}}}},
  board:{featureWorkId:async (project,slug)=>project==="p" && slug==="export" ? "feature-work" : null},
  subscribe:()=>()=>{}
};
window.api={bots:client};
const rows=Array.from({length:64},(_,i)=>({
  id:"regular-"+i,title:i===0?"周会通知":i===63?"核对长名称任务与附件及本周报表的最新进展":"普通任务 "+i,
  state:"active",executionState:"completed",updatedAt:64-i
}));
function Panel({group,revoked}) {
  const [query,setQuery]=useState("");
  return <BotWorkPanel client={client} botId="bot" groupId={group} readOnlyGroup={revoked}
    heading={group?"群内任务":"任务"} disabled={false} selected={null} onSelect={id=>window.selected=id}
    controller={{query,setQuery,items:rows.filter(w=>w.title.includes(query)),priority:[],cursor:null,
      current:{current:{botId:"bot",audience:group||"desktop"}},more(){},refresh(){}}}/>
}
window.scope=(group,revoked=false)=>root.render(<Panel key={group||"private"} group={group} revoked={revoked}/>);
window.openFeature=()=>root.render(<FeatureBotLinkButton projectId="p" slug="export"
  onOpenBoardTask={workId=>window.boardTask=workId}/>);
window.scope("group-a");`
    },
    bundle: true,
    write: false,
    jsx: "automatic",
    format: "iife",
    alias: { "@": resolve("src/renderer/src") },
    define: { "process.env.NODE_ENV": '"production"' },
    outdir: "/virtual"
  })
  const browser = await chromium.launch({
    headless: true,
    timeout: 15000,
    ...(existsSync(chromium.executablePath()) ? {} : { channel: "chrome" })
  })
  try {
    const page = await browser.newPage({ viewport: { width: 320, height: 730 } })
    page.setDefaultTimeout(10000)
    page.setDefaultNavigationTimeout(15000)
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await page.route("http://localhost/bot-panel", (route) =>
      route.fulfill({ contentType: "text/html", body: '<meta charset="utf-8"><div id="root"></div>' })
    )
    await page.goto("http://localhost/bot-panel")
    await page.addStyleTag({
      content: result.outputFiles.find((f) => f.path.endsWith(".css"))!.text
    })
    await page.addScriptTag({
      content: result.outputFiles.find((f) => f.path.endsWith(".js"))!.text
    })
    const addTask = page.getByRole("button", { name: "添加任务" })
    const rows = page.locator(".bot-work-row")
    await rows.first().waitFor()
    assert.equal(await rows.count(), 6)
    await page.getByRole("button", { name: "更多任务" }).click()
    assert.equal(await rows.count(), 46)
    await addTask.click()
    assert.equal(await page.getByRole("button", { name: "项目 Feature", exact: true }).count(), 0)
    await page.getByRole("button", { name: "取消", exact: true }).click()
    assert.equal(await page.getByRole("textbox", { name: "搜索任务" }).count(), 0)
    await page.getByRole("button", { name: "搜索任务", exact: true }).click()
    const search = page.getByRole("textbox", { name: "搜索任务" })
    await page.getByRole("button", { name: /周会通知/ }).waitFor()
    await search.fill("长名称")
    await page.getByRole("button", { name: /核对长名称/ }).press("Enter")
    assert.equal(await page.evaluate(() => (window as any).selected), "regular-63")
    await search.fill("无结果")
    await page.getByText("没有匹配的任务").waitFor()
    await search.press("Escape")
    await rows.first().waitFor()
    for (const scope of ["group-b", undefined]) {
      await page.evaluate((group) => (window as any).scope(group), scope)
      await page.getByRole("region", { name: scope ? "群内任务" : "任务", exact: true }).waitFor()
      await addTask.click()
      const submit = page.getByRole("button", { name: "交办任务" })
      assert.equal(await submit.isEnabled(), false)
      assert.equal(await page.getByLabel("任务名称").count(), 0)
      await page.getByLabel("交办目标").fill("列出讨论要点")
      await page.locator(".bot-work-directory summary").click()
      const path = page.getByLabel("工作目录（可选）")
      assert.equal(await path.getAttribute("placeholder"), scope ? "本群默认目录" : "Bot 默认目录")
      if (scope) await path.fill("/projects/report")
      await submit.click()
      await submit.waitFor({ state: "detached" })
      const { input, selected } = await page.evaluate(() => ({
        input: (window as any).created.at(-1), selected: (window as any).selected
      }))
      assert.equal(input.title, "列出讨论要点")
      assert.equal(input.goal, "列出讨论要点")
      assert.equal(input.imConversationId, scope)
      assert.deepEqual(input.workspace, scope ? { kind: "directory", path: "/projects/report" } : undefined)
      assert.equal(selected, "created-" + input.operationId)
    }
    await page.evaluate(() => (window as any).scope("group-a", true))
    await addTask.waitFor({ state: "detached" })
    await page.getByRole("button", { name: /周会通知/ }).waitFor()
    // Project Features now navigate through the single board task, not a second Bot task list.
    await page.evaluate(() => (window as any).openFeature())
    await page.getByRole("button", { name: "查看看板任务" }).click()
    assert.equal(await page.evaluate(() => (window as any).boardTask), "feature-work")
    assert.deepEqual(errors, [])
    console.log("PASS: task search, private/group creation, read-only group and linked Feature navigation")
  } finally {
    await browser.close()
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
