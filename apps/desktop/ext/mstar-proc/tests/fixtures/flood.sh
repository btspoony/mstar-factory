#!/bin/sh
# Writes far more than any test bound, so the reader's bound terminates the tree.
exec /bin/dd if=/dev/zero bs=65536 count=400 2>/dev/null
