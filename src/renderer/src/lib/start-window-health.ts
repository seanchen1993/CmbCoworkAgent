import { installWindowHealth } from "./window-health"

const dispose = installWindowHealth()
if (import.meta.hot) import.meta.hot.dispose(dispose)
