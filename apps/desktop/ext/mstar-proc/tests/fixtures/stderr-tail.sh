#!/bin/sh
# 22000 three-byte characters on stderr: a 64 KiB tail window starts
# mid-character.
i=0
while [ "$i" -lt 22000 ]; do
  printf '中' >&2
  i=$((i + 1))
done
