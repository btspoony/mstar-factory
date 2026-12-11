#!/bin/sh
# Reads one line from descriptor 3 and writes one line back.
IFS= read -r line <&3
printf '%s\n' "$line" >&3
