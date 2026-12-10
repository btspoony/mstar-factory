#!/bin/sh
# The update's rollback helper, run by the app that is about to be replaced: the coordinator starts
# it detached, before the install, and this script restores the backup it keeps until the new app
# reports that it started healthy.
#
# It supervises two phases. First the install itself: the bundle stays the previous version until
# the install replaces it, however long the user takes to confirm, so no deadline may run out in
# that time. Then the new app's health: the version changed, and it has a bounded window to write
# the health file before the backup is restored over it.
#
# Arguments: app backup health rollback-json failed-copy previous-version-build marker target
#            install-deadline health-window relaunch
app=$1
backup=$2
health=$3
rollback=$4
failed=$5
previous=$6
marker=$7
target=$8
install=$9
window=${10}
relaunch=${11}
# The coordinator writes `cancel.json` beside the marker when the install was withdrawn,
# `install-started.json` when the install began, and the helper writes `expired.json` when its
# pre-install wait ran out.
cancel="${marker%/*}/cancel.json"
begun="${marker%/*}/install-started.json"
expired="${marker%/*}/expired.json"

version_of() {
  printf '%s %s' \
    "$(/usr/bin/plutil -extract CFBundleShortVersionString raw "$1/Contents/Info.plist" 2>/dev/null)" \
    "$(/usr/bin/plutil -extract CFBundleVersion raw "$1/Contents/Info.plist" 2>/dev/null)"
}

# One backslash per JSON metacharacter: in sed's replacement `\\&` is a literal backslash followed
# by the match, so `"` becomes `\"` and `\` becomes `\\` — exactly one escape level for the record.
escape() {
  printf '%s' "$1" | sed 's/[\\"]/\\&/g'
}

# One rename, so a reader never sees a half-written record.
record() {
  printf '{"failedCopy":"%s","restored":%s,"staging":"%s"}\n' \
    "$(escape "$failed")" "$1" "$(escape "$staging")" > "$rollback.tmp" &&
    /bin/mv "$rollback.tmp" "$rollback"
}

# Phase one: wait for the install to replace the app. Nothing is restored while the bundle is
# still the one the attempt started from. The deadline only applies until the coordinator begins
# the install: after that the replacement is awaited without one, however slow it is.
elapsed=0
while :; do
  [ -e "$marker" ] || exit 0
  [ -e "$cancel" ] && exit 0
  [ "$(version_of "$app")" != "$previous" ] && break
  if [ ! -e "$begun" ] && [ "$elapsed" -ge "$install" ]; then
    printf '{"at":%s}\n' "$(date +%s)" > "$expired"
    # A begin that landed while this expiry was written wins: the install is under way.
    if [ -e "$begun" ]; then
      /bin/rm -f "$expired"
      continue
    fi
    exit 0
  fi
  sleep 1
  elapsed=$((elapsed + 1))
done

# Phase two: the new app's health window.
elapsed=0
while [ ! -e "$health" ]; do
  [ -e "$cancel" ] && exit 0
  [ -e "$marker" ] || exit 0
  if [ "$elapsed" -ge "$window" ]; then
    break
  fi
  sleep 1
  elapsed=$((elapsed + 1))
done
[ -e "$health" ] && exit 0

# Restore only what an install replaced, and only from a complete backup.
[ -e "$backup/Contents/Info.plist" ] || exit 0
[ "$(version_of "$app")" = "$previous" ] && exit 0

# The restored app is copied beside its destination first and checked there, so a failed or
# interrupted copy never becomes the installed app: the switch is one rename.
staging="$app.restoring-$(date +%s)-$$"
if ! /usr/bin/ditto "$backup" "$staging"; then
  record false
  exit 1
fi
if [ ! -f "$staging/Contents/Info.plist" ] || [ "$(version_of "$staging")" != "$previous" ]; then
  record false
  exit 1
fi
# The failed app is moved aside, never deleted recursively: the operator keeps it for diagnosis.
if [ -e "$app" ] && ! /bin/mv "$app" "$failed"; then
  record false
  exit 1
fi
if ! /bin/mv "$staging" "$app"; then
  # Both originals stay recoverable: the failed app goes back, the checked copy stays beside it.
  if [ ! -e "$app" ] && [ -e "$failed" ]; then
    /bin/mv "$failed" "$app"
  fi
  record false
  exit 1
fi

# The attempt is settled by this restore: the rollback record owns it from here on.
/bin/rm -f "$marker"
record true
[ "$relaunch" = yes ] && /usr/bin/open "$app"
exit 0
