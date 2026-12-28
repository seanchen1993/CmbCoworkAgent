/** Real Bot creation/edit controls and catalog; synthetic persistence, no user data or models. */
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { compile } from "@tailwindcss/node"
import { Scanner } from "@tailwindcss/oxide"
import { build } from "esbuild"
import { chromium, type Page } from "playwright"
import type { BotDefinition, CreateBotInput, UpdateBotInput } from "../src/shared/bots/contracts"

type FixtureWindow = Window & {
  fixture: {
    saved: BotDefinition | null
    creates: CreateBotInput[]
    updates: UpdateBotInput[]
    fail: boolean
    failCatalog: boolean
    failConnectors: boolean
    connectors: { id: string; name: string; enabled: boolean }[]
    invalidate(): void
  }
}

async function checkConnectorSelection(page: Page) {
  const shots = process.env.BOT_CONNECTOR_SCREENSHOTS
  if (shots) await mkdir(shots, { recursive: true })
  const capture = async (name: string) => {
    if (shots) {
      await page.getByRole("dialog").screenshot({
        path: join(shots, name + ".png"), animations: "disabled"
      })
    }
  }
  const open = page.getByRole("button", { name: "设置连接应用" })
  const dialog = page.getByRole("dialog", { name: "连接应用" })
  const search = dialog.getByRole("searchbox", { name: "搜索应用" })
  const all = dialog.getByRole("switch", { name: "使用全部已启用应用" })
  const bot = (name: string) =>
    dialog.getByRole("checkbox", { name: "允许 Bot 使用 " + name, exact: true })
  const group = (name: string) =>
    dialog.getByRole("checkbox", { name: "允许招乎群使用 " + name, exact: true })
  const done = dialog.getByRole("button", { name: "完成" })
  const checkLayout = async () => {
    await dialog.evaluate((el) => Promise.allSettled(el.getAnimations().map((a) => a.finished)))
    const size = await dialog.evaluate((el) => ({
      scroll: el.scrollWidth,
      width: el.clientWidth,
      viewport: innerWidth
    }))
    assert.ok(size.scroll <= size.width + 1 && size.width <= size.viewport, JSON.stringify(size))
    assert.ok(await done.evaluate((el) => el.getBoundingClientRect().bottom <= innerHeight))
  }

  await open.scrollIntoViewIfNeeded()
  await capture("bot-settings")
  await open.click()
  assert.equal(await all.isChecked(), false)
  assert.equal(await group("Atlas 文档").isDisabled(), true)
  await bot("Atlas 文档").press("Space")
  await group("Atlas 文档").press("Space")
  await checkLayout()
  await capture("connector-list")
  const searchTop = await search.evaluate((el) => el.getBoundingClientRect().top)
  await bot("Catalog 003").scrollIntoViewIfNeeded()
  await dialog.getByRole("button", { name: "下一页" }).click()
  assert.equal(await bot("Atlas 文档").count(), 0)
  await dialog.getByRole("button", { name: "上一页" }).click()
  assert.equal(await bot("Atlas 文档").isChecked(), true)
  assert.equal(await group("Atlas 文档").isChecked(), true)
  await search.fill("catalog 120")
  await search.press("Enter")
  await bot("Catalog 120").check()
  await search.fill("Git 服务")
  assert.equal(await bot("Git 服务").count(), 2)
  await bot("Git 服务").first().check()
  assert.equal(await bot("Git 服务").last().isChecked(), false)
  await search.fill("停用")
  assert.equal(await bot("已停用的应用").isDisabled(), true)
  await search.fill("不存在的应用")
  assert.equal(await dialog.getByRole("checkbox").count(), 0)
  await dialog.getByRole("status").filter({ hasText: "没有匹配" }).waitFor()
  await checkLayout()
  assert.ok(
    Math.abs((await search.evaluate((el) => el.getBoundingClientRect().top)) - searchTop) < 2
  )
  await capture("connector-no-match")
  await dialog.getByRole("button", { name: "清空搜索" }).click()
  await dialog.getByRole("button", { name: /^已选\s*3/ }).click()
  assert.equal(await bot("Git 服务").count(), 1)
  assert.equal(await bot("Catalog 120").isChecked(), true)
  // Removing an item in this filtered view immediately unmounts its checkbox.
  await bot("Git 服务").click()
  await dialog.getByRole("button", { name: "已选 2" }).waitFor()
  await page.setViewportSize({ width: 360, height: 640 })
  await checkLayout()
  await capture("connector-selected-narrow")
  await done.click()
  await dialog.waitFor({ state: "hidden" })
  assert.equal(await page.evaluate(() => (window as FixtureWindow).fixture.creates.length), 0)
  await open.click()
  await search.fill("超长")
  await page.evaluate(() => document.documentElement.classList.add("dark"))
  await checkLayout()
  await capture("connector-long-name-dark")
  await page.evaluate(() => document.documentElement.classList.remove("dark"))
  await search.clear()
  await checkLayout()
  await capture("connector-list-narrow")
  await all.click()
  assert.equal(await bot("Calendar 日程").isChecked(), true)
  assert.equal(await group("Calendar 日程").isChecked(), false)
  await group("Board 项目管理").check()
  await all.click()
  assert.equal(await bot("Calendar 日程").isChecked(), false)
  assert.equal(await bot("Board 项目管理").isChecked(), true)
  assert.equal(await bot("Atlas 文档").isChecked(), true)
  await bot("Atlas 文档").uncheck()
  assert.equal(await group("Atlas 文档").isChecked(), false)
  await all.click()
  await dialog.getByRole("button", { name: "取消" }).click()
  await page.setViewportSize({ width: 1280, height: 820 })
}

