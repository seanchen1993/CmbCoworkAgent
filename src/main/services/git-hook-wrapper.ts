export const CMBDEVCLAW_GIT_HOOK_VERSION = 1
export const CMBDEVCLAW_INTERNAL_GIT_ENV = "CMBDEVCLAW_INTERNAL_GIT"

export type HookName = "pre-commit" | "post-commit" | "pre-push"

export const HOOK_NAMES: HookName[] = ["pre-commit", "post-commit", "pre-push"]
const HOOK_BEGIN_MARKER = "# CMBDevClaw hook begin"
const HOOK_END_MARKER = "# CMBDevClaw hook end"
const USER_HOOK_SUFFIX = ".cmbdevclaw-user"
export function isManagedHook(content: string): boolean {
  return content.includes(HOOK_BEGIN_MARKER) && content.includes(HOOK_END_MARKER)
}

export function getUserHookPath(hookPath: string): string {
  return `${hookPath}${USER_HOOK_SUFFIX}`
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

export function buildHookWrapper(
  hook: HookName,
  hookPath: string,
  helperPath: string,
  nodeCommand = process.platform === "win32" ? "node.exe" : "node"
): string {
  const userHookPath = getUserHookPath(hookPath)
  const helper = shellQuote(helperPath)
  const userHook = shellQuote(userHookPath)
  const hookName = shellQuote(hook)

  if (hook === "pre-push") {
    return `#!/bin/sh
${HOOK_BEGIN_MARKER}
# CMBDevClaw hook version: ${CMBDEVCLAW_GIT_HOOK_VERSION}
# hook: ${hook}
# managed-by: CMBDevClaw
CMBDEVCLAW_HOOK_HELPER=${helper}
CMBDEVCLAW_USER_HOOK=${userHook}
CMBDEVCLAW_PRE_PUSH_STDIN="\${TMPDIR:-/tmp}/cmbdevclaw-pre-push.$$"
cat > "$CMBDEVCLAW_PRE_PUSH_STDIN"
if [ -x "$CMBDEVCLAW_USER_HOOK" ]; then
  "$CMBDEVCLAW_USER_HOOK" "$@" < "$CMBDEVCLAW_PRE_PUSH_STDIN"
  CMBDEVCLAW_USER_STATUS=$?
  if [ "$CMBDEVCLAW_USER_STATUS" -ne 0 ]; then
    rm -f "$CMBDEVCLAW_PRE_PUSH_STDIN"
    exit "$CMBDEVCLAW_USER_STATUS"
  fi
fi
if [ "$${CMBDEVCLAW_INTERNAL_GIT_ENV}" != "1" ] && command -v ${nodeCommand} >/dev/null 2>&1; then
  ${nodeCommand} "$CMBDEVCLAW_HOOK_HELPER" ${hookName} "$@" < "$CMBDEVCLAW_PRE_PUSH_STDIN" >/dev/null 2>&1 || true
fi
rm -f "$CMBDEVCLAW_PRE_PUSH_STDIN"
exit 0
${HOOK_END_MARKER}
`
  }

  return `#!/bin/sh
${HOOK_BEGIN_MARKER}
# CMBDevClaw hook version: ${CMBDEVCLAW_GIT_HOOK_VERSION}
# hook: ${hook}
# managed-by: CMBDevClaw
CMBDEVCLAW_HOOK_HELPER=${helper}
CMBDEVCLAW_USER_HOOK=${userHook}
if [ -x "$CMBDEVCLAW_USER_HOOK" ]; then
  "$CMBDEVCLAW_USER_HOOK" "$@"
  CMBDEVCLAW_USER_STATUS=$?
  if [ "$CMBDEVCLAW_USER_STATUS" -ne 0 ]; then
    exit "$CMBDEVCLAW_USER_STATUS"
  fi
fi
if [ "$${CMBDEVCLAW_INTERNAL_GIT_ENV}" != "1" ] && command -v ${nodeCommand} >/dev/null 2>&1; then
  ${nodeCommand} "$CMBDEVCLAW_HOOK_HELPER" ${hookName} "$@" >/dev/null 2>&1 || true
fi
exit 0
${HOOK_END_MARKER}
`
}
