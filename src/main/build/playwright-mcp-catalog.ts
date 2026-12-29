import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import type { Tool } from "@modelcontextprotocol/sdk/types.js"

// Discover the bundled server's default tools without spawning its CLI or opening a page.
export async function generatePlaywrightMcpCatalog(): Promise<void> {
  const { version } = createRequire(resolve("package.json"))("@playwright/mcp/package.json")
  const path = resolve("src/main/browser/cdp/playwright-mcp-catalog.generated.json")
  const previous = existsSync(path) ? readFileSync(path, "utf8") : undefined
  // Keep Playwright out of the long-lived dev build process for an unchanged dependency.
  if (
    process.env.NODE_ENV === "development" &&
    previous &&
    JSON.parse(previous).version === version
  )
    return

  const [{ createConnection }, { Client }, { InMemoryTransport }] = await Promise.all([
    import("@playwright/mcp"),
    import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/inMemory.js")
  ])
  const server = await createConnection({}, async () => {
    throw new Error("Catalog generation must not open a browser")
  })
  const client = new Client({ name: "devclaw-build", version: "1" })
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
  try {
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    const tools: Tool[] = []
    let cursor: string | undefined
    do {
      const page = await client.listTools({ cursor })
      for (const { name, description, inputSchema, outputSchema } of page.tools) {
        tools.push({ name, description, inputSchema, outputSchema })
      }
      cursor = page.nextCursor
    } while (cursor)
    const content = JSON.stringify({ version, tools }, null, 2) + "\n"
    if (previous !== content) writeFileSync(path, content)
  } finally {
    await Promise.all([client.close(), server.close()])
  }
}
