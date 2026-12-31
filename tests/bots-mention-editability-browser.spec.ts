/** Real mention editors: restoring a draft or toggling availability must not invent an edit. */
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { createServer } from "node:http"
import { resolve } from "node:path"
import { build } from "esbuild"
import { chromium } from "playwright"

async function main() {
  const bundle = await build({
    stdin: {
      resolveDir: resolve("."), loader: "tsx", contents: `
import React,{useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {BotGroupMentionInput,BotPrivateMentionInput} from './src/renderer/src/components/bots/BotGroupMentionInput';
import {clearBotEditorLayout,pruneBotEditorLayouts} from './src/renderer/src/lib/bot-editor-layout';
window.electron={process:{platform:'darwin'}};
const state=window.fixture={edits:[],carets:[],editCaret:null,disabled:false,mode:'group',generation:0};
const root=createRoot(document.getElementById('root'));
function Fixture(){
 const ref=useRef(null);
 const key=JSON.stringify(['local','layout-test']);
 const bounded=new URLSearchParams(location.search).has('layout');
 const [value,setValue]=useState(()=>bounded ? JSON.parse(localStorage.getItem('fixture-text')||'{"text":"","mentions":[]}') : {text:'@Peer saved draft',mentions:[{start:0,end:5,botId:'peer',label:'Peer'}]});
 const [files,setFiles]=useState(()=>bounded?JSON.parse(localStorage.getItem('fixture-files')||'[]'):[]);
 state.selection=()=>ref.current?.selectionStart;
 state.select=(start,end)=>ref.current.setSelectionRange(start,end);
 state.replaceText=text=>setValue({text,mentions:[]});
 state.remove=id=>ref.current.removeAttachment(id);
 state.add=(id,range)=>{const next=[...files,{attachmentId:id,filename:id,size:1,content:'test'}];setFiles(next);localStorage.setItem('fixture-files',JSON.stringify(next));ref.current.insertAttachments([id],range)};
 state.accept=()=>{clearBotEditorLayout(key);setValue({text:'',mentions:[]});setFiles([]);localStorage.removeItem('fixture-text');localStorage.removeItem('fixture-files')};
 state.prune=()=>pruneBotEditorLayouts('local',[]);
 state.key=key;
 const props={...value,...(bounded?{layoutKey:key,attachments:files,updateAttachments:next=>{setFiles(next);localStorage.setItem('fixture-files',JSON.stringify(next))}}:{}),members:[],inputRef:ref,onEdit:next=>{state.edits.push(next);state.editCaret=ref.current?.selectionStart;setValue(next);if(bounded)localStorage.setItem('fixture-text',JSON.stringify(next))},onCancelReply:()=>false,onPasteFiles:()=>{}};
 props.onPasteError=message=>state.pasteError=message;
 props.onPasteInputs=()=>state.add("pasted.png");
 const input=state.mode==='group'?<BotGroupMentionInput {...props}/>:<BotPrivateMentionInput {...props} privateChat={{groups:[],files:bounded?[{id:'pick',displayPath:'picked.txt'}]:[],disabled:state.disabled,onSelectFile:(file,range)=>state.add(file.id,range),onKeyDown:()=>{},onCaret:offset=>state.carets.push(offset)}}/>;
 return <div onDrop={event=>{event.preventDefault();state.add('dropped')}}>{input}</div>;
}
state.render=()=>root.render(<Fixture key={state.mode+state.generation}/>);
state.render();`
    },
    bundle: true, write: false, format: "esm", platform: "browser", jsx: "automatic",
    alias: { "@": resolve("src/renderer/src") },
    define: { "process.env.NODE_ENV": '"production"' }
  })
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", req.url === "/entry.js" ? "text/javascript" : "text/html")
    res.end(req.url === "/entry.js" ? bundle.outputFiles[0].text
      : '<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="/entry.js"></script>')
  })
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done))
  const address = server.address()
  assert(address && typeof address !== "string")
  const browser = await chromium.launch({
    ...(existsSync(chromium.executablePath()) ? {} : { channel: process.platform === "win32" ? "msedge" : "chrome" }),
    headless: true
  })
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(5000)
    const errors: string[] = []
    page.on("pageerror", error => errors.push(error.message))
    await page.goto(`http://127.0.0.1:${address.port}`)
    for (const mode of ["group", "private"]) {
      await page.evaluate(mode => {
        const state = (window as any).fixture
        state.mode = mode; state.edits = []; state.disabled = false; state.render()
      }, mode)
      const editor = page.getByRole("textbox", { name: mode === "group" ? "群聊消息" : "私聊消息" })
      await editor.waitFor()
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
      assert.equal(await page.evaluate(() => (window as any).fixture.edits.length), 0, `${mode}: mount is not an edit`)
      if (mode === "private") {
        for (const disabled of [true, false]) {
          await page.evaluate(disabled => {
            const state = (window as any).fixture
            state.disabled = disabled; state.render()
          }, disabled)
          await page.waitForFunction(disabled => document.querySelector('[role="textbox"]')?.getAttribute("contenteditable") === String(!disabled), disabled)
          assert.equal(await page.evaluate(() => (window as any).fixture.edits.length), 0, "availability is not an edit")
        }
      }
      await editor.click()
      await page.keyboard.press("ControlOrMeta+End")
      await page.evaluate(() => { (window as any).fixture.carets = [] })
      await page.keyboard.type("X")
      await page.waitForFunction(() => (window as any).fixture.edits.length > 0)
      const edits = await page.evaluate(() => (window as any).fixture.edits)
      assert.match(edits.at(-1).text, /X/)
      assert.equal(edits.at(-1).mentions[0].botId, "peer", "real edits retain mention identity")
      if (mode === "private") {
        assert.equal(await page.evaluate(() => (window as any).fixture.carets.length), 0,
          "typing updates the draft without a redundant parent selection notification")
        assert.equal(await page.evaluate(() => (window as any).fixture.editCaret), edits.at(-1).text.length,
          "draft subscribers can read the new caret synchronously, including atomic mentions")
        await page.keyboard.press("ArrowLeft")
        await page.waitForFunction(() => (window as any).fixture.carets.length > 0)
        assert.equal(await page.evaluate(() => (window as any).fixture.carets.at(-1)), edits.at(-1).text.length - 1,
          "selection-only movement still notifies file suggestions")
      }
      await page.evaluate(() => {
        const state = (window as any).fixture
        state.edits = []; state.generation++; state.render()
      })
      await editor.waitFor()
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
      assert.equal(await page.evaluate(() => (window as any).fixture.edits.length), 0, `${mode}: reopening is not an edit`)
    }
    await page.goto(page.url().split("?")[0] + "?layout=1")
    const rich = page.getByRole("textbox")
    const atoms = rich.locator("[data-bot-attachment]")
    const parts = () => page.evaluate(() => {
      const saved = localStorage.getItem("bot-editor-v2:" + Reflect.get(window, "fixture").key)
      return JSON.parse(saved!).parts.map((part: { text?: string; attachmentId?: string }) =>
        part.text ?? part.attachmentId)
    })
    const add = (id: string) => page.evaluate(id => Reflect.get(window, "fixture").add(id), id)
    for (const mode of ["group", "private"]) {
      await page.evaluate(mode => {
        const state = Reflect.get(window, "fixture")
        state.mode = mode
        state.render()
      }, mode)
      await page.getByRole("textbox", { name: mode === "private" ? "私聊消息" : "群聊消息" }).click()
      await page.keyboard.insertText("after")
      // A native drop can arrive before the editor sees the asynchronous selectionchange.
      await rich.evaluate(element => {
        window.getSelection()!.collapse(element.querySelector("p")!.firstChild!, 0)
        const data = new DataTransfer()
        data.items.add(new File(["x"], "drop.txt", { type: "text/plain" }))
        element.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }))
      })
      assert.deepEqual(await parts(), ["dropped", "after"])
      await page.evaluate(() => Reflect.get(window, "fixture").accept())
      await atoms.waitFor({ state: "detached" })
      await rich.click()
      await add("first")
      await page.keyboard.insertText("AB")
      await rich.press("Home")
      await page.waitForFunction(() => Reflect.get(window, "fixture").selection() === 0)
      await add("second")
      await page.keyboard.insertText("x")
      assert.deepEqual(await parts(), ["first", "second", "xAB"])
      await rich.press("ArrowRight")
      await page.waitForFunction(() => Reflect.get(window, "fixture").selection() === 2)
      await add("middle-1")
      await rich.press("Home")
      await page.waitForFunction(() => Reflect.get(window, "fixture").selection() === 0)
      await rich.press("ArrowRight")
      await page.waitForFunction(() => Reflect.get(window, "fixture").selection() === 1)
      await rich.press("ArrowRight")
      await page.waitForFunction(() => Reflect.get(window, "fixture").selection() === 2)
      await add("middle-2")
      await page.keyboard.insertText("y")
      assert.deepEqual(await parts(), ["first", "second", "xA", "middle-1", "middle-2", "yB"])
      await rich.evaluate(element => {
        const left = Array.from(element.querySelector("p")!.childNodes).find(n => n.textContent === "xA")!
        window.getSelection()!.collapse(left, 2)
      })
      await page.waitForFunction(() => Reflect.get(window, "fixture").selection() === 2)
      await page.keyboard.insertText("z")
      assert.deepEqual(await parts(), ["first", "second", "xA", "middle-1", "middle-2", "zyB"])
      await rich.press("ArrowLeft")
      await page.waitForFunction(() => Reflect.get(window, "fixture").selection() === 2)
      await rich.press("Backspace")
      await page.waitForFunction(() => Reflect.get(window, "fixture").selection() === 1)
      assert.deepEqual(await parts(), ["first", "second", "x", "middle-1", "middle-2", "zyB"])
      await add("middle-3")
      await page.keyboard.insertText("k")
      assert.deepEqual(await parts(), ["first", "second", "x", "middle-1", "middle-2", "middle-3", "kzyB"])
      await page.evaluate(() => Reflect.get(window, "fixture").accept())
      await atoms.waitFor({ state: "detached" })
    }
    await page.getByRole("textbox", { name: "私聊消息" }).click()
    await add("leading")
    await page.keyboard.insertText("/bro")
    assert.deepEqual(await parts(), ["leading", "/bro"])
    await page.evaluate(() => Reflect.get(window, "fixture").replaceText(""))
    await page.waitForFunction(() => Reflect.get(window, "fixture").selection() === 0)
    assert.equal(await atoms.count(), 1)
    await page.keyboard.insertText("after")
    assert.deepEqual(await parts(), ["leading", "after"])
    await page.evaluate(() => Reflect.get(window, "fixture").accept())
    await atoms.waitFor({ state: "detached" })
    await rich.focus()
    await page.keyboard.insertText("ABCD")
    // A synthetic paste can run before the editor receives the browser's selectionchange.
    await page.evaluate(() => Reflect.get(window, "fixture").select(1, 3))
    const pasteMixed = (length: number) => rich.evaluate((element, count) => {
      const data = new DataTransfer()
      data.setData("text/plain", "X".repeat(count))
      data.items.add(new File(["image"], "test.png", { type: "image/png" }))
      element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }))
    }, length)
    await pasteMixed(29_999)
    assert.match(await page.evaluate(() => Reflect.get(window, "fixture").pasteError), /30000/)
    assert.equal(await rich.textContent(), "ABCD")
    assert.equal(await atoms.count(), 0)
    assert.equal(await page.evaluate(() => window.getSelection()?.toString()), "BC")
    await pasteMixed(29_998)
    await atoms.waitFor({ state: "attached" })
    assert.equal(await rich.locator("pre").textContent(), "X".repeat(29_998))
    await rich.press("ControlOrMeta+z")
    await atoms.waitFor({ state: "detached" })
    assert.equal(await rich.textContent(), "ABCD")
    await page.evaluate(() => Reflect.get(window, "fixture").accept())
    await rich.click()
    await page.keyboard.insertText("LEFT  RIGHT")
    await rich.press("Home")
    for (let step = 0; step < 5; step++) await rich.press("ArrowRight")
    await page.waitForFunction(() => Reflect.get(window, "fixture").selection() === 5)
    await page.evaluate(() => Reflect.get(window, "fixture").add("prior"))
    await page.keyboard.insertText("@pick")
    await page.getByText("picked.txt", { exact: true }).click()
    assert.equal(await atoms.count(), 2)
    assert.deepEqual(await parts(), ["LEFT ", "prior", "pick", " RIGHT"])
    assert.equal(await rich.textContent(), "LEFT  RIGHT")
    assert.equal(await atoms.first().isVisible(), false)
    assert.deepEqual(await atoms.allTextContents(), ["", ""])
    await page.keyboard.insertText("X")
    assert.deepEqual(await parts(), ["LEFT ", "prior", "pick", "X RIGHT"])
    await rich.press("ArrowLeft")
    await page.waitForFunction(() => Reflect.get(window, "fixture").selection() === 5)
    await rich.press("Shift+ArrowLeft")
    assert.equal(await page.evaluate(() => window.getSelection()?.toString()), " ")
    await page.waitForFunction(() => Reflect.get(window, "fixture").selection() === 4)
    await rich.press("ArrowRight")
    await page.waitForFunction(() => Reflect.get(window, "fixture").selection() === 5)
    await rich.press("Delete")
    assert.deepEqual(await parts(), ["LEFT ", "prior", "pick", " RIGHT"])
    await rich.press("Backspace")
    assert.deepEqual(await parts(), ["LEFT", "prior", "pick", " RIGHT"])
    await rich.press("ControlOrMeta+a")
    const copy = await rich.evaluate(element => {
      const data = new DataTransfer()
      element.dispatchEvent(new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true }))
      return [data.getData("text/plain"), data.getData("text/html")]
    })
    assert.equal(copy[0], "LEFT RIGHT")
    assert.doesNotMatch(copy[1], /附件|prior|pick/)
    await page.keyboard.insertText("new")
    assert.deepEqual(await parts(), ["prior", "pick", "new"])
    assert.equal(await page.evaluate(() => Reflect.get(window, "fixture").remove("prior")), true)
    assert.deepEqual(await parts(), ["pick", "new"])
    await rich.press("ControlOrMeta+z")
    assert.deepEqual(await parts(), ["prior", "pick", "new"])
    await rich.press("ControlOrMeta+Shift+z")
    assert.deepEqual(await parts(), ["pick", "new"])
    await page.evaluate(() => Reflect.get(window, "fixture").accept())
    await atoms.waitFor({ state: "detached" })
    await page.reload()
    await rich.waitFor()
    await rich.click()
    await page.evaluate(() => Reflect.get(window, "fixture").add("first.txt"))
    await atoms.waitFor({ state: "attached" })
    assert.equal(await rich.textContent(), "")
    await rich.click()
    await rich.press("Backspace")
    await rich.press("Home")
    await rich.press("Delete")
    assert.deepEqual(await parts(), ["first.txt"])
    await rich.press("End")
    await page.keyboard.insertText("甲")
    await add("middle")
    await page.keyboard.insertText("乙")
    await add("last")
    await rich.press("ControlOrMeta+a")
    const cutText = await rich.evaluate(element => {
      const data = new DataTransfer()
      element.dispatchEvent(new ClipboardEvent("cut", { clipboardData: data, bubbles: true, cancelable: true }))
      Reflect.set(window, "cutData", data)
      return data.getData("text/plain")
    })
    assert.equal(cutText, "甲乙")
    assert.deepEqual(await parts(), ["first.txt", "last"])
    await rich.evaluate(element => element.dispatchEvent(new ClipboardEvent("paste", {
      clipboardData: Reflect.get(window, "cutData"), bubbles: true, cancelable: true
    })))
    assert.deepEqual(await parts(), ["first.txt", "甲", "middle", "乙", "last"])
    await rich.press("ControlOrMeta+a")
    await rich.press("Backspace")
    assert.deepEqual(await parts(), ["first.txt", "middle", "last"])
    await page.evaluate(() => Reflect.get(window, "fixture").accept())
    await atoms.waitFor({ state: "detached" })
    await rich.press("ControlOrMeta+z")
    assert.equal(await atoms.count(), 0, "accepting a file-only draft also resets undo")
    await rich.click()
    await page.keyboard.insertText("abcd")
    await rich.press("Home")
    await rich.press("ArrowRight")
    await page.waitForFunction(() => Reflect.get(window, "fixture").selection() === 1)
    await page.evaluate(() => Reflect.get(window, "fixture").add("second.txt"))
    await atoms.waitFor({ state: "attached" })
    await rich.evaluate(element => {
      const textNode = Array.from(element.querySelector("p")!.childNodes).find(node => node.nodeType === Node.TEXT_NODE)!
      const selection = window.getSelection()!
      selection.setBaseAndExtent(textNode, 1, textNode, 1)
    })
    await page.waitForFunction(() => Reflect.get(window, "fixture").selection() === 1)
    const selection = await page.evaluate(() => Reflect.get(window, "fixture").selection())
    await page.reload()
    await atoms.waitFor({ state: "attached" })
    await page.waitForFunction(expected => Reflect.get(window, "fixture").selection() === expected, selection)
    await page.evaluate(() => Reflect.get(window, "fixture").accept())
    await atoms.waitFor({ state: "detached" })
    await rich.click()
    await page.keyboard.insertText("abcd")
    await page.reload()
    await rich.waitFor()
    assert.equal(await rich.innerText(), "abcd")
    assert.equal(await atoms.count(), 0, "retyping the accepted text never revives its old files")
    await page.evaluate(() => Reflect.get(window, "fixture").add("third.txt"))
    await atoms.waitFor({ state: "attached" })
    await page.evaluate(() => localStorage.removeItem("fixture-files"))
    await page.reload()
    await rich.waitFor()
    assert.equal(await atoms.count(), 0, "a stale sidecar cannot authorize a restored atom")
    await page.evaluate(() => Reflect.get(window, "fixture").prune())
    assert.equal(await page.evaluate(() => localStorage.getItem("bot-editor-v2:"+Reflect.get(window, "fixture").key)), null)
    await page.evaluate(() => {
      const state = Reflect.get(window, "fixture")
      state.mode = "private"
      state.render()
    })
    await page.getByRole("textbox", { name: "私聊消息" }).waitFor()
    await page.addStyleTag({ path: resolve("src/renderer/src/components/bots/bots.css") })
    await page.addStyleTag({ content: "#root{padding-top:340px;overflow:hidden}" })
    await rich.click()
    await rich.press("End")
    await page.keyboard.insertText(" @")
    const choices = page.getByRole("listbox", { name: "提及 Bot、群或文件" })
    await choices.waitFor()
    for (const width of [1200, 320]) {
      await page.setViewportSize({ width, height: 550 })
      const bounds = await page.locator(".bot-private-input").boundingBox()
      const menu = await choices.boundingBox()
      assert(bounds && menu && menu.x >= bounds.x && menu.x + menu.width <= bounds.x + bounds.width)
    }
    await rich.press("Escape")
    await choices.waitFor({ state: "hidden" })
    assert.deepEqual(errors, [])
    console.log("PASS: group/private restored mention drafts, disabled/enabled transitions, real typing and remount")
  } finally {
    await browser.close()
    await new Promise<void>(done => server.close(() => done()))
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
