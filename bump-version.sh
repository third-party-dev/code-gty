#!/usr/bin/env bash
# Sets the release version everywhere it is written: extension/package.json,
# the three Cargo.toml files, their lock files, and the Dockerfile's BUILD_IDs.
#
#   ./bump-version.sh patch|minor|major   next version
#   ./bump-version.sh X.Y.Z               this version
#   ./bump-version.sh --check             only check that every place agrees
#   add --dry-run to see what would change
#
# Only code-gty's own entries in the lock files change, never a dependency
# that has the same version. Needs perl; no cargo, npm or network. It does not
# commit, tag or push.
set -euo pipefail
cd "$(dirname "$(realpath "${BASH_SOURCE[0]}")")"

die() { printf 'bump-version: %s\n' "$*" >&2; exit 1; }
usage() { sed -n '2,/^set /{/^set /d;s/^# \{0,1\}//;p}' "$0"; }

toml='^\[package\]\n(?:(?!\[).*\n)*?version = "\K[^"\n]+'
crate() { printf '^name = "%s"\\nversion = "\\K[^"\\n]+' "$1"; }

# file and the pattern that matches just the version in it (one or more times)
PLACES=(
    extension/package.json      '^  "version": "\K[^"\n]+'
    extension/package-lock.json '^  "version": "\K[^"\n]+'
    extension/package-lock.json '^    "": \{\n      "name": "code-gty",\n      "version": "\K[^"\n]+'
    sidecar/Cargo.toml          "$toml"
    sidecar/Cargo.lock          "$(crate gty-sidecar)"
    app/Cargo.toml              "$toml"
    app/Cargo.lock              "$(crate gty)"
    app/Cargo.lock              "$(crate gty-sidecar)"
    app/browser/Cargo.toml      "$toml"
    app/browser/Cargo.lock      "$(crate gty-browser)"
    app/browser/Cargo.lock      "$(crate gty-sidecar)"
    Dockerfile                  '^ARG BUILD_ID=\K\S+'
)

found() {  # FILE PATTERN: the versions it matches, one per line
    RE="$2" perl -0777 -ne 'while (/$ENV{RE}/mg) { print "$&\n" }' "$1"
}

want="" dry=0 check=0
for arg in "$@"; do
    case "$arg" in
        -h|--help) usage; exit 0 ;;
        --check) check=1 ;;
        --dry-run) dry=1 ;;
        -*) die "unknown option: $arg" ;;
        *) [ -z "$want" ] || die "one version at a time"; want=$arg ;;
    esac
done
[ "$check" = 1 ] || [ -n "$want" ] || { usage >&2; exit 2; }
command -v perl >/dev/null || die "perl not found"

old="$(found "${PLACES[0]}" "${PLACES[1]}")"
[[ "$old" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "no X.Y.Z version in ${PLACES[0]}"

# Look at every place before changing any.
bad=0
for ((i = 0; i < ${#PLACES[@]}; i += 2)); do
    file=${PLACES[i]}
    [ -f "$file" ] || die "$file is missing"
    versions="$(found "$file" "${PLACES[i+1]}")"
    if [ -z "$versions" ]; then
        echo "$file: version not found (has its layout changed?)" >&2; bad=1
    elif [ "$(sort -u <<< "$versions")" != "$old" ]; then
        echo "$file: $(sort -u <<< "$versions" | paste -sd' '), but extension/package.json has $old" >&2; bad=1
    fi
done
[ "$bad" = 0 ] || die "the version is not the same everywhere; nothing changed"
if [ "$check" = 1 ]; then echo "$old everywhere"; exit 0; fi

IFS=. read -r major minor patch <<< "$old"
case "$want" in
    major) new=$((major + 1)).0.0 ;;
    minor) new=$major.$((minor + 1)).0 ;;
    patch) new=$major.$minor.$((patch + 1)) ;;
    *) new=${want#v} ;;
esac
num='(0|[1-9][0-9]*)'
[[ "$new" =~ ^$num\.$num\.$num$ ]] || die "'$want' is not major, minor, patch or X.Y.Z"
[ "$new" != "$old" ] || die "the version is already $old"
[ "$(printf '%s\n' "$old" "$new" | sort -V | tail -n1)" = "$new" ] || die "$new is older than $old"
! git rev-parse -q --verify "refs/tags/v$new" >/dev/null 2>&1 || die "tag v$new already exists"

echo "$old -> $new"
for ((i = 0; i < ${#PLACES[@]}; i += 2)); do
    file=${PLACES[i]}
    echo "  $file ($(found "$file" "${PLACES[i+1]}" | wc -l))"
    [ "$dry" = 1 ] || RE="${PLACES[i+1]}" NEW="$new" perl -0777 -pi -e 's/$ENV{RE}/$ENV{NEW}/mg' "$file"
done
if [ "$dry" = 1 ]; then echo "dry run: nothing changed"; exit 0; fi
echo "next: review with git diff, commit, then follow \"Each release\" in README.md"
