#!/bin/sh
# Echoes each line as soon as it is read; the shell's read is unbuffered, so no
# stdio block buffer can hide a line the caller just wrote.
while IFS= read -r line; do
  printf '%s\n' "$line"
done