async function checkConnectorEdits(page: Page) {
  const open = page.getByRole("button", { name: "设置连接应用" })
  const dialog = page.getByRole("dialog", { name: "连接应用" })
  const all = dialog.getByRole("switch", { name: "使用全部已启用应用" })
  const save = page.getByRole("button", { name: "保存", exact: true })
  const edit = page.getByRole("button", { name: "重新编辑" })
  await page.evaluate(() => {
    const f = (window as FixtureWindow).fixture
    f.failConnectors = true
    f.connectors = f.connectors.filter((row) => row.id !== "atlas")
    f.connectors.find((row) => row.id === "catalog-120")!.enabled = false
  })
  await edit.click()
  await open.click()
  await dialog.getByRole("alert").filter({ hasText: "应用列表加载失败" }).waitFor()
  await page.evaluate(() => {
    ;(window as FixtureWindow).fixture.failConnectors = false
  })
  await dialog.getByRole("button", { name: "重试" }).click()
  await dialog.getByRole("button", { name: "已选 2" }).click()
  const removed = dialog.getByRole("checkbox", { name: /允许 Bot 使用 已移除/ })
  assert.equal(await removed.isChecked(), true)
  assert.equal(
    await dialog.getByRole("checkbox", { name: /允许招乎群使用 已移除/ }).isChecked(),
    true
  )
  await removed.click()
  const disabled = dialog.getByRole("checkbox", { name: "允许 Bot 使用 Catalog 120" })
  assert.equal(await disabled.isChecked(), true)
  await disabled.click()
  await dialog.getByRole("status").filter({ hasText: "还没有选择" }).waitFor()
  await dialog.getByRole("button", { name: "完成" }).click()
  await save.click()
  await edit.waitFor()
  const none = await page.evaluate(() => (window as FixtureWindow).fixture.saved!)
  assert.deepEqual(none.allowedConnectorIds, [])
  assert.deepEqual(none.groupConnectorIds, [])

  await page.evaluate(() => {
    const f = (window as FixtureWindow).fixture
    delete f.saved!.allowedConnectorIds
    delete f.saved!.groupConnectorIds
    f.connectors = []
  })
  await edit.click()
  await open.click()
  assert.equal(await all.isChecked(), true)
  await dialog.getByRole("status").filter({ hasText: "暂无应用" }).waitFor()
  await dialog.getByRole("button", { name: "不使用应用" }).click()
  assert.equal(await all.isChecked(), false)
  await page.keyboard.press("Escape")
  await open.click()
  assert.equal(await all.isChecked(), true)
  await dialog.getByRole("button", { name: "完成" }).click()
  await save.click()
  await edit.waitFor()
  const legacy = await page.evaluate(() => (window as FixtureWindow).fixture.saved!)
  assert.equal(legacy.allowedConnectorIds, null)
  assert.deepEqual(legacy.groupConnectorIds, [])

  await page.evaluate(() => {
    const f = (window as FixtureWindow).fixture
    f.saved!.groupConnectorIds = ["paused"]
    f.connectors = [{ id: "paused", name: "停用应用", enabled: false }]
  })
  await edit.click()
  await open.click()
  await dialog.getByRole("button", { name: "已选 1" }).click()
  await dialog.getByText("招乎群已授权 1 个应用，当前可用 0 个。").waitFor()
  await dialog.getByRole("checkbox", { name: "允许招乎群使用 停用应用" }).click()
  await dialog.getByRole("button", { name: "完成" }).click()
  await save.click()
  await edit.waitFor()
  assert.deepEqual(
    await page.evaluate(() => (window as FixtureWindow).fixture.saved!.groupConnectorIds),
    []
  )
}

