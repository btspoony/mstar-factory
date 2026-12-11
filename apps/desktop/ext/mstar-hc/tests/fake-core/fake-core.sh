#!/bin/sh
# A fake hc core for the mstar-hc tests. It is run as `<this file> connect`
# and speaks JSON-RPC 2.0 on stdin/stdout: one `hello`, then one
# `terminal.list`. The file's own name picks its behaviour; the symlinks
# beside it are the named cases. No external commands are used: the port
# hands the child only HOME/TMPDIR/XDG paths, so PATH is unset here.
mode=${0##*/}
mode=${mode%.sh}

hang() { while :; do read -r line || break; done; }

case "$mode" in
  exit) exit 7 ;;
  silent) hang; exit 0 ;;
esac

read -r request || exit 3
case "$request" in
  *'"method":"hello"'*) : ;;
  *) exit 3 ;;
esac

hello() { echo "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":$1}"; }
refuse() { echo "{\"jsonrpc\":\"2.0\",\"id\":2,\"error\":$1}"; }

case "$mode" in
  unsupported)
    echo '{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"unsupported_generation","data":{"kind":"unsupported_generation"}}}'
    exit 0
    ;;
  null-error)
    echo '{"jsonrpc":"2.0","id":1,"error":null}'
    exit 0
    ;;
  bad-error)
    echo '{"jsonrpc":"2.0","id":1,"error":{"code":"-32000","message":"unsupported_generation"}}'
    exit 0
    ;;
  old)
    hello '{"generation":1,"version":"0.1.21","core":{"id":"fake","name":"fake"},"framed":false,"methods":["hello","terminal.list"],"features":[]}'
    ;;
  prerelease)
    hello '{"generation":1,"version":"0.1.22-rc.1","core":{"id":"fake","name":"fake"},"framed":false,"methods":["hello","terminal.list"],"features":[]}'
    ;;
  garbage)
    hello '{"generation":1,"version":"0.1.22garbage","core":{"id":"fake","name":"fake"},"framed":false,"methods":["hello","terminal.list"],"features":[]}'
    ;;
  floor)
    hello '{"generation":1,"version":"0.1.22","core":{"id":"fake","name":"fake"},"framed":false,"methods":["hello","terminal.list"],"features":[]}'
    ;;
  noread)
    # Answers `hello`, then never reads stdin again.
    hello '{"generation":1,"version":"0.1.23","core":{"id":"fake","name":"fake"},"framed":false,"methods":["hello","terminal.list"],"features":[]}'
    while :; do :; done
    ;;
  early)
    # Answers `hello`, then answers `terminal.list` with the matching id
    # without ever reading that request and never reads stdin again.
    hello '{"generation":1,"version":"0.1.23","core":{"id":"fake","name":"fake"},"framed":false,"methods":["hello","terminal.list"],"features":[]}'
    echo '{"jsonrpc":"2.0","id":2,"result":{"terminals":[],"hidden_finished":0,"machines":[]}}'
    while :; do :; done
    ;;
  *)
    hello '{"generation":1,"version":"0.1.23","core":{"id":"fake","name":"fake"},"framed":false,"methods":["hello","terminal.list"],"features":[]}'
    ;;
esac

read -r request || exit 3
case "$request" in
  *'"method":"terminal.list"'*) : ;;
  *) exit 3 ;;
esac

case "$mode" in
  malformed)
    printf 'this is not a JSON-RPC message\n'
    ;;
  flood)
    i=0
    while [ "$i" -lt 5000 ]; do
      echo '{"jsonrpc":"2.0","id":99,"result":{}}'
      i=$((i+1))
    done
    ;;
  null-list-error)
    echo '{"jsonrpc":"2.0","id":2,"error":null}'
    ;;
  refuse)
    refuse '{"code":-32000,"message":"refused","data":{"kind":"invalid_labels"}}'
    ;;
  empty)
    echo '{"jsonrpc":"2.0","id":2,"result":{"terminals":[],"hidden_finished":0,"machines":[]}}'
    ;;
  env)
    echo "{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"terminals\":[{\"address\":\"t7\",\"labels\":{\"home\":\"${HOME-unset}\",\"hc_session\":\"${HC_SESSION-unset}\",\"hc_socket\":\"${HC_SOCKET-unset}\"},\"state\":\"live\"}],\"hidden_finished\":0,\"machines\":[]}}"
    ;;
  labels)
    case "$request" in
      *'"labels":{"factory_id":"f1"}'*)
        echo '{"jsonrpc":"2.0","id":2,"result":{"terminals":[{"address":"t7","labels":{"factory_id":"f1"},"state":"live"}],"hidden_finished":0,"machines":[]}}'
        ;;
      *)
        refuse '{"code":-32000,"message":"missing labels","data":{"kind":"invalid_labels"}}'
        ;;
    esac
    ;;
  *)
    echo '{"jsonrpc":"2.0","id":2,"result":{"terminals":[{"address":"t7","labels":{"factory_id":"f1"},"state":"live"}],"hidden_finished":0,"machines":[]}}'
    ;;
esac
