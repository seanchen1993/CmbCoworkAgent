import "./lib/start-window-health"
import "./lib/console-gate"
import ReactDOM from "react-dom/client"
import App from "./App"
import { CloseToTrayDialog } from "./components/app/CloseToTrayDialog"
import { AppErrorBoundary } from "./components/app/AppErrorBoundary"
import { initializeThemePreference } from "./lib/theme-preference"
import "./index.css"

initializeThemePreference()

ReactDOM.createRoot(document.getElementById("root")!).render(
  // <React.StrictMode>
  <>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
    <AppErrorBoundary fallbackHidden>
      <CloseToTrayDialog />
    </AppErrorBoundary>
  </>
  // </React.StrictMode>
)
