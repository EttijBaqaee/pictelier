#!/bin/sh
set -eu
# FFmpeg 9.1, signed by FCF986EA15E6E293A5644F10B4322F04D67658D8.
# Optional first argument: a previously downloaded, identical source archive.
archive=${1:-/tmp/ffmpeg-9.1.tar.xz}
url=https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz
if [ ! -f "$archive" ]; then curl -fsSL --connect-timeout 12 --retry 2 --max-time 60 "$url" -o "$archive"; fi
echo "1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433  $archive" | sha256sum -c -
root=${POSTER_PREFIX:-/opt/ffmpeg}
mkdir -p ffmpeg-source "$root/share/licenses"
tar -xJf "$archive" --strip-components=1 -C ffmpeg-source
cp "$0" "$root/share/licenses/build-poster-runtime.sh"
cd ffmpeg-source
./configure --prefix="$root" --disable-autodetect --disable-everything --disable-network \
  --disable-doc --disable-debug --disable-static --enable-shared --disable-x86asm \
  --disable-ffplay --enable-ffmpeg --enable-ffprobe --disable-avdevice --enable-pthreads \
  --enable-libdav1d --enable-protocol=file,pipe --enable-demuxer=mov,matroska,avi,mpegts,mpegvideo,h264,hevc \
  --enable-parser=h264,hevc,av1,vp8,vp9,mpeg4video,mpegvideo,mjpeg,aac \
  --enable-decoder=h264,hevc,vp8,vp9,libdav1d,mpeg4,mpeg1video,mpeg2video,mjpeg,png,prores,aac,opus \
  --enable-encoder=mjpeg --enable-muxer=image2,image2pipe --enable-filter=scale,format,transpose,hflip,vflip,rotate,trim,fps,select,setpts,buffer,buffersink \
  --enable-swscale --enable-small
make -j"${BUILD_JOBS:-2}"
make install-progs install-libs
cp COPYING.LGPLv2.1 LICENSE.md "$root/share/licenses/"
printf 'Corresponding unmodified FFmpeg source: %s\nBuild: see build-poster-runtime.sh\n' "$url" > "$root/share/licenses/SOURCE"
if [ -f /usr/share/doc/libdav1d6/copyright ]; then cp /usr/share/doc/libdav1d6/copyright "$root/share/licenses/dav1d"; fi
cp -L "$(ldd "$root/lib/libavcodec.so" | awk '/libdav1d.so/ {print $3; exit}')" "$root/lib/$(ldd "$root/lib/libavcodec.so" | awk '/libdav1d.so/ {print $1; exit}')"
LD_LIBRARY_PATH="$root/lib" "$root/bin/ffmpeg" -version
LD_LIBRARY_PATH="$root/lib" "$root/bin/ffprobe" -version
