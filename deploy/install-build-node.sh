#!/bin/sh
set -eu
# Pin official distribution checksums instead of a mutable Docker tag.
version=26.15.1
case "$(dpkg --print-architecture)" in
  amd64) arch=x64; digest=382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae;;
  arm64) arch=arm64; digest=47740c479c839dec174bfffccda8207540211c4d33031759fa168472f2fa6420;;
  ppc64el) arch=ppc64le; digest=08d45b0bb57bf563858699de317ba194fe209915373fef3083c0f3d07bf14338;;
  s390x) arch=s390x; digest=3a8ab9b9a1a7072c4ca1621e779378dbf6f0c2d7558ec52d4ca581bd9f6b110b;;
  *) echo 'No verified Node distribution for this architecture.' >&2; exit 1;;
esac
file=node-v$version-linux-$arch.tar.xz
cd /tmp
curl --connect-timeout 12 --max-time 80 --retry 2 -fsSL "https://nodejs.org/dist/v$version/$file" -o "$file"
echo "$digest  $file" | sha256sum -c -
tar -xJf "$file" --strip-components=1 -C /usr/local
rm -f -- "/tmp/$file"
node -v && npm -v
