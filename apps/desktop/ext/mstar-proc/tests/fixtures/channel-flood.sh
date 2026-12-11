#!/bin/sh
# Writes one line one byte longer than a frame to descriptor 3.
/usr/bin/head -c 65537 /dev/zero | /usr/bin/tr '\000' 'a' >&3
printf '\n' >&3
