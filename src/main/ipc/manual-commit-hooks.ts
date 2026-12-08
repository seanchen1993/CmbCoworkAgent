import * as fs from "node:fs/promises"
import * as path from "node:path"

/**
 * A successful native pre-commit hook can stage unrelated paths in Git's
 * partial-commit index. Compare that index's actual path list before and after
 * all pre-publication hooks, including on Git 2.21 and unborn branches.
 */
export async function prepareManualCommitHooks(
  hooksDir: string, temporary: string, expectedPaths?: string
) {
  const names = new Set(
    await fs.readdir(hooksDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return []
      throw error
    })
  )
  const guardSelection = ["pre-commit", "prepare-commit-msg", "commit-msg"].some((name) => names.has(name))
  const guard = path.join(temporary, "hooks")
  await fs.mkdir(guard)
  // A full commit using a selection-only index may run post-index-change before
  // pre-commit and then reload the index. Keep its already verified path list.
  if (expectedPaths !== undefined) {
    await fs.writeFile(path.join(temporary, "before"), expectedPaths, { flag: "wx" })
  }
  const readPaths =
    "git diff --cached --no-renames --name-only -z --no-ext-diff --ignore-submodules=none --"
  const hookNames = new Set(guardSelection ? ["pre-commit", "commit-msg", ...names] : names)
  hookNames.add("reference-transaction")
  // Only forward Git's entry points, never user filenames as shell code.
  const forwarded = [
    "pre-commit",
    "prepare-commit-msg",
    "commit-msg",
    "post-commit",
    "post-index-change",
    "reference-transaction",
    "post-rewrite",
    "fsmonitor-watchman"
  ]
  for (const name of forwarded.filter((name) => hookNames.has(name))) {
    const script = ["#!/bin/sh", "set -e"]
    if (name === "reference-transaction") {
      // Git has locked HEAD and its referent at "prepared". Checking the actual
      // transaction also covers two different branches pointing to the same parent.
      script.push(
        'rows="$CMB_MANUAL_COMMIT_TMP/reference-rows"',
        'cat > "$rows"',
        'while read -r old new ref; do',
        '  case "$ref" in HEAD|refs/heads/*|"$CMB_MANUAL_COMMIT_REF") ;; *) continue ;; esac',
        '  if test "$1" = prepared; then',
        '    branch=$(git symbolic-ref -q HEAD) || branch=HEAD',
        '    parent=$old',
        '    case "$old" in *[!0]*) ;; *) parent="" ;; esac',
        '    if test "$branch" != "$CMB_MANUAL_COMMIT_REF" ||',
        '       { test "$ref" != HEAD && test "$ref" != "$CMB_MANUAL_COMMIT_REF"; } ||',
        '       test "$parent" != "$CMB_MANUAL_COMMIT_PARENT"; then',
        '      echo "提交发布时目标分支或提交已变更，请刷新后重新确认" >&2',
        '      exit 1',
        '    fi',
        '  elif test "$1" = committed; then',
        '    printf "%s\\n" "$new" > "$CMB_MANUAL_COMMIT_TMP/published"',
        '  fi',
        'done < "$rows"',
        'exec < "$rows"'
      )
    }
    if (name === "pre-commit" && expectedPaths === undefined) {
      script.push(readPaths + ' > "$CMB_MANUAL_COMMIT_TMP/before"')
    }
    script.push(
      `original="$CMB_MANUAL_COMMIT_HOOKS/${name}"`,
      // The commit's only -c option redirects hooks to this guard. Restore the
      // repository setting for child Git commands that locate sibling hook helpers.
      'if test -x "$original"; then',
      '  (unset GIT_CONFIG_PARAMETERS; exec "$original" "$@")',
      "fi"
    )
    // Git reads the commit tree after pre-commit. A later message hook can
    // restore the on-disk index without undoing what Git will publish.
    if (name === "pre-commit" || name === "commit-msg") {
      script.push(
        readPaths + ' > "$CMB_MANUAL_COMMIT_TMP/after"',
        'if ! git diff --quiet --no-index -- "$CMB_MANUAL_COMMIT_TMP/before" "$CMB_MANUAL_COMMIT_TMP/after"; then',
        '  echo "Git 钩子改变了选定文件范围，请刷新后重新确认" >&2',
        "  exit 1",
        "fi"
      )
    }
    await fs.writeFile(path.join(guard, name), script.join("\n") + "\n", {
      mode: 0o700,
      flag: "wx"
    })
  }
  return ["-c", "core.hooksPath=" + guard]
}
