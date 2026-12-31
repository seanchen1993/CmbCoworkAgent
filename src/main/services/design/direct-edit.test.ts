import { describe, it, expect, vi } from "vitest"
import { DatabaseSync } from "node:sqlite"
import { NativeSqliteAdapter } from "../../db/native-sqlite-adapter"
import { DesignRunManager } from "./run-manager"
import { DesignSessionStore } from "./session-store"
import { createDesignState } from "../../../shared/managed-design-session"
import {
  readTweakDeclaration,
  reconcileTweaks,
  materializeTweaks,
  effectiveTweaks
} from "../../../shared/design-tweaks"
import { applyDirectEdit, inspectEditableSource, prepareEditableSource } from "./direct-edit"
import type { DesignEditCommand, DesignEditableNode } from "../../../shared/design-edit"

const page = (body: string, head = "") =>
  `<!doctype html><html><head>${head}</head><body>${body}</body></html>`
const command = (
  node: DesignEditableNode,
  type: "set_text" | "delete_node",
  value = "",
  revision = 0
): DesignEditCommand => ({
  protocol: "design-edit/1",
  commandId: crypto.randomUUID(),
  baseRevision: revision,
  variationId: null,
  operations:
    type === "set_text"
      ? [{ type, nodeId: node.id, expectedHash: node.hash, textSlotId: node.text[0].id, value }]
      : [{ type, nodeId: node.id, expectedHash: node.hash }]
})

