#!/usr/bin/env bash
# Installs pre-push into the hooks folder that all worktrees of this clone share.
# Leaves another pre-push hook alone.
set -euo pipefail
cd "$(dirname "$0")"
to="$(git rev-parse --path-format=absolute --git-common-dir)/hooks/pre-push"
if [ -e "$to" ] && ! cmp -s pre-push "$to" && ! grep -q 'scripts/bot/install-hook.sh' "$to"; then
  echo "Not installed: $to is another hook. Combine them by hand." >&2
  exit 1
fi
mkdir -p "$(dirname "$to")"
install -m 755 pre-push "$to"
echo "Installed $to"
