#!/bin/sh
# Writes exactly 64 MiB of ASCII to stdout for the P1 bridge probe.
/usr/bin/head -c 67108864 /dev/zero | /usr/bin/tr '\000' 'a'
