#!/bin/bash
# usage: gate.sh <gate-name> <logdir>   ; prints "GATE <name> PASS|FAIL rc" ; full log in <logdir>/<name>.log
R=/opt/ityssd/thirdparty-ws/code-gty
g=$1; d=$2; mkdir -p "$d"; log="$d/$g.log"
case $g in
  G-ts) cmd="cd $R/extension && npm ci && npm run typecheck && npm run lint && npm run build && npm run test:unit";;
  G-rs) cmd="cd $R/sidecar && cargo clippy --all-targets -- -D warnings && cargo test";;
  G-docker-unit) cmd="cd $R && docker build --target sidecar-check .";;
  G-docker-conf) cmd="cd $R && docker build --target test-conformance .";;
  G-docker-webview) cmd="cd $R && docker build --target test-webview .";;
  G-docker-app) cmd="cd $R && docker build --target test-app . && docker build --target test-app-deps .";;
  G-docker-ci) cmd="cd $R && docker build --target ci .";;
  G-audit) cmd="cd $R && docker build --target sidecar-audit .";;
  G-termseq) cmd="cd $R/sidecar && cargo build && cd ../extension && GTY_TERMSEQ=1 npm run test:conformance";;
  *) echo "unknown gate"; exit 2;;
esac
start=$(date +%s)
echo "\$ $cmd" > "$log"
bash -c "$cmd" >> "$log" 2>&1; rc=$?
dur=$(( $(date +%s) - start ))
if [ $rc -eq 0 ]; then r=PASS; else r=FAIL; fi
echo "GATE $g $r rc=$rc ${dur}s" | tee -a "$log"
exit $rc
