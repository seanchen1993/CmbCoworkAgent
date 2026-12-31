import assert from "node:assert/strict"
import { resolve } from "node:path"
import { build } from "esbuild"
import { chromium } from "playwright"

const bundle = await build({
  stdin: {
    resolveDir: process.cwd(),
    loader: "tsx",
    contents: `
    import React, { useState, useRef } from "react";
    import { createRoot } from "react-dom/client";
    import { DesignConversationSettings } from "./src/renderer/src/components/design/DesignConversationSettings";
    import { DesignSystemConstraintsDialog } from "./src/renderer/src/components/design/DesignSystemConstraintsDialog";
    import { useYoloMode } from "./src/renderer/src/components/chat/use-yolo-mode";
    import { getDesignSessionClient } from "./src/renderer/src/components/design/session-client";
    import { createDesignState } from "./src/shared/managed-design-session";

    let globalMemory = false;
    let yolo = false;
    let designEnabled = false;
    const remoteAccess = () => ({
      routeAvailable: true,
      threadGrants: [
        { threadId: "one", state: "active" },
        ...(designEnabled ? [{ threadId: "one", subjectKind: "design", state: "active" }] : [])
      ]
    });
    const listeners = new Set();
    const snapshots = new Map(["one", "two"].map((id) => [id, {
      id, seq: 1, meta: { id, title: id, createdAt: 1, updatedAt: 1 },
      state: createDesignState(), workspacePath: null, activeRunId: null, lastSeenSeq: 0,
      settings: { memoryEnabled: false, outputStyle: "default" }, settingsRevision: 0
    }]));
    window.api = {
      agent: { canPreviewSystemPrompt: async () => false },
      sandbox: {
        getYoloMode: async () => yolo,
        setYoloMode: async (value) => { yolo = value; for (const listener of listeners) listener(); },
        onChanged: (listener) => { listeners.add(listener); return () => listeners.delete(listener); }
      },
      memory: {
        getEnabled: async () => globalMemory, getProjectModeEnabled: async () => false,
        setEnabled: async (value) => { globalMemory = value; }, onChanged: () => () => {}
      },
      builtinRobot: {
        getRemoteAccess: async () => remoteAccess(),
        setThreadRemoteAccess: async (subject, enabled) => {
          if (subject.kind !== "design" || subject.id !== "one") throw new Error("wrong subject");
          designEnabled = enabled;
          return remoteAccess();
        },
        onStatus: () => () => {}
      },
      design: { sessions: {
        list: async () => [],
        onChange: (listener) => {
          const updateWorkspace = ({ detail: workspacePath }) => {
            const id = "one";
            const current = snapshots.get(id);
            const snapshot = { ...current, seq: current.seq + 1, workspacePath };
            snapshots.set(id, snapshot);
            listener({ id, seq: snapshot.seq, meta: snapshot.meta, snapshot });
          };
          window.addEventListener("fixture:workspace", updateWorkspace);
          return () => window.removeEventListener("fixture:workspace", updateWorkspace);
        },
        open: async (id) => snapshots.get(id),
        patchSettings: async ({ id, patch, expectedRevision }) => {
          const current = snapshots.get(id);
          if (current.settingsRevision !== expectedRevision) throw new Error("stale");
          const updated = { ...current, seq: current.seq + 1, settingsRevision: current.settingsRevision + 1,
            settings: { ...current.settings, ...patch } };
          snapshots.set(id, updated);
          return updated;
        },
        getSystemConstraints: async (id) => ({ rules: [{ label: "设计规则", text: "规则 " + id }] })
      }}
    };
    const client = getDesignSessionClient();
    for (const snapshot of snapshots.values()) client.ingest(snapshot);
    client.connect();
    function App() {
      const [id, setId] = useState("one");
      const globalYolo = useYoloMode();
      const [constraints, setConstraints] = useState(null);
      const trigger = useRef(null);

      return <><button onClick={() => setId("two")}>切到第二个会话</button>
        <button onClick={() => setId("one")}>切到第一个会话</button>
        <DesignConversationSettings key={id} sessionId={id} disabled={false} yolo={globalYolo}
          trigger={trigger} onOpenConstraints={() => setConstraints(id)}/>
        {constraints === id && <DesignSystemConstraintsDialog sessionId={id} trigger={trigger} onClose={() => setConstraints(null)}/>}
      </>;
    }
    createRoot(document.getElementById("root")).render(<App/>);
  `
  },
  bundle: true,
  platform: "browser",
  format: "iife",
  write: false,
  jsx: "automatic",
  alias: { "@": resolve("src/renderer/src") },
  define: { "import.meta.env": "{}", "process.env.NODE_ENV": '"test"' },
  plugins: [
    {
      name: "settings-store-fixture",
      setup(builder) {
        builder.onLoad({ filter: /\/lib\/store\.ts$/ }, () => ({
          contents:
            "export const useAppStore = (selector) => selector({ threads: [], currentThreadId: null, setShowCustomizeView: () => {} });"
        }))
      }
    }
  ]
})

const browser = await chromium.launch({ headless: true }).catch((error) => {
  if (!(error instanceof Error) || !error.message.includes("Executable doesn't exist")) throw error
  return chromium.launch({ channel: "chrome", headless: true })
})
try {
  const page = await browser.newPage()
  await page.setContent('<main id="root"></main>')
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  const settings = page.getByRole("button", { name: "更多会话设置" })
  await settings.click()
  await page.getByRole("button", { name: "系统约束" }).click()
  const dialog = page.getByRole("dialog", { name: "系统约束" })
  await dialog.getByText("规则 one").waitFor()
  await page.keyboard.press("Escape")
  await page.waitForFunction(
    () => document.activeElement?.getAttribute("aria-label") === "更多会话设置"
  )
  await settings.click()
  await page.getByRole("button", { name: "当前会话记忆：记忆关" }).click()
  await page.getByRole("button", { name: /开启当前会话/ }).click()
  await page.getByRole("button", { name: "当前会话记忆：记忆开" }).waitFor()
  const commitSettings = page.getByRole("button", { name: "任务提交设置" })
  const accessSettings = page.getByRole("button", { name: "当前会话：接入招乎" })
  assert.equal(await commitSettings.count(), 0)
  assert.equal(await accessSettings.count(), 0)
  await page.evaluate(() =>
    window.dispatchEvent(new CustomEvent("fixture:workspace", { detail: "/workspace" }))
  )
  await commitSettings.waitFor()
  // An active chat grant with the same ID must not enable the design session.
  await accessSettings.getByText("未接入").waitFor()
  await accessSettings.click()
  const accessSwitch = page.getByRole("switch", { name: "允许招乎访问当前会话" })
  assert.equal(await accessSwitch.getAttribute("aria-checked"), "false")
  await accessSwitch.click()
  await page.getByRole("button", { name: "当前会话：已接入招乎" }).waitFor()
  await page.keyboard.press("Escape")
  await accessSwitch.waitFor({ state: "hidden" })
  await page.keyboard.press("Escape")
  await page.getByRole("button", { name: "切到第二个会话" }).click()
  await settings.click()
  await page.getByRole("button", { name: "当前会话记忆：记忆关" }).waitFor()
  assert.equal(await commitSettings.count(), 0)
  await page.keyboard.press("Escape")
  await page.getByRole("button", { name: "切到第一个会话" }).click()
  await settings.click()
  await page.getByRole("button", { name: "当前会话记忆：记忆开" }).waitFor()
  await commitSettings.waitFor()
  console.log("Design session settings browser checks passed")
} finally {
  await browser.close()
}
