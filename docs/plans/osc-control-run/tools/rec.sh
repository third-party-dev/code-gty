#!/bin/bash
# rec.sh before|after <step>      ; writes docs/plans/osc-control-run/step-<step>/{before,after}.txt
# rec.sh gate <step> <gate> <logdir> ; appends gate result (+200-line tail if failed) to gate.txt
# rec.sh patch <step> <file...>   ; writes step.patch (git diff of tracked + full text of untracked)
R=/opt/ityssd/thirdparty-ws/code-gty
what=$1; st=$2; D=docs/plans/osc-control-run/step-$st; mkdir -p $D
case $what in
  before|after) { echo "## git status --porcelain"; git status --porcelain; echo; echo "## git diff --stat"; git diff --stat; } > $D/$what.txt;;
  gate) g=$3; log=$4/$g.log; { echo "=== $g ($(date -Is))"; head -1 $log; tail -1 $log;
        if ! tail -1 $log | grep -q ' PASS '; then echo "--- last 200 lines"; tail -200 $log; fi; echo; } >> $D/gate.txt;;
  patch) shift 2; : > $D/step.patch
        for f in "$@"; do
          if git ls-files --error-unmatch "$f" >/dev/null 2>&1; then git diff -- "$f" >> $D/step.patch
          elif [ -f "$f" ]; then git diff --no-index /dev/null "$f" >> $D/step.patch
          elif [ -d "$f" ]; then find "$f" -type f | sort | while read x; do git diff --no-index /dev/null "$x" >> $D/step.patch; done; fi
        done;;
esac