describe("direct design source editing", () => {
  it("moves a block between siblings, rejects stale/cross-container destinations, and saves without a hidden browser", async () => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    try {
      const validate = vi.fn()
      const manager = new DesignRunManager(new DesignSessionStore(db), {
        execute: vi.fn(), abort: vi.fn(), finalize: (event) => event, publish: vi.fn(), validateDirectEdit: validate
      })
      manager.create({ id: "ds_move", meta: { id: "ds_move", title: "move", createdAt: 1, updatedAt: 1 }, workspacePath: null,
        state: { ...createDesignState(), html: page('<main><article>A</article><article>B</article><article>C</article></main><aside><p>outside</p></aside>') } })
      const doc = await manager.inspectEditable("ds_move")
      const a = doc.nodes.find((n) => n.tagName === "article" && n.label === "A")!
      const b = doc.nodes.find((n) => n.tagName === "article" && n.label === "B")!
      const c = doc.nodes.find((n) => n.tagName === "article" && n.label === "C")!
      const operation = { type: "move_node" as const, nodeId: c.id, expectedHash: c.hash, targetId: b.id, targetHash: b.hash, placement: "before" as const }
      const edit = { ...command(c, "delete_node", "", doc.revision), operations: [operation] }
      const original = manager.get("ds_move").state.html
      expect(() => applyDirectEdit(original, null, { ...edit, operations: [{ ...operation, targetHash: "stale" }] })).toThrow()
      const outside = doc.nodes.find((n) => n.tagName === "p")!
      expect(() => applyDirectEdit(original, null, { ...edit, operations: [{ ...operation, targetId: outside.id, targetHash: outside.hash }] })).toThrow("同一容器")
      const saved = await manager.edit("ds_move", edit)
      const order = inspectEditableSource(saved.state.html, 1).nodes.filter((n) => n.tagName === "article").map((n) => n.id)
      expect(order).toEqual([a.id, c.id, b.id])
      expect(validate).not.toHaveBeenCalled()
      expect(saved.state.canUndoPatch).toBe(true)
    } finally { db.close() }
  })
  it("persists a drag translation without replacing transforms, layout or child nodes", () => {
    const html = prepareEditableSource(page('<article style="transform:rotate(5deg);padding:20px"><span>卡片</span></article><p>保留</p>'))
    const node = inspectEditableSource(html, 0).nodes.find((n) => n.tagName === "article")!
    const after = applyDirectEdit(html, null, {
      ...command(node, "delete_node"),
      operations: [{ type: "set_style", nodeId: node.id, expectedHash: node.hash,
        declarations: { translate: "calc(0px + 50px) calc(0px + 30px) !important" } }]
    })
    expect(after.mode).toBe("live")
    expect(after.html).toContain("transform:rotate(5deg)")
    expect(after.html).toContain("padding:20px")
    expect(after.html).toContain("translate:calc(0px + 50px) calc(0px + 30px) !important")
    expect(inspectEditableSource(after.html, 1).nodes.map((n) => n.id)).toEqual(inspectEditableSource(html, 0).nodes.map((n) => n.id))
  })
  it("persists gradient declarations in one edit and rejects resource-bearing styles", () => {
    const html = prepareEditableSource(page('<article><span>渐变文字</span></article><p>保留</p>'))
    const node = inspectEditableSource(html, 0).nodes.find(n => n.tagName === "span")!
    const apply = (declarations: Record<string, string>) => applyDirectEdit(html, null, {
      ...command(node, "delete_node"),
      operations: [{ type: "set_style", nodeId: node.id, expectedHash: node.hash, declarations }]
    })
    const gradient = "linear-gradient(45deg, rgba(255, 0, 0, .5) 0%, rgb(0, 0, 255) 100%)"
    const result = apply({ "background-image": gradient, "background-clip": "text",
      "-webkit-background-clip": "text", "-webkit-text-fill-color": "transparent", "border-image": gradient + " 1" })
    expect(result.html).toContain("background-image:" + gradient)
    expect(result.html).toContain("-webkit-text-fill-color:transparent")
    expect(result.html).toContain("渐变文字")
    expect(() => apply({ "background-image": "url(https://example.test/a.png)" })).toThrow()
    expect(() => apply({ "background-image": "linear-gradient(red, blue);color:black" })).toThrow()
    expect(() => apply({ "-webkit-background-clip": "url(https://example.test/a)" })).toThrow()
    expect(() => apply({ "background-image": "u\\72l(https://example.test/a)" })).toThrow()
  })

  it("preserves icon, scripts and unrelated source while editing a text slot", () => {
    const html = prepareEditableSource(
      page(
        '<button id="save"><svg viewBox="0 0 10 10"><path d="M0 0"/></svg>保存</button><p>other</p><script>window.runs=1</script>'
      )
    )
    const doc = inspectEditableSource(html, 0)
    const button = doc.nodes.find((n) => n.tagName === "button")!
    const after = applyDirectEdit(html, null, command(button, "set_text", '<中文 & "文字">')).html
    expect(after).toContain('&lt;中文 &amp; "文字"&gt;')
    expect(after).toContain('<svg viewBox="0 0 10 10"')
    expect(after.slice(after.indexOf("<p "))).toBe(html.slice(html.indexOf("<p ")))
    expect(
      inspectEditableSource(after, 1).nodes.find((n) => n.id === button.id)?.text[0].value
    ).toBe('<中文 & "文字">')
  })
  it("keeps surviving IDs after deleting siblings, rejects stale content and scopes variations", () => {
    const html = prepareEditableSource(
      page(
        '<div id="variation-a"><section><p>first</p><p>second</p></section></div><div id="variation-b"><p>third</p></div>'
      )
    )
    expect(prepareEditableSource(html)).toBe(html)
    const nodes = inspectEditableSource(html, 0).nodes
    const first = nodes.find((n) => n.label === "first" && n.tagName === "p")!
    const second = nodes.find((n) => n.label === "second" && n.tagName === "p")!
    const after = applyDirectEdit(html, null, command(first, "delete_node")).html
    expect(
      inspectEditableSource(after, 1).nodes.find((n) => n.label === "second" && n.tagName === "p")
        ?.id
    ).toBe(second.id)
    expect(() => applyDirectEdit(after, null, command(first, "delete_node"))).toThrow()
    expect(() =>
      applyDirectEdit(html, null, { ...command(first, "delete_node"), variationId: "b" })
    ).toThrow("当前方案")
    expect(after).toContain("third")
  })
  it("edits JSX literals and removes JSX children without changing script logic", () => {
    let html = prepareEditableSource(
      page(
        '<div id="root"></div><script type="text/babel">const App=()=> <main><h1>原标题</h1><button><svg/>保存</button><p>删除我</p></main>;ReactDOM.createRoot(document.getElementById("root")).render(<App/>);</script>'
      )
    )
    expect(prepareEditableSource(html)).toBe(html)
    const heading = inspectEditableSource(html, 0).nodes.find(
      (n) => n.source === "jsx" && n.tagName === "h1"
    )!
    const result = applyDirectEdit(html, null, command(heading, "set_text", "修改后"))
    expect(result.mode).toBe("reload")
    expect(result.html).toContain('{"修改后"}')
    html = result.html
    const paragraph = inspectEditableSource(html, 1).nodes.find(
      (n) => n.source === "jsx" && n.tagName === "p"
    )!
    html = applyDirectEdit(html, null, command(paragraph, "delete_node")).html
    expect(html).not.toContain("删除我")
    expect(html).toContain('ReactDOM.createRoot(document.getElementById("root"))')
    expect(html).toContain("<svg")
  })
  it("edits Vue inline templates, with interpolation and repeated templates protected", () => {
    const html = prepareEditableSource(
      page(
        '<div id="app"></div><script>Vue.createApp({data(){return {n:0}},template:`<main><h1>Vue标题</h1><p>{{n}}</p><ul><li v-for="x in [1,2]">重复</li></ul></main>`}).mount("#app")</script>'
      )
    )
    expect(prepareEditableSource(html)).toBe(html)
    const doc = inspectEditableSource(html, 0)
    const heading = doc.nodes.find((n) => n.source === "vue" && n.tagName === "h1")!
    expect(heading.text[0].value).toBe("Vue标题")
    const after = applyDirectEdit(html, null, command(heading, "set_text", "Vue新标题")).html
    expect(
      inspectEditableSource(after, 1).nodes.find((n) => n.id === heading.id)?.text[0].value
    ).toBe("Vue新标题")
    expect(doc.nodes.find((n) => n.source === "vue" && n.tagName === "li")?.canDelete).toBe(false)
    expect(doc.nodes.find((n) => n.source === "vue" && n.tagName === "p")?.text).toEqual([])
  })
  it("edits and deletes one controlled data record while preserving the other instance", () => {
    const data = {
      data: { records: { a: { title: "甲" }, b: { title: "乙" } } },
      bindings: {
        titleA: { kind: "text", path: "/records/a/title" },
        recordA: { kind: "record", path: "/records/a" },
        titleB: { kind: "text", path: "/records/b/title" }
      }
    }
    let html = prepareEditableSource(
      page(
        '<div id="app"></div>',
        `<script type="application/design-edit+json">${JSON.stringify(data)}</script>`
      )
    )
    expect(html).toContain("data-design-edit-data-runtime")
    let nodes = inspectEditableSource(html, 0).nodes
    html = applyDirectEdit(
      html,
      null,
      command(nodes.find((n) => n.id === "b_titleA")!, "set_text", "新甲")
    ).html
    nodes = inspectEditableSource(html, 1).nodes
    expect(nodes.find((n) => n.id === "b_titleA")?.text[0].value).toBe("新甲")
    html = applyDirectEdit(
      html,
      null,
      command(nodes.find((n) => n.id === "b_recordA")!, "delete_node")
    ).html
    nodes = inspectEditableSource(html, 2).nodes
    expect(nodes.some((n) => n.id === "b_recordA")).toBe(false)
    expect(nodes.find((n) => n.id === "b_titleB")?.text[0].value).toBe("乙")
  })
  it("synchronizes bound copy and splits a shared text binding", () => {
    const declaration = {
      defaults: { label: "原始" },
      schema: { label: { type: "text", label: "文案", maxLength: 20 } },
      bindings: { label: [{ type: "text", selector: "[data-design-tweak='label']" }] }
    }
    const html = prepareEditableSource(
      page(
        '<span data-design-tweak="label">原始</span><span data-design-tweak="label">原始</span>',
        `<script type="application/design-tweaks+json">${JSON.stringify(declaration)}</script>`
      )
    )
    const state = reconcileTweaks(readTweakDeclaration(html))!
    const node = inspectEditableSource(html, 0).nodes.find((n) => n.tagName === "span")!
    const candidate = applyDirectEdit(html, state, command(node, "set_text", "只改这里"))
    expect(materializeTweaks(candidate.html, candidate.tweaks)).toContain("只改这里")
    const values = Object.values(effectiveTweaks(candidate.tweaks!))
    expect(values).toContain("原始")
    expect(values).toContain("只改这里")
    const remaining = inspectEditableSource(candidate.html, 1).nodes.filter(
      (n) => n.tagName === "span"
    )
    const deleted = applyDirectEdit(
      candidate.html,
      candidate.tweaks,
      command(remaining[0], "delete_node")
    )
    expect(Object.values(effectiveTweaks(deleted.tweaks!))).toEqual(["原始"])
  })
  it("blocks deleting script-bound roots and refuses invalid styles", () => {
    const html = prepareEditableSource(
      page(
        '<div id="bound">内容</div><script>document.getElementById("bound").addEventListener("click",()=>{})</script>'
      )
    )
    const node = inspectEditableSource(html, 0).nodes.find((n) => n.label === "内容")!
    expect(() => applyDirectEdit(html, null, command(node, "delete_node"))).toThrow("引用")
    expect(() =>
      applyDirectEdit(html, null, {
        ...command(node, "delete_node"),
        operations: [
          {
            type: "set_style",
            nodeId: node.id,
            expectedHash: node.hash,
            declarations: { color: "red;display:none" }
          }
        ]
      })
    ).toThrow("样式")
  })

  it("keeps explicit identities when new implicit siblings are inserted and edits empty copy", () => {
    const original = prepareEditableSource(page("<p>existing</p><span></span>"))
    const existing = inspectEditableSource(original, 0).nodes.find((n) => n.tagName === "p")!
    const inserted = prepareEditableSource(original.replace("<body>", "<body><p>inserted</p>"))
    expect(inspectEditableSource(inserted, 0).nodes.find((n) => n.label === "existing")?.id).toBe(
      existing.id
    )
    const empty = inspectEditableSource(inserted, 0).nodes.find((n) => n.tagName === "span")!
    const after = applyDirectEdit(inserted, null, command(empty, "set_text", "补充文案"))
    expect(after.html).toContain("补充文案")
    const node = inspectEditableSource(after.html, 1).nodes.find((n) => n.id === empty.id)!
    const styled = applyDirectEdit(after.html, null, {
      ...command(node, "delete_node"),
      operations: [
        {
          type: "set_style",
          nodeId: node.id,
          expectedHash: node.hash,
          declarations: { "font-size": "24px", color: "#123456" }
        }
      ]
    })
    expect(styled.html).toContain('style="font-size:24px;color:#123456"')
    expect(styled.html).toContain("existing")
  })
})

