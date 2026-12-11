#!/bin/sh
# Writes 25 MiB: far more than the 64 KiB bound its test sets, and under the
# 64 MiB P1 capture bound, which this fixture is not sized to outrun.
exec /bin/dd if=/dev/zero bs=65536 count=400 2>/dev/null
