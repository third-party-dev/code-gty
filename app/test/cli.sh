#!/bin/sh
# The launcher's control words (gty font|set|get|unset|profile) on a system
# without WebKitGTK: they run browser mode's program, with no library check
# and no viewer choice, and fail as "not in a gty terminal" (exit 3) when
# nothing answers.
#   cli.sh <gty command> cache|memory
#       cache: browser mode was unpacked into ~/.cache/gty/bin (no Python);
#       memory: nothing was unpacked (run from memory)
set -u
cmd=$1 mode=$2
fail() { echo "FAIL ($cmd cli, $mode): $*"; exit 1; }

# No controlling terminal at all.
out=$(setsid "$cmd" get size 2>&1 </dev/null); code=$?
printf '%s\nexit %s\n' "$out" "$code"
[ "$code" = 3 ] || fail "no terminal: exit $code, not 3"
printf '%s\n' "$out" | grep -q 'no terminal to talk to' || fail "no terminal: not the message"
printf '%s\n' "$out" | grep -q 'needs these libraries' && fail "the library check ran"

# A terminal that never answers (script's pty): exit 3 after the wait.
# A bad viewer setting does not matter to these words.
out=$(GTY_VIEWER=nonsense script -q -e -c "$cmd font Mono" /dev/null 2>&1 </dev/null); code=$?
printf '%s\nexit %s\n' "$out" "$code"
[ "$code" = 3 ] || fail "silent terminal: exit $code, not 3"
printf '%s\n' "$out" | grep -q 'no answer from the terminal' || fail "silent terminal: not the message"

# Usage errors: exit 2.
out=$("$cmd" font --size 2>&1 </dev/null); code=$?
[ "$code" = 2 ] || fail "usage: exit $code, not 2 ($out)"

case $mode in
    cache) ls "$HOME"/.cache/gty/bin/gty-browser-* >/dev/null 2>&1 || fail "browser mode not unpacked into ~/.cache/gty/bin" ;;
    memory) [ ! -e "$HOME/.cache/gty/bin" ] || fail "unpacked into ~/.cache/gty/bin instead of running from memory" ;;
esac
echo "ok ($cmd cli, $mode)"
