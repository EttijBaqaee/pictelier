#!/bin/sh
set -eu
export LD_LIBRARY_PATH="/opt/ffmpeg/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
exec "/opt/ffmpeg/bin/$(basename "$0")" "$@"
