#!/bin/sh
# The update's rollback helper, run by the app that is about to be replaced: the coordinator starts
# it detached, before the install, and this script restores the backup it keeps until the new app
# reports that it started healthy.
#
# Arguments: app backup health rollback-json failed-copy previous-version-build marker timeout relaunch
app=$1
backup=$2
health=$3
rollback=$4
failed=$5
previous=$6
marker=$7
timeout=$8
relaunch=$9

elapsed=0
while [ ! -e "$health" ]; do
  # The coordinator settled the update without health: nothing is owed here.
  [ -e "$marker" ] || exit 0
  if [ "$elapsed" -ge "$timeout" ]; then
    break
  fi
  sleep 1
  elapsed=$((elapsed + 1))
done
[ -e "$health" ] && exit 0

# Restore only what an install replaced: an unchanged bundle means no new app ever started, so the
# running one stays exactly where it is.
[ -e "$backup/Contents/Info.plist" ] || exit 0
running=$(/usr/bin/plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist" 2>/dev/null)
build=$(/usr/bin/plutil -extract CFBundleVersion raw "$app/Contents/Info.plist" 2>/dev/null)
[ "$running $build" = "$previous" ] && exit 0

# The failed app is moved aside, never deleted recursively: the operator keeps it for diagnosis.
[ -e "$app" ] && /bin/mv "$app" "$failed"
restored=false
if /usr/bin/ditto "$backup" "$app"; then
  restored=true
elif [ ! -e "$app" ] && [ -e "$failed" ]; then
  # Nothing better to leave behind than the app that was there before the attempt.
  /bin/mv "$failed" "$app"
fi

escaped=$(printf '%s' "$failed" | sed 's/[\\"]/\\\\&/g')
printf '{"failedCopy":"%s","restored":%s}\n' "$escaped" "$restored" > "$rollback"

[ "$restored" = true ] || exit 1
[ "$relaunch" = yes ] && /usr/bin/open "$app"
exit 0
