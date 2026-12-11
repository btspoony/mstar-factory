#!/bin/sh
# Reports the variables it was given; an unset variable proves it was not inherited.
printf 'A=%s\nB=%s\nHOME=%s\n' "${A-<unset>}" "${B-<unset>}" "${HOME-<unset>}"
printf 'cwd=%s\n' "$(pwd)"