async function main() {
  const result = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: "tsx",
      contents: `
import React,{useState} from "react";
import {createRoot} from "react-dom/client";
import {BotEditor} from "./src/renderer/src/components/bots/BotEditor";
import {configureAppCatalogLoaders,invalidateSkillCatalog} from "./src/renderer/src/lib/app-catalog-cache";
const f=window.fixture={saved:null,creates:[],updates:[],fail:false,failCatalog:false,failConnectors:false,invalidate:invalidateSkillCatalog};
const app=(id,name,kind="remote",enabled=true)=>({id,name,kind,enabled});
f.connectors=[
  app("atlas","Atlas 文档"),app("board","Board 项目管理","stdio"),app("calendar","Calendar 日程"),
  app("drive","Drive 云盘"),app("git-east","Git 服务"),app("git-west","Git 服务","stdio"),
  app("logs","Logs 监控"),app("long","超长应用名称 "+"ProjectKnowledgeBase".repeat(6)),
  app("disabled","已停用的应用","remote",false),
  ...Array.from({length:120},(_,i)=>app("catalog-"+(i+1),"Catalog "+String(i+1).padStart(3,"0")))
];
window.api={mcp:{listForBots:async()=>{if(f.failConnectors)throw new Error("offline");return f.connectors}}};
const skill=name=>({name,id:name,path:"/synthetic/"+name+"/SKILL.md",description:name+" fixture"});
configureAppCatalogLoaders({skills:async()=>{if(f.failCatalog)throw new Error("offline");return {
 localSkills:[skill("review"),skill("deploy"),skill("disabled"),skill("devclaw-in-app-browser")],pluginSkills:[{...skill("review"),id:"plugin/review",pluginId:"plugin"}],disabledSkillIds:["disabled"]
}},plugins:async()=>[]});
const client={hostId:"local",
 create:async input=>{f.creates.push(input);return {...input,id:"a",hostId:"local",threadId:"t",archived:false,version:1,createdAt:1,updatedAt:1}},
 update:async input=>{f.updates.push(input);if(f.fail){f.fail=false;throw new Error("请先停止当前任务，再修改 Bot")};return {...f.saved,...input,version:input.expectedVersion+1}}
};
function App(){const [open,setOpen]=useState(true),[bot,setBot]=useState(null),[key,setKey]=useState(0);
 const edit=()=>{setBot(f.saved);setKey(v=>v+1);setOpen(true)};
 if(!open)return <><button onClick={edit}>重新编辑</button><button onClick={()=>{f.saved.allowedSkillNames=["missing-template-skill","devclaw-in-app-browser"];edit()}}>载入模板选择</button></>
 return <BotEditor key={key} client={client} bot={bot} onClose={()=>setOpen(false)} onSaved={saved=>{f.saved=saved;setOpen(false)}}/>}
createRoot(document.getElementById("root")).render(<App/>);
`
    },
    plugins: [
      {
        name: "synthetic-shell",
        setup(build) {
          const mocks: Record<string, string> = {
            "@/lib/store":
              "const state={models:[],pluginVersion:0,loadModels:async()=>{}};export const useAppStore=Object.assign(select=>select(state),{getState:()=>state});",
            "@/components/chat/CustomModelDialog": "export const CustomModelDialog=()=>null;"
          }
          build.onResolve({ filter: /.*/ }, (args) =>
            args.path in mocks ? { path: args.path, namespace: "fixture" } : undefined
          )
          build.onLoad({ filter: /.*/, namespace: "fixture" }, (args) => ({
            contents: mocks[args.path],
            loader: "tsx"
          }))
        }
      }
    ],
    bundle: true,
    loader: { ".svg": "dataurl" },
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
    const page = await browser.newPage({
      viewport: { width: 1280, height: 820 },
      reducedMotion: "reduce"
    })
    page.setDefaultTimeout(8000)
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await page.setContent(
      '<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>'
    )
    const base = resolve("src/renderer/src")
    const sheet = await compile(await readFile(join(base, "index.css"), "utf8"), {
      base,
      onDependency: () => undefined
    })
    const classes = new Scanner({ sources: [{ base, pattern: "**/*.tsx", negated: false }] }).scan()
    await page.addStyleTag({ content: sheet.build(classes) })
    await page.addStyleTag({ path: join(base, "components/bots/bots.css") })
    await page.addScriptTag({ content: result.outputFiles[0].text })
    await page.getByRole("textbox", { name: "Bot 名称" }).fill("Reviewer")
    await page.getByRole("button", { name: "更多设置" }).click()
    await checkConnectorSelection(page)
    const setting = page.getByRole("combobox", { name: "技能范围" })
    assert.equal(await setting.inputValue(), "all")
    await setting.selectOption("selected")
    await page.getByRole("checkbox", { name: /^review/ }).check()
    assert.equal(await page.getByRole("checkbox", { name: /^devclaw-in-app-browser/ }).count(), 0)
    assert.equal(await page.getByRole("checkbox", { name: /^review/ }).count(), 1)
    assert.equal(await page.getByRole("checkbox", { name: /^disabled/ }).isDisabled(), true)
    await page.getByRole("button", { name: "创建", exact: true }).click()
    await page.waitForFunction(() => !!(window as FixtureWindow).fixture.saved)
    const created = await page.evaluate(() => (window as FixtureWindow).fixture.creates[0])
    assert.deepEqual(created.allowedConnectorIds?.sort(), ["atlas", "catalog-120"])
    assert.deepEqual(created.groupConnectorIds, ["atlas"])
    assert.deepEqual(created.allowedSkillNames, ["review"])
    await page.getByRole("button", { name: "重新编辑" }).click()
    assert.equal(await setting.inputValue(), "selected")
    assert.equal(await page.getByRole("checkbox", { name: /^review/ }).isChecked(), true)
    await page.getByRole("checkbox", { name: /^review/ }).uncheck()
    await page.evaluate(() => {
      ;(window as FixtureWindow).fixture.fail = true
    })
    await page.getByRole("button", { name: "保存", exact: true }).click()
    await page.getByRole("alert").filter({ hasText: "请先停止当前任务" }).waitFor()
    assert.deepEqual(
      await page.evaluate(() => (window as FixtureWindow).fixture.saved?.allowedSkillNames),
      ["review"]
    )
    await page.getByRole("button", { name: "保存", exact: true }).click()
    await page.waitForFunction(
      () => (window as FixtureWindow).fixture.saved?.allowedSkillNames?.length === 0
    )
    await page.getByRole("button", { name: "载入模板选择" }).click()
    await page.getByRole("checkbox", { name: /^missing-template-skill/ }).waitFor()
    assert.equal(await page.getByRole("checkbox", { name: /^devclaw-in-app-browser/ }).count(), 0)
    assert.ok(await page.getByText(/已选择 1 项/).isVisible())
    assert.equal(
      await page.getByRole("checkbox", { name: /^missing-template-skill/ }).isChecked(),
      true
    )
    await page.evaluate(() => {
      const f = (window as FixtureWindow).fixture
      f.failCatalog = true
      f.invalidate()
    })
    await page.getByRole("alert").filter({ hasText: "技能列表加载失败" }).waitFor()
    await page.getByRole("button", { name: "保存", exact: true }).click()
    await page.waitForFunction(() => (window as FixtureWindow).fixture.updates.length === 3)
    assert.deepEqual(
      await page.evaluate(() => (window as FixtureWindow).fixture.saved?.allowedSkillNames),
      ["missing-template-skill", "devclaw-in-app-browser"]
    )
    await page.getByRole("button", { name: "重新编辑" }).click()
    await setting.selectOption("all")
    await page.getByRole("button", { name: "保存", exact: true }).click()
    await page.waitForFunction(
      () => (window as FixtureWindow).fixture.saved?.allowedSkillNames === null
    )
    await checkConnectorEdits(page)
    assert.deepEqual(errors, [])
    console.log(
      "Bot skill and connector settings: create/edit, search, paging, keyboard, group grants, legacy, disabled/missing items and retry passed"
    )
  } finally {
    await browser.close()
  }
}
void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
