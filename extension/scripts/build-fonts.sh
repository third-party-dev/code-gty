#!/bin/sh
# Rebuilds media/fonts/ from the pinned Nerd Fonts release: IosevkaTerm (the
# default) and JetBrains Mono. The output is committed; run this only to
# update or audit the fonts.
#
# The four <Font>NerdFontMono styles of each are shipped complete: every glyph
# and table is kept, the Nerd Font icons included. The only change is lossless
# conversion from TTF to WOFF2. (JetBrains Mono's ligatures stay in the font,
# but never form: the renderer draws one cell at a time.)
#
# Needs curl, unzip, sha256sum and python3 (fonttools is installed into a
# throwaway virtualenv).
set -eu

NF_TAG=v3.4.0
IOSEVKA_SHA=d4010247459253898a160fc494c6671f523788f8562f23f599cf881b2e3ac241
JETBRAINS_SHA=76f05ff3ace48a464a6ca57977998784ff7bdbb65a6d915d7e401cd3927c493c
NF_LICENSE_SHA=1f6ad4edae6479aaace3112ede5279a23284ae54b2a34db66357aef5f64df160

out=$(cd "$(dirname "$0")/../media/fonts" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fetch() { # <zip name> <sha256>
  curl -fsSL -o "$work/$1.zip" "https://github.com/ryanoasis/nerd-fonts/releases/download/$NF_TAG/$1.zip"
  echo "$2  $work/$1.zip" | sha256sum -c -
  mkdir "$work/$1" && unzip -q "$work/$1.zip" -d "$work/$1"
}
fetch IosevkaTerm "$IOSEVKA_SHA"
fetch JetBrainsMono "$JETBRAINS_SHA"
curl -fsSL -o "$work/NerdFonts-LICENSE" "https://raw.githubusercontent.com/ryanoasis/nerd-fonts/$NF_TAG/LICENSE"
echo "$NF_LICENSE_SHA  $work/NerdFonts-LICENSE" | sha256sum -c -

python3 -m venv "$work/venv"
"$work/venv/bin/pip" install -q fonttools==4.68.0 brotli==1.2.1

for font in IosevkaTerm JetBrainsMono; do
  for style in Regular Bold Italic BoldItalic; do
    "$work/venv/bin/python" -I -c '
import sys
from fontTools.ttLib import TTFont
src, dst = sys.argv[1:]
f = TTFont(src, recalcTimestamp=False)
f.flavor = "woff2"
f.save(dst)
a, b = TTFont(src), TTFont(dst)
assert a["maxp"].numGlyphs == b["maxp"].numGlyphs and a.getBestCmap() == b.getBestCmap() and sorted(a.keys()) == sorted(b.keys()), dst
' "$work/$font/${font}NerdFontMono-$style.ttf" "$out/${font}NerdFontMono-$style.woff2"
  done
done

cp "$work/IosevkaTerm/LICENSE.md" "$out/IosevkaTerm-LICENSE.md"
cp "$work/JetBrainsMono/OFL.txt" "$out/JetBrainsMono-LICENSE.txt"
cp "$work/NerdFonts-LICENSE" "$out/NerdFonts-LICENSE.md"

ls -l "$out"
