// Test-only build. Keep production packaging independent of the dev runtime.
import config from "./electron.vite.config.ts"

export default (env) => {
  const build = config(env)
  build.main.define = config({ ...env, command: "serve" }).main.define
  return build
}
