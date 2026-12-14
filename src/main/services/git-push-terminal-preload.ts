import { ipcRenderer } from "electron"

// This preload belongs only to the credential window. Nothing is exposed to page scripts.
window.addEventListener("DOMContentLoaded", () => {
  const output = document.querySelector("pre")!
  const answer = document.querySelector("input")!
  ipcRenderer.on("git-push:output", (_event, chunk: string) => {
    output.textContent = ((output.textContent ?? "") + chunk).slice(-8192)
    output.scrollTop = output.scrollHeight
  })
  document.querySelector("form")!.addEventListener("submit", (event) => {
    event.preventDefault()
    ipcRenderer.send("git-push:answer", answer.value)
    answer.value = ""
    answer.focus()
  })
  document.querySelector("#cancel")!.addEventListener("click", () => window.close())
  answer.focus()
})
