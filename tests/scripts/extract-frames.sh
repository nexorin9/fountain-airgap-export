#!/usr/bin/env bash
# Extract N evenly-spaced video frames as raw bytes, suitable for use as a
# recorded-frame fixture (tests/fixtures/recorded-frames/sample.bin).
#
# This script intentionally uses ffmpeg:
#   - decode the source .webm/.mp4 at the sender's 30 fps target
#   - render each frame to PNG (lossless) into a temp dir
#   - call scripts/recorded-frames-to-bin.mjs to concatenate the frame
#     bytes into one .bin file consumable by
#     src/receiver/recorded-frame-fixture.ts → loadFixture()
#
# Why a separate Node script for the packing step:
#   - ffmpeg itself cannot emit a "concatenated packFrame bytes" blob
#     directly (it does not know about our 20-byte protocol header).
#   - The Node script reads the PNGs, asks the local fountain encoder to
#     produce frames, and writes a single .bin.
#
# Usage:
#   bash tests/scripts/extract-frames.sh <input.webm|input.mp4> \
#       [frameCount=100] \
#       [output=tests/fixtures/recorded-frames/sample.bin] \
#       [sessionId=0x1234] [blockLen=256]
#
# Requires:
#   - ffmpeg in $PATH (apt install ffmpeg / brew install ffmpeg)
#   - Node >= 20 (already required by package.json)
#
# This script is NOT executed during `npm run test` — the committed
# sample.bin fixture is regenerated manually with this script when needed.
# In CI / offline dev, sample.bin is the source of truth (see README).

set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "usage: $0 <input.webm|input.mp4> [frameCount=100] [output=tests/fixtures/recorded-frames/sample.bin] [sessionId=0x1234] [blockLen=256]" >&2
  exit 64
fi

INPUT="$1"
FRAME_COUNT="${2:-100}"
OUTPUT="${3:-tests/fixtures/recorded-frames/sample.bin}"
SESSION_ID_HEX="${4:-0x1234}"
BLOCK_LEN="${5:-256}"

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "error: ffmpeg not found in PATH" >&2
  echo "  install: apt-get install ffmpeg OR brew install ffmpeg" >&2
  exit 127
fi

if [[ ! -f "$INPUT" ]]; then
  echo "error: input file '$INPUT' not found" >&2
  exit 66
fi

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TMPDIR_FRAMES="$(mktemp -d -t fountain-frames-XXXXXX)"
trap 'rm -rf "$TMPDIR_FRAMES"' EXIT

echo "[extract-frames] decoding $INPUT → $FRAME_COUNT PNG frames @ 30fps"
ffmpeg -hide_banner -loglevel error -i "$INPUT" \
  -vf "fps=30,scale=640:480" \
  -frames:v "$FRAME_COUNT" \
  "$TMPDIR_FRAMES/frame-%05d.png"

COUNT=$(ls "$TMPDIR_FRAMES"/frame-*.png 2>/dev/null | wc -l | tr -d ' ')
if [[ "$COUNT" -lt 1 ]]; then
  echo "error: ffmpeg produced 0 frames from '$INPUT'" >&2
  exit 1
fi
echo "[extract-frames] decoded $COUNT frames"

mkdir -p "$(dirname "$OUTPUT")"
echo "[extract-frames] packing frames → $OUTPUT (session=$SESSION_ID_HEX blockLen=$BLOCK_LEN)"
node "$REPO_ROOT/scripts/recorded-frames-to-bin.mjs" \
  --frames-dir "$TMPDIR_FRAMES" \
  --output "$OUTPUT" \
  --session-id "$SESSION_ID_HEX" \
  --block-len "$BLOCK_LEN"

echo "[extract-frames] done → $OUTPUT"
ls -lh "$OUTPUT"