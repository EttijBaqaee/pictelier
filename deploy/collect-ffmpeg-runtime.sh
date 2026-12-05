#!/bin/sh
set -eu
# The app uses software decoding to extract video posters. Keep Debian's FFmpeg
# and its linked codec libraries, without the desktop GPU driver dependency tree.
destination=${1:?output directory required}
mkdir -p "$destination/bin" "$destination/lib" "$destination/share/licenses"
cp /usr/bin/ffmpeg /usr/bin/ffprobe "$destination/bin/"
libraries=$(ldd /usr/bin/ffmpeg /usr/bin/ffprobe | awk '/=> \// { print $3 }' | sort -u)
for library in $libraries; do
  cp -L "$library" "$destination/lib/"
done
# Preserve distribution notices, including the full common license texts.
cp -a /usr/share/common-licenses "$destination/share/licenses/"
for directory in /usr/share/doc/*; do
  [ -f "$directory/copyright" ] || continue
  name=$(basename "$directory")
  mkdir -p "$destination/share/licenses/$name"
  cp -L "$directory/copyright" "$destination/share/licenses/$name/copyright"
done
cp -a /usr/share/ffmpeg "$destination/share/"
