#!/usr/bin/env bash
# Ephemeral GitHub Linux runner only. Ubuntu can allow /usr/bin/bwrap but
# deny the same namespace operations to a bundled executable elsewhere.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted && ${RUNNER_OS:-} == Linux ]]
sandbox=$1
shift
export TMPDIR
TMPDIR=$(mktemp -d /tmp/cmb-file-ci-XXXXXXXX)
readonly TMPDIR
profile=""
cleanup() {
  if [[ -n $profile ]]; then sudo apparmor_parser -R <<<"$profile"; fi
  rm -rf -- "$TMPDIR"
}
trap cleanup EXIT

mkdir -p "$TMPDIR/probe/B"
cp -R "$sandbox" "$TMPDIR/probe/B/file-sandbox"
probe() {
  "$TMPDIR/probe/B/file-sandbox/bin/bwrap" --unshare-all --die-with-parent --new-session --cap-drop ALL \
    --ro-bind /lib/x86_64-linux-gnu /lib/x86_64-linux-gnu --ro-bind /lib64 /lib64 \
    --ro-bind /usr/bin/true /true --size 67108864 --tmpfs /tmp --remount-ro / -- /true
}
if ! probe; then
  [[ $(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns) == 1 ]]
  # Only the helper under this test's private directory, never a global sysctl.
  profile="abi <abi/4.0>,
profile ${TMPDIR##*/} $TMPDIR/**/B/file-sandbox/bin/bwrap flags=(unconfined) {
  userns,
}"
  sudo apparmor_parser -a <<<"$profile"
  probe
  echo "Bundled launcher verified with a temporary per-test AppArmor profile"
fi
"$@"
