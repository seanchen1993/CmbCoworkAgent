/** Real Bot question form and menu, with a local delivery receipt in place of Zhaohu. */
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, readFile } from "node:fs/promises"
import { resolve, join } from "node:path"
import { build } from "esbuild"
import { chromium } from "playwright"
import { compile } from "@tailwindcss/node"
import { Scanner } from "@tailwindcss/oxide"

async function main() {
  const renderer = resolve("src/renderer/src")
  const stylesheet = await compile(await readFile(join(renderer, "index.css"), "utf8"), { base: renderer, onDependency() {} })
  const files = ["bots/BotQuestionHeader", "bots/BotQuestionInput", "ui/dropdown-menu"]
  const css = stylesheet.build(new Scanner({}).scanFiles(await Promise.all(files.map(async name => ({
    content: await readFile(join(renderer, "components", name + ".tsx"), "utf8"), extension: "tsx"
  })))))
  const bundle = await build({
    stdin: { resolveDir: renderer, loader: "tsx", contents: `
      import {createRoot} from "react-dom/client"
      import {UserInputRequestDialog} from "./components/chat/UserInputRequestDialog"
      const root = createRoot(document.getElementById("root"))
      const groupName = "产品协作群"
      const request = {requestId:"scope", threadId:"group", botTaskId:"live", questions:[{
        id:"scope", header:"报告口径", question:"本周的交付报告按什么口径整理？",
        options:[{label:"按项目汇总",description:"查看每个项目的进展与风险"},
                 {label:"按负责人汇总",description:"查看每位负责人的交付情况"},
                 {label:"两种口径都保留",description:"附上项目和负责人的交叉明细"}]}]}
      const state=window.fixture={calls:0, sent:false, fail:false, answer:null}
      window.api={bots:{im:{questionGroupShare:async(task,id,send)=>{
        if(send){state.calls++;if(state.fail)throw Error("offline");state.sent=true}
        if(state.directed) return {groupName,state:state.directed,mentionNames:["张三","李四","许多字的姓名".repeat(5)]}
        return {groupName,state:state.sent?"sent":"ready"}
      }}}}
      root.render(<UserInputRequestDialog presentation="bot" request={request} onSubmit={value=>{state.answer=value;root.unmount()}} />)
    `},
    bundle: true, write: false, jsx: "automatic", alias: { "@": renderer },
    define: { "process.env.NODE_ENV": '"production"' }, plugins: [{
      name: "isolate-unrelated-workbench-store", setup(b) {
        b.onResolve({ filter: /^@\/lib\/store$/ }, () => ({ path: "store", namespace: "fixture" }))
        b.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: "export const useAppStore={getState:()=>({})}" }))
      }
    }]
  })
  const browser = await chromium.launch({ headless: true, ...(!existsSync(chromium.executablePath()) && { channel: "chrome" }) })
  try {
    const shots = process.env.BOT_QUESTION_SCREENSHOTS
    if (shots) await mkdir(shots, { recursive: true })
    for (const width of [640, 360]) {
      const page = await browser.newPage({ viewport: { width, height: 500 }, deviceScaleFactor: 2 })
      const errors: string[] = []
      page.on("pageerror", e => errors.push(e.message))
      await page.setContent('<html lang="zh-CN"><body><main class="bot-work-question-dialog" style="padding:24px;background:var(--bot-canvas)"><div id="root"></div></main></body></html>')
      await page.addStyleTag({ content: css + await readFile(join(renderer, "components/bots/bots.css"), "utf8") })
      await page.addScriptTag({ content: bundle.outputFiles[0].text })
      const menu = page.getByRole("button", { name: "更多问题操作" })
      await menu.click()
      const share = page.getByRole("menuitem", { name: /请群成员回答.*产品协作群/ })
      await share.waitFor()
      if (shots && width === 640) await page.locator("main").screenshot({ path: join(shots, "question-menu.png"), animations: "disabled" })
      await page.keyboard.press("Escape")
      await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "更多问题操作")
      await menu.click()
      await page.evaluate(() => { (window as any).fixture.fail = true })
      await share.click()
      await page.getByRole("alert").waitFor()
      await page.evaluate(() => { (window as any).fixture.fail = false })
      await menu.click()
      await share.click()
      const receipt = page.getByRole("status").filter({ hasText: "已发到「产品协作群」，等待回答" })
      await receipt.waitFor()
      await page.mouse.move(0, 0)
      if (shots && width === 360) await page.locator("main").screenshot({ path: join(shots, "question-sent.png"), animations: "disabled" })
      await menu.click()
      assert.equal(await page.getByRole("menuitem", { name: /已发到群/ }).isDisabled(), true)
      await page.keyboard.press("Escape")
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
      const update = async (status: string) => page.evaluate(status => {
        (window as any).fixture.directed = status
        window.dispatchEvent(new CustomEvent("bot-question-group-share", { detail: "scope" }))
      }, status)
      await update("sent")
      await page.getByRole("status").filter({ hasText: "@张三 @李四" }).waitFor()
      assert.equal(await menu.count(), 0)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
      if (shots) await page.locator("main").screenshot({path: join(shots, "addressed-" + width + ".png"), animations:"disabled"})
      await update("unconfirmed")
      await page.getByRole("alert").filter({hasText:"未确认群提醒"}).waitFor()
      await page.getByRole("button", { name: /^按项目汇总/ }).click()
      assert.equal(await page.evaluate(() => (window as any).fixture.answer.answers.scope.label), "按项目汇总")
      assert.deepEqual(errors, [])
      await page.close()
    }
    console.log("PASS: menu, focus, retry, sent receipt, local answer, wide and narrow layouts")
  } finally { await browser.close() }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
