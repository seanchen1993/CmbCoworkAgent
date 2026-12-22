/** Real memory controls with synthetic transport; never uses the user's Bots or model. */
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { build } from "esbuild"
import { chromium } from "playwright"
import type { BotDefinition, UpdateBotInput } from "../src/shared/bots/contracts"

type FixtureWindow = Window & {
  fixture: { bots: BotDefinition[]; updates: UpdateBotInput[]; fail: boolean; actions: unknown[][] }
}

async function main() {
  const result = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: "tsx",
      contents: `
import React, {useState} from "react";
import {createRoot} from "react-dom/client";
import {BotMemoryPanel} from "./src/renderer/src/components/bots/BotMemoryPanel";
import {BotSchedulePanel} from "./src/renderer/src/components/bots/BotSchedulePanel";
const base={hostId:"local",threadId:"thread",name:"Synthetic Bot",instructions:"Synthetic role",modelRef:null,color:"#123456",archived:false,version:1,createdAt:1,updatedAt:1};
const f=window.fixture={bots:[{...base,id:"a"},{...base,id:"b",memoryMode:"disabled"}],updates:[],fail:false,actions:[]};
function App(){
  const [selected,select]=useState(0),[bots,setBots]=useState(f.bots);
  const [project,setProject]=useState(null),[schedules,setSchedules]=useState([]);
  const [client]=useState(()=>({
    hostId:"local",
    listMemory:async (id,groupId,thread)=>{
      if(!thread) return [{id:"fact",name:"Saved preference "+id,content:"Durable content "+id,version:"v1"}];
      f.actions.push(["list",groupId,thread]);
      return [{id:"prior",name:"Project "+thread,content:"Previous content",scope:{kind:"group",groupId},version:"v2"}];
    },
    writeMemory:async (id,input,thread)=>f.actions.push(["write",input.scope,thread]),
    saveSchedule:async (id,input,edit,binding)=>{
      f.actions.push(["save",id,edit?.projectMainThreadId ?? binding?.projectMainThreadId]);
      setSchedules([{...input,botId:id,id:"routine",timezone:"UTC",nextRunAt:null,version:1}]);
    },
    removeSchedule:async (id,version,thread)=>{f.actions.push(["remove",id,thread]);setSchedules([])},
    subscribe:()=>()=>{},
    update:async input=>{
      f.updates.push(input);
      if(f.fail) {f.fail=false;throw new Error("请先停止当前任务，再修改 Bot")}
      const bot=f.bots.find(bot=>bot.id===input.id);
      if(bot.version!==input.expectedVersion) throw new Error("Bot 已被修改，请刷新后重试");
      const saved={...bot,...input,version:bot.version+1};
      f.bots=f.bots.map(bot=>bot.id===input.id?saved:bot);
      setBots(f.bots);
      return saved;
    }
  }));
  return <><button onClick={()=>select(selected===0?1:0)}>切换测试 Bot</button>
    <button onClick={()=>setProject(project==="alpha"?"beta":"alpha")}>切换测试项目</button>
    <BotMemoryPanel key={project ?? bots[selected].id} bot={bots[selected]} client={client} peers={bots}
      projectMainThreadId={project ?? undefined} groupId={project?"space:"+project:undefined}/>
    {project && <BotSchedulePanel key={"routine-"+project} projectMainThreadId={project} botId={bots[selected].id}
      schedules={schedules} client={client}/>}
  </>;
}
createRoot(document.getElementById("root")).render(<App/>);
`
    },
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    alias: { "@": process.cwd() + "/src/renderer/src" },
    define: { "process.env.NODE_ENV": '"production"' }
  })
  const browser = await chromium.launch({
    ...(!existsSync(chromium.executablePath()) ? { channel: "chrome" } : {}),
    headless: true
  })
  try {
    const page = await browser.newPage({ viewport: { width: 420, height: 760 } })
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await page.route("https://bots.test/**", route => route.fulfill({ body: '<div id="root"></div>', contentType: "text/html" }))
    await page.goto("https://bots.test/")
    await page.addScriptTag({ content: result.outputFiles[0].text })
    const setting = page.getByRole("switch", { name: "Bot 长期记忆" })
    await setting.waitFor()
    assert.equal(await setting.isChecked(), true)
    assert.equal(await page.getByText("跟随全局", { exact: true }).count(), 0)
    await setting.click()
    await page.waitForFunction(
      () => (window as FixtureWindow).fixture.bots[0].memoryMode === "disabled"
    )
    assert.equal(await setting.isChecked(), false)
    const saved = await page.evaluate(() => (window as FixtureWindow).fixture.updates[0])
    assert.equal(saved.id, "a")
    assert.equal(saved.memoryMode, "disabled")
    assert.equal(saved.expectedVersion, 1)
    assert.equal(saved.instructions, "Synthetic role")

    await page.getByRole("button", { name: "切换测试 Bot" }).click()
    await page.getByText("Saved preference b", { exact: true }).waitFor()
    assert.equal(await setting.isChecked(), false)
    await page.getByRole("button", { name: "编辑 Saved preference b" }).click()
    assert.equal(await page.locator("textarea").inputValue(), "Durable content b")
    await page.getByRole("button", { name: "取消", exact: true }).click()
    await page.getByRole("button", { name: "切换测试 Bot" }).click()
    await page.getByText("Saved preference a", { exact: true }).waitFor()
    assert.equal(await setting.isChecked(), false)

    await page.evaluate(() => {
      ;(window as FixtureWindow).fixture.fail = true
    })
    await setting.click()
    await page.getByRole("alert").filter({ hasText: "请先停止当前任务" }).waitFor()
    assert.equal(await setting.isChecked(), false)
    await setting.focus()
    await page.keyboard.press("Space")
    await page.waitForFunction(
      () => (window as FixtureWindow).fixture.bots[0].memoryMode === "enabled"
    )
    assert.equal(await setting.isChecked(), true)
    assert.equal(await page.getByText("Saved preference a", { exact: true }).count(), 1)
    await page.getByRole("button", { name: "切换测试 Bot" }).click()
    await page.getByText("Saved preference b", { exact: true }).waitFor()
    assert.equal(await setting.isChecked(), false)
    await page.setViewportSize({ width: 340, height: 640 })
    const switchProject = page.getByRole("button", { name: "切换测试项目" })
    await switchProject.click()
    await page.getByText("Project alpha", { exact: true }).waitFor()
    await page.getByRole("button", { name: "添加记忆" }).click()
    assert.equal(await page.getByRole("combobox", { name: "记忆使用范围" }).innerText(), "项目内")
    await page.getByLabel("名称").fill("Alpha preference")
    await page.getByLabel("内容").fill("Project preference")
    await page.getByRole("button", { name: "保存" }).click()
    await page.getByText("Project alpha", { exact: true }).waitFor()
    await page.getByRole("button", { name: "创建例行任务" }).click()
    const dialog = page.getByRole("dialog")
    await dialog.getByLabel("名称").fill("Alpha schedule")
    await dialog.getByLabel("工作内容").fill("Review updates")
    await dialog.getByRole("button", { name: "保存" }).click()
    await page.getByRole("button", { name: "暂停例行任务" }).click()
    await page.getByRole("button", { name: "编辑例行任务" }).click()
    await dialog.getByRole("button", { name: "删除", exact: true }).click()
    await dialog.getByRole("button", { name: "确认删除" }).click()
    await switchProject.click()
    await page.getByText("Project beta", { exact: true }).waitFor()
    assert.equal(await page.getByText("Project alpha", { exact: true }).count(), 0)
    const actions = await page.evaluate(() => (window as FixtureWindow).fixture.actions)
    assert.deepEqual(actions.filter(([name]) => name !== "list"), [
      ["write", { kind: "group", groupId: "space:alpha" }, "alpha"],
      ["save", "b", "alpha"], ["save", "b", "alpha"], ["remove", "routine", "alpha"]
    ])
    assert.deepEqual(actions.at(-1), ["list", "space:beta", "beta"])
    assert.deepEqual(errors, [])
    console.log(
      "Bot memory settings: default on, toggling, isolation, retained entries and failed save passed"
    )
  } finally {
    await browser.close()
  }
}
void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
