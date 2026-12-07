#!/usr/bin/env bash
# Encode rendered frames + the final mix into the delivery MP4.
#   film/encode.sh <frames_dir> <mix.wav> <out.mp4>
# Frames are captured at 2x (3840x2160) and downscaled here with Lanczos (supersampling).
# H.264 High, 1920x1080, 60 fps, BT.709 limited range, AAC 320 kb/s, fast-start for the web.
set -euo pipefail
FRAMES="$1"; MIX="$2"; OUT="$3"
ffmpeg -hide_banner -y \
  -framerate 60 -i "$FRAMES/f_%05d.jpg" \
  -i "$MIX" \
  -map 0:v -map 1:a \
  -vf "scale=1920:1080:in_color_matrix=bt601:in_range=full:out_color_matrix=bt709:out_range=tv:flags=lanczos+accurate_rnd+full_chroma_int,format=yuv420p" \
  -c:v libx264 -preset slow -crf 16 -profile:v high -level 4.2 -tune film \
  -x264-params "keyint=120:min-keyint=30:aq-mode=3:aq-strength=0.9:deblock=-1,-1" \
  -color_primaries bt709 -color_trc bt709 -colorspace bt709 -color_range tv \
  -c:a aac -b:a 320k -ar 48000 \
  -movflags +faststart -shortest \
  "$OUT"
ffprobe -v error -show_entries format=duration,size,bit_rate -show_entries stream=codec_name,width,height,r_frame_rate -of compact "$OUT"