describe("durable direct editor", () => {
  it("persists once, rejects duplicates with different content, supports sequential undo and restart", async () => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    try {
      const store = new DesignSessionStore(db)
      const dependencies = {
        execute: vi.fn(),
        abort: vi.fn(),
        finalize: (event) => event,
        publish: vi.fn(),
        project: vi.fn()
      }
      const manager = new DesignRunManager(store, dependencies)
      manager.create({
        id: "ds_direct",
        meta: { id: "ds_direct", title: "直接编辑", createdAt: 1, updatedAt: 1 },
        workspacePath: "/workspace",
        state: {
          ...createDesignState(),
          html: page("<h1>标题</h1><section>删除区块</section>"),
          artifactPath: "/workspace/design.html"
        }
      })
      let doc = await manager.inspectEditable("ds_direct")
      const node = doc.nodes.find((n) => n.tagName === "h1")!
      const first = command(node, "set_text", "新标题", doc.revision)
      const edited = await manager.edit("ds_direct", first)
      expect((await manager.edit("ds_direct", first)).seq).toBe(edited.seq)
      const { operations, ...rest } = first
      expect((await manager.edit("ds_direct", { operations, ...rest })).seq).toBe(edited.seq)
      await expect(manager.edit("ds_direct", { ...first, operations: [] })).rejects.toThrow()
      doc = await manager.inspectEditable("ds_direct")
      const deletion = command(
        doc.nodes.find((n) => n.tagName === "section")!,
        "delete_node",
        "",
        doc.revision
      )
      await manager.edit("ds_direct", deletion)
      expect(manager.get("ds_direct").state.html).not.toContain("删除区块")
      let result = manager.patchHistory(
        "ds_direct",
        "undo",
        manager.get("ds_direct").state.artifactRevision!
      )
      expect(result.state.html).toContain("删除区块")
      result = manager.patchHistory("ds_direct", "undo", result.state.artifactRevision!)
      expect(result.state.html).not.toContain("新标题")
      result = manager.patchHistory("ds_direct", "redo", result.state.artifactRevision!)
      expect(result.state.html).toContain("新标题")
      const reopened = new DesignRunManager(store, dependencies)
      expect(reopened.get("ds_direct").state.html).toBe(result.state.html)
      expect((await reopened.edit("ds_direct", first)).state.html).toBe(result.state.html)
      expect(dependencies.execute).not.toHaveBeenCalled()
    } finally {
      db.close()
    }
  })

  it("keeps failed edits retryable and excludes concurrent generation while validation is pending", async () => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    try {
      const store = new DesignSessionStore(db)
      let release!: () => void
      const validate = vi
        .fn()
        .mockRejectedValueOnce(new Error("校验失败"))
        .mockImplementationOnce(
          () =>
            new Promise<void>((done) => {
              release = done
            })
        )
      const execute = vi.fn()
      const manager = new DesignRunManager(store, {
        execute,
        abort: vi.fn(),
        finalize: (event) => event,
        publish: vi.fn(),
        validateDirectEdit: validate
      })
      manager.create({
        id: "ds_guard",
        meta: { id: "ds_guard", title: "guard", createdAt: 1, updatedAt: 1 },
        workspacePath: "/workspace",
        state: { ...createDesignState(), html: page("<h1>原文</h1>") }
      })
      const doc = await manager.inspectEditable("ds_guard")
      const edit = command(
        doc.nodes.find((n) => n.tagName === "h1")!,
        "set_text",
        "新文案",
        doc.revision
      )
      await expect(manager.edit("ds_guard", edit)).rejects.toThrow("校验失败")
      expect(manager.get("ds_guard").state.html).toContain("原文")
      expect(store.editReceipt("ds_guard", edit.commandId)).toBeNull()
      const pending = manager.edit("ds_guard", edit)
      expect(() =>
        manager.start({
          designSessionId: "ds_guard",
          requestId: "guard-run",
          kind: "agent",
          prompt: "test"
        })
      ).toThrow("尚未保存")
      expect(() => manager.patch("ds_guard", { html: page("<p>overwrite</p>") })).toThrow(
        "正在保存"
      )
      await vi.waitFor(() => expect(release).toBeTypeOf("function"))
      release()
      await pending
      expect(manager.get("ds_guard").state.html).toContain("新文案")
      expect(execute).not.toHaveBeenCalled()
      await expect(
        manager.edit("ds_guard", {
          ...edit,
          commandId: crypto.randomUUID(),
          baseRevision: manager.get("ds_guard").state.artifactRevision!,
          baseTweakRevision: 99
        })
      ).rejects.toThrow("参数已变化")
    } finally {
      db.close()
    }
  })

  it("enforces edit/migration/availability guards while loadDirectEdit is paused and expands the patch fence", async () => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    try {
      const store = new DesignSessionStore(db)
      let migrating = false
      let available = true
      const loadedRuntime = { prepareEditableSource, inspectEditableSource, applyDirectEdit }
      const pauseNext = () => {
        let release!: () => void
        loadDirectEdit.mockImplementationOnce(
          () =>
            new Promise<typeof loadedRuntime>((resolve) => {
              release = () => resolve(loadedRuntime)
            })
        )
        return () => release()
      }
      const loadDirectEdit = vi.fn(async () => loadedRuntime)
      const manager = new DesignRunManager(store, {
        execute: vi.fn(),
        abort: vi.fn(),
        finalize: (event) => event,
        publish: vi.fn(),
        loadDirectEdit,
        isMigrating: () => migrating,
        assertSessionAvailable: () => {
          if (!available) throw new Error("设计迁移尚未完成")
        }
      })
      manager.create({
        id: "ds_lazy",
        meta: { id: "ds_lazy", title: "lazy", createdAt: 1, updatedAt: 1 },
        workspacePath: "/workspace",
        state: { ...createDesignState(), html: page("<h1>原文</h1>") }
      })

      const releaseInspect = pauseNext()
      const inspectPromise = manager.inspectEditable("ds_lazy")
      migrating = true
      releaseInspect()
      await expect(inspectPromise).rejects.toThrow("稍后编辑")

      migrating = false
      const doc = await manager.inspectEditable("ds_lazy")
      const edit = command(doc.nodes.find((n) => n.tagName === "h1")!, "set_text", "新文案", doc.revision)

      const releaseEditMigration = pauseNext()
      const pendingEdit = manager.edit("ds_lazy", edit)
      expect(() => manager.patch("ds_lazy", { artifactPath: "/workspace/other.html" })).toThrow("正在保存")
      expect(() =>
        manager.patch("ds_lazy", {
          artifactPackage: { version: "pkg_2", entryPath: "index.html", assetCount: 0, sourceKind: "html" }
        })
      ).toThrow("正在保存")
      expect(() =>
        manager.patch("ds_lazy", { artifactMetadata: { artifactId: "x", createdAt: "", updatedAt: "" } })
      ).toThrow("正在保存")
      expect(() => manager.patch("ds_lazy", { tweaks: null })).toThrow("正在保存")
      expect(() => manager.patch("ds_lazy", { sourceInfo: { kind: "import_html", label: "x" } })).toThrow(
        "正在保存"
      )
      expect(() =>
        manager.start({ designSessionId: "ds_lazy", requestId: "lazy-run", kind: "agent", prompt: "test" })
      ).toThrow("尚未保存")

      migrating = true
      releaseEditMigration()
      await expect(pendingEdit).rejects.toThrow("重新提交")

      migrating = false
      const releaseEditUnavailable = pauseNext()
      const retryPromise = manager.edit("ds_lazy", edit)
      available = false
      releaseEditUnavailable()
      await expect(retryPromise).rejects.toThrow("设计迁移尚未完成")

      available = true
      const saved = await manager.edit("ds_lazy", edit)
      expect(saved.state.html).toContain("新文案")
    } finally {
      db.close()
    }
  })

  it("preserves explicit null tweaks across cache eviction so Undo after deleting the last tweaked element still works", async () => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    try {
      const declaration = {
        defaults: { label: "原文" },
        schema: { label: { type: "text" as const, label: "文案" } },
        bindings: { label: [{ type: "text" as const, selector: "span.badge" }] }
      }
      const htmlWithTweak = page(
        '<h1>标题</h1><span class="badge">原文</span>',
        `<script type="application/design-tweaks+json">${JSON.stringify(declaration)}</script>`
      )
      const manager = new DesignRunManager(new DesignSessionStore(db), {
        execute: vi.fn(),
        abort: vi.fn(),
        finalize: (event) => event,
        publish: vi.fn(),
        maxCachedSessions: 1
      })
      manager.create({
        id: "ds_del_tweak",
        meta: { id: "ds_del_tweak", title: "del-tweak", createdAt: 1, updatedAt: 1 },
        workspacePath: "/workspace",
        state: {
          ...createDesignState(),
          html: htmlWithTweak,
          artifactMetadata: {
            artifactId: "a",
            createdAt: "",
            updatedAt: "",
            tweaks: reconcileTweaks(declaration)
          }
        }
      })
      manager.create({
        id: "ds_other",
        meta: { id: "ds_other", title: "other", createdAt: 2, updatedAt: 2 },
        workspacePath: "/workspace",
        state: { ...createDesignState(), html: page("<p>other</p>") }
      })

      const doc = await manager.inspectEditable("ds_del_tweak")
      const span = doc.nodes.find((n) => n.tagName === "span")!
      const edited = await manager.edit(
        "ds_del_tweak",
        command(span, "delete_node", "", doc.revision)
      )
      expect(edited.state.tweaks).toBeNull()

      // Evict ds_del_tweak from the 1-slot cache and reload from DB.
      manager.get("ds_other")
      const reloaded = manager.get("ds_del_tweak")
      expect(reloaded.state.tweaks).toBeNull()

      const undone = manager.patchHistory("ds_del_tweak", "undo", reloaded.state.artifactRevision!)
      expect(undone.state.html).toContain("原文")
      expect(undone.state.tweaks).not.toBeNull()
    } finally {
      db.close()
    }
  })
})

