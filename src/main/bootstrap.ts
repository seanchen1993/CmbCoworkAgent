// Keep both launch paths synchronous: Chromium switches must be configured before app.ready.
// The browser helper does not import application IPC, authentication, storage, or the Agent Runtime.
if (process.argv.includes("--cmb-bot-browser-host")) {
  require("./bot-browser-host.js")
} else {
  // Set the same default before application imports and before spawning preload processes.
  process.env.CMB_ATTACHMENT_ON_DEMAND ??= "1"
  require("./application.js")
}
