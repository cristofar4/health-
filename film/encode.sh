#!/usr/bin/env bash
# Grade and encode the rendered frames + the final mix into the delivery MP4.
#   film/encode.sh <frames_dir> <mix.wav> <out.mp4> [workers]
# film/finish.py downscales the 2x frames (3840x2160) to 1080p with Lanczos (supersampling), adds
# the bloom and anamorphic streak in linear light, and pipes raw RGB straight into x264.
# H.264 High, 1920x1080, 60 fps, BT.709 limited range, AAC 320 kb/s, fast-start for the web.
set -euo pipefail
FRAMES="$1"; MIX="$2"; OUT="$3"; WORKERS="${4:-4}"
HERE="$(cd "$(dirname "$0")" && pwd)"
COUNT=$(ls "$FRAMES" | grep -cE '^f_[0-9]{5}\.jpg$')
python3 "$HERE/finish.py" "$FRAMES" "$COUNT" "$WORKERS" | ffmpeg -hide_banner -y \
  -f rawvideo -pix_fmt rgb24 -s 1920x1080 -framerate 60 -i - \
  -i "$MIX" \
  -map 0:v -map 1:a \
  -vf "scale=out_color_matrix=bt709:out_range=tv:flags=accurate_rnd+full_chroma_int,format=yuv420p" \
  -c:v libx264 -preset slow -crf 16 -profile:v high -level 4.2 -tune film \
  -x264-params "keyint=120:min-keyint=30:aq-mode=3:aq-strength=0.9:deblock=-1,-1" \
  -color_primaries bt709 -color_trc bt709 -colorspace bt709 -color_range tv \
  -c:a aac -b:a 320k -ar 48000 \
  -movflags +faststart -shortest \
  "$OUT"
ffprobe -v error -show_entries format=duration,size,bit_rate -show_entries stream=codec_name,width,height,r_frame_rate -of compact "$OUT"