it("inserts and replaces host-authorized images with stable nodes and escaped alternatives", () => {
  const html = prepareEditableSource(page('<main><section>Hero</section><img src="previous.png" alt="Old" class="cover" style="object-fit:cover;width:20px"><picture><img src="responsive.png"></picture><img srcset="a.png 1x"></main>'))
  const nodes = inspectEditableSource(html, 0).nodes
  const section = nodes.find(({ tagName }) => tagName === "section")!
  const [target, picture, srcset] = nodes.filter(({ tagName }) => tagName === "img")
  const assetId = "a".repeat(64)
  const relativeSrc = "./assets/user/hero-aaaaaaaaaaaa.png"
  const assets = new Map([[assetId, { relativeSrc, filename: "hero.png", width: 33, height: 21, bytes: 777, mimeType: "image/png" as const }]])
  const insert = { type: "insert_image", nodeId: section.id, expectedHash: section.hash, assetId, placement: "inside-end", alt: 'a"<&' }
  const run = (operation: unknown, authorized = assets) => applyDirectEdit(html, null, { ...command(section, "delete_node"), operations: [operation] }, authorized)
  expect(section.canInsertImage).toBe(true)
  expect(target.canReplaceImage).toBe(true)
  expect(picture.canReplaceImage).toBe(false)
  expect(srcset.canReplaceImage).toBe(false)
  const result = run(insert)
  expect(result.html).toContain('alt="a&quot;&lt;&amp;" width="33" height="21"')
  expect(result.html).toContain(`src="${relativeSrc}"`)
  expect(result.mode).toBe("reload")
  expect(inspectEditableSource(result.html, 1).nodes.some(({ id }) => id === result.pageImages![0].nodeId)).toBe(true)
  const replacement = run({ type: "replace_image", nodeId: target.id, expectedHash: target.hash, assetId })
  expect(replacement.html).toContain(`src="${relativeSrc}" alt="Old" class="cover" style="object-fit:cover;width:20px"`)
  expect(replacement.pageImages).toEqual([{ nodeId: target.id, relativeSrc }])
  expect(() => run({ ...insert, placement: "invalid" })).toThrow()
  expect(() => run(insert, new Map())).toThrow("未获授权")
})

it("replaces text/icon avatar placeholder containers with clipped full-bleed images and blocks complex containers", () => {
  const longText = "甲".repeat(81)
  const html = prepareEditableSource(
    page(
      `<div class="avatar" style="width:56px;height:56px;border-radius:50%;padding:4px">张</div>` +
        `<div class="icon-placeholder"><svg viewBox="0 0 24 24"><path d="M0 0"/><circle cx="12" cy="12" r="5"/></svg><span>占位</span></div>` +
        `<div class="card"><h2>标题</h2><button>刷新</button></div>` +
        `<section data-design-section="hero">Hero</section>` +
        `<div data-design-tweak="cta">开始</div>` +
        `<div><span id="bound-child">A</span></div>` +
        `<div class="long">${longText}</div>`
    )
  )
  const nodes = inspectEditableSource(html, 0).nodes
  const avatar = nodes.find((n) => n.label === "张")!
  const svgHolder = nodes.find((n) => n.label === "占位" && n.tagName === "div")!
  const card = nodes.find((n) => n.tagName === "div" && n.label.includes("刷新"))!
  const section = nodes.find((n) => n.tagName === "section")!
  const tweakNode = nodes.find((n) => n.label === "开始")!
  const idParent = nodes.find((n) => n.tagName === "div" && n.label === "A")!
  const longDiv = nodes.find((n) => n.tagName === "div" && n.label.startsWith("甲"))!

  expect(avatar.canInsertImage).toBe(true)
  expect(avatar.canReplaceImage).toBe(true)
  expect(svgHolder.canReplaceImage).toBe(true)
  expect(card.canReplaceImage).toBe(false)
  expect(section.canReplaceImage).toBe(false)
  expect(tweakNode.canReplaceImage).toBe(false)
  expect(idParent.canReplaceImage).toBe(false)
  expect(longDiv.canReplaceImage).toBe(false)

  const asset1 = "b".repeat(64)
  const asset2 = "c".repeat(64)
  const src1 = "./assets/user/avatar-bbbbbbbbbbbb.png"
  const src2 = "./assets/user/avatar-cccccccccccc.png"
  const assets = new Map([
    [asset1, { relativeSrc: src1, filename: "avatar1.png", width: 200, height: 200, bytes: 500, mimeType: "image/png" as const }],
    [asset2, { relativeSrc: src2, filename: "avatar2.png", width: 300, height: 300, bytes: 600, mimeType: "image/png" as const }]
  ])

  const replaced = applyDirectEdit(
    html,
    null,
    {
      ...command(avatar, "delete_node"),
      commandId: "cmd-replace-1",
      operations: [{ type: "replace_image", nodeId: avatar.id, expectedHash: avatar.hash, assetId: asset1 }]
    },
    assets
  )
  expect(replaced.html).not.toContain(">张<")
  expect(replaced.html).toContain('class="avatar"')
  expect(replaced.html).toContain("width:56px;height:56px;border-radius:50%;padding:0;overflow:hidden")
  expect(replaced.html).toContain(
    `<img data-design-node="${replaced.pageImages![0].nodeId}" src="${src1}" alt="" width="200" height="200" style="width:100%;height:100%;object-fit:cover;display:block;border-radius:inherit">`
  )

  const innerImg = inspectEditableSource(replaced.html, 1).nodes.find((n) => n.id === replaced.pageImages![0].nodeId)!
  expect(innerImg.canReplaceImage).toBe(true)
  const replacedInnerImg = applyDirectEdit(
    replaced.html,
    null,
    {
      ...command(innerImg, "delete_node", "", 1),
      commandId: "cmd-replace-2",
      operations: [{ type: "replace_image", nodeId: innerImg.id, expectedHash: innerImg.hash, assetId: asset2 }]
    },
    assets
  )
  expect(replacedInnerImg.html).toContain(
    `<img data-design-node="${innerImg.id}" src="${src2}" alt="" width="200" height="200"`
  )
  expect(replacedInnerImg.html).toContain("style=\"width:100%;height:100%;object-fit:cover;display:block;border-radius:inherit\"")

  const updatedAvatar = inspectEditableSource(replacedInnerImg.html, 2).nodes.find((n) => n.id === avatar.id)!
  const replacedContainerAgain = applyDirectEdit(
    replacedInnerImg.html,
    null,
    {
      ...command(updatedAvatar, "delete_node", "", 2),
      commandId: "cmd-replace-3",
      operations: [{ type: "replace_image", nodeId: updatedAvatar.id, expectedHash: updatedAvatar.hash, assetId: asset1 }]
    },
    assets
  )
  expect(replacedContainerAgain.html.match(/class="avatar"/g)?.length).toBe(1)
  expect(replacedContainerAgain.html).toContain(src1)
  expect(replacedContainerAgain.html).not.toContain(src2)

  const replacedSvg = applyDirectEdit(
    html,
    null,
    {
      ...command(svgHolder, "delete_node"),
      commandId: "cmd-replace-svg",
      operations: [{ type: "replace_image", nodeId: svgHolder.id, expectedHash: svgHolder.hash, assetId: asset1 }]
    },
    assets
  )
  expect(replacedSvg.html).not.toContain("<svg")
  expect(replacedSvg.html).not.toContain("占位")
  expect(replacedSvg.html).toContain(src1)
})
