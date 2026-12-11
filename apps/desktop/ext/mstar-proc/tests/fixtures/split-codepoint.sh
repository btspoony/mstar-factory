#!/bin/sh
# Splits the three UTF-8 bytes of U+4E2D across two writes.
printf '\344\270'
/bin/sleep 1
printf '\255'
