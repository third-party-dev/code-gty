#!/usr/bin/env bash
# Builds code-gty in containers. Docker with BuildKit is the only requirement;
# the steps themselves are in the Dockerfile.
#
#   ./build.sh           everything: the VSIXes and the native apps, all platforms
#   ./build.sh vsix      just the VSIXes, into dist/
#   ./build.sh app       just the native apps, into dist/app/
#   ./build.sh test      all container tests (what CI runs); writes no files
#   ./build.sh audit     licence and advisory audit of the Rust dependencies
#   ./build.sh wasm      just ghostty-vt.wasm, into extension/media/
#
# Options:
#   --linux      VSIXes for Linux and Alpine only (faster)
#   --out DIR    write to DIR instead of dist/
#   --no-cache   rebuild every step
#
# The macOS apps built here are for development; releases build them on macOS
# (.github/workflows/build.yml).
set -euo pipefail
CALLER_DIR="$PWD"
cd "$(dirname "$(realpath "${BASH_SOURCE[0]}")")"

die() { printf 'build: %s\n' "$*" >&2; exit 1; }
usage() { sed -n '2,/^set /{/^set /d;s/^# \{0,1\}//;p}' "$0"; }

what="" targets=all out="" flags=()
while [ $# -gt 0 ]; do
    case "$1" in
        -h|--help) usage; exit 0 ;;
        --linux) targets=linux ;;
        --out) [ -n "${2:-}" ] || die "--out needs a directory"; out=$2; shift ;;
        --no-cache) flags+=(--no-cache) ;;
        all|vsix|app|test|audit|wasm) [ -z "$what" ] || die "one thing at a time"; what=$1 ;;
        *) die "unknown argument: $1 (see --help)" ;;
    esac
    shift
done
what=${what:-all}
case "$what" in
    test|audit) [ -z "$out" ] || die "$what writes no files, so --out does nothing" ;;
    wasm) out=${out:-extension/media} ;;
    *) out=${out:-dist} ;;
esac
case "$what" in
    all|vsix) ;;
    *) [ "$targets" = all ] || die "--linux only applies to the VSIXes" ;;
esac
# --out is relative to where the script was called from.
case "$out" in ""|/*|dist|extension/media) ;; *) out="$CALLER_DIR/$out" ;; esac

command -v docker >/dev/null || die "docker not found"
docker info >/dev/null 2>&1 || die "cannot reach the Docker daemon (is it running, and may you use it?)"

build() {  # TARGET [docker build arguments]
    local target=$1; shift
    echo "==> $target"
    DOCKER_BUILDKIT=1 docker build --target "$target" ${flags[@]+"${flags[@]}"} "$@" .
}
vsix() { build dist --build-arg "SIDECAR_TARGETS=$targets" --output "type=local,dest=$out"; }
app() { build app-out --output "type=local,dest=$out/app"; }

# Each docker build copies the source when it starts, so an edit between the
# two would mix versions.
source_state() {
    git ls-files -z -co --exclude-standard -- app extension sidecar vt-wasm Dockerfile .dockerignore 2>/dev/null |
        xargs -0 -r sha256sum 2>/dev/null || true
}

case "$what" in
    all)
        before="$(source_state)"
        vsix
        [ "$(source_state)" = "$before" ] ||
            die "the source changed while the VSIXes were building; run it again so the apps match them"
        app ;;
    vsix) vsix ;;
    app) app ;;
    test) build ci --output type=cacheonly ;;
    audit) build sidecar-audit --output type=cacheonly ;;
    wasm) build vt-wasm-out --output "type=local,dest=$out" ;;
esac

# Other versions may be in the directory too: SHA256SUMS lists this build.
for dir in "$out" "$out/app"; do
    case "$what:$dir" in test:*|audit:*|wasm:*|vsix:*/app|app:"$out") continue ;; esac
    echo "==> $dir"
    (cd "$dir" && sha256sum -c SHA256SUMS)
done
echo "done"
