#!/bin/sh
# Writes two frames in one write, then stays alive so the channel stays open.
printf 'one\ntwo\n' >&3
/bin/sleep 30
