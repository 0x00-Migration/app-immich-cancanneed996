#!/usr/bin/env bash
# Assembles the self-contained Immich runtime consumed by the Dopame backend.
# Expected host: Ubuntu 24.04 with node 24, postgresql-16 (+pgvector), valkey,
# ffmpeg, perl, unzip and build-essential. CI runs this on ubuntu-24.04.
#
# IMMICH_SOURCE  - optional local checkout used instead of fetching from GitHub
# SKIP_GEODATA=1 - skip the geodata download (local experiments only)
set -euo pipefail
export LC_ALL=C
cd "$(dirname "$0")/.."
project=$PWD
stage=$(mktemp -d "${TMPDIR:-/tmp}/immich-runtime.XXXXXX")
cleanup() { [ -n "${KEEP_STAGE:-}" ] || rm -rf "$stage"; }
trap cleanup EXIT

revision=${IMMICH_REVISION:-b6b4b80df113656bfa4872cab31c7319e89438a9}
source_url=${IMMICH_SOURCE_URL:-https://github.com/immich-app/immich.git}
runtime=$project/runtime
rm -rf "$runtime"
mkdir -p "$runtime"

step() { printf '\n== %s\n' "$*"; }

step "Fetching Immich v3.4.2 sources"
mkdir -p "$stage/src"
if [ -n "${IMMICH_SOURCE:-}" ]; then
  git -C "$IMMICH_SOURCE" archive "$revision" | tar -x -C "$stage/src"
else
  git -C "$stage/src" init -q
  git -C "$stage/src" fetch -q --depth 1 "$source_url" "$revision"
  git -C "$stage/src" checkout -q FETCH_HEAD
fi
if ! (cd "$stage/src" && git apply --whitespace=nowarn "$project/patches/immich-dopame.patch" 2>/dev/null); then
  (cd "$stage/src" && patch -p1 --batch --forward --silent < "$project/patches/immich-dopame.patch")
fi

step "Installing pnpm"
pnpm_version=$(node -p "require('$stage/src/package.json').packageManager.split('@')[1]")
npm install --silent --no-audit --no-fund --prefix "$stage/tools" "pnpm@$pnpm_version"
export PATH="$stage/tools/node_modules/.bin:$PATH"

step "Installing workspace dependencies"
cd "$stage/src"
export NODE_OPTIONS=--max-old-space-size=6144
pnpm install --frozen-lockfile --filter immich... --filter immich-web...

step "Building SDK, plugin SDK, web and server"
pnpm --filter @immich/sdk build
pnpm --filter @immich/plugin-sdk build
pnpm --filter immich-web build
pnpm --filter immich build

step "Deploying the production server"
# Unlike the upstream image we keep optional dependencies so the prebuilt
# sharp/libvips binaries land in the payload instead of being rebuilt.
pnpm --filter immich --prod deploy "$stage/app"

step "Assembling runtime payload"
payload=$stage/payload
mkdir -p "$payload"/glibc "$payload"/lib "$payload"/licenses
mkdir -p "$payload"/node/bin "$payload"/valkey/bin "$payload"/ffmpeg/bin "$payload"/perl/bin
mkdir -p "$payload"/postgres/usr/lib/postgresql/16/bin "$payload"/postgres/usr/lib/postgresql/16/lib
mkdir -p "$payload"/postgres/usr/share/postgresql
mkdir -p "$payload"/immich-build/www

node_bin=$(realpath "$(command -v node)")
cp "$node_bin" "$payload/node/bin/node"
node_license=$(dirname "$(dirname "$node_bin")")/LICENSE
[ -f "$node_license" ] && cp "$node_license" "$payload/licenses/node-LICENSE"

cp -a "$stage/app/." "$payload/immich-app/"
cp -a "$stage/src/web/build/." "$payload/immich-build/www/"

step "Fetching geodata"
geodata=$payload/immich-build/geodata
mkdir -p "$geodata"
if [ -z "${SKIP_GEODATA:-}" ]; then
  for name in admin1CodesASCII.txt admin2Codes.txt countryInfo.txt; do
    curl -fsSL --retry 3 -o "$geodata/$name" "https://download.geonames.org/export/dump/$name"
  done
  curl -fsSL --retry 3 -o "$stage/cities500.zip" "https://download.geonames.org/export/dump/cities500.zip"
  unzip -p "$stage/cities500.zip" cities500.txt > "$geodata/cities500.txt"
  curl -fsSL --retry 3 -o "$geodata/ne_10m_admin_0_countries.geojson" \
    "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_10m_admin_0_countries.geojson"
  date -u +%F > "$geodata/geodata-date.txt"
else
  echo "SKIP_GEODATA set: reverse geocoding will stay disabled"
fi

step "Staging PostgreSQL"
cp -a /usr/lib/postgresql/16/bin/. "$payload/postgres/usr/lib/postgresql/16/bin/"
cp -a /usr/lib/postgresql/16/lib/. "$payload/postgres/usr/lib/postgresql/16/lib/"
cp -a /usr/share/postgresql/16 "$payload/postgres/usr/share/postgresql/16"

step "Staging valkey, ffmpeg and perl"
cp "$(realpath "$(command -v valkey-server)")" "$payload/valkey/bin/valkey-server"
cp "$(realpath "$(command -v ffmpeg)")" "$payload/ffmpeg/bin/ffmpeg"
cp "$(realpath "$(command -v ffprobe)")" "$payload/ffmpeg/bin/ffprobe"
cp "$(realpath "$(command -v perl)")" "$payload/perl/bin/perl"
perl_mm=$(perl -V:version | tr -d "'" | sed 's/^version=//' | cut -d. -f1-2)
mkdir -p "$payload/perl/lib/x86_64-linux-gnu/perl" "$payload/perl/share/perl"
cp -a /usr/lib/x86_64-linux-gnu/perl-base "$payload/perl/lib/x86_64-linux-gnu/perl-base"
cp -a "/usr/lib/x86_64-linux-gnu/perl/$perl_mm" "$payload/perl/lib/x86_64-linux-gnu/perl/$perl_mm"
cp -a "/usr/share/perl/$perl_mm" "$payload/perl/share/perl/$perl_mm"

step "Collecting the shared libraries"
lib=/usr/lib/x86_64-linux-gnu
cp -L /lib64/ld-linux-x86-64.so.2 "$payload/glibc/ld-linux-x86-64.so.2" 2>/dev/null ||
  cp -L "$lib/ld-linux-x86-64.so.2" "$payload/glibc/ld-linux-x86-64.so.2"
collect() {
  local elf so
  for elf in "$@"; do
    ldd "$elf" 2>/dev/null |
      awk '/=> \//{print $3} /^\t\//{print $1}' |
      while read -r so; do
        cp -Ln "$so" "$payload/lib/" 2>/dev/null || true
      done
  done
}
collect "$payload/node/bin/node" \
  "$payload/valkey/bin/valkey-server" \
  "$payload/ffmpeg/bin/ffmpeg" \
  "$payload/ffmpeg/bin/ffprobe" \
  "$payload/perl/bin/perl" \
  "$payload"/postgres/usr/lib/postgresql/16/bin/* \
  "$payload"/postgres/usr/lib/postgresql/16/lib/*.so*
while IFS= read -r -d '' elf; do collect "$elf"; done < <(find "$payload/perl" -name '*.so' -print0)
# libc loads the NSS modules with dlopen, which ldd cannot see.
for so in libnss_files.so.2 libnss_dns.so.2 libnss_compat.so.2 libnsl.so.1 libanl.so.1 libBrokenLocale.so.1; do
  [ -e "$lib/$so" ] && cp -Ln "$lib/$so" "$payload/lib/"
done

step "Collecting third-party licenses"
for pkg in postgresql-16 valkey-server ffmpeg perl; do
  [ -f "/usr/share/doc/$pkg/copyright" ] && cp "/usr/share/doc/$pkg/copyright" "$payload/licenses/$pkg-copyright"
done

step "Fetching static patchelf"
# The release asset is pinned by checksum; the mirrors only help when the
# GitHub download endpoint is slow or blocked.
patchelf_sha=ce84f2447fb7a8679e58bc54a20dc2b01b37b5802e12c57eece772a6f14bf3f0
fetch_patchelf() {
  curl -fsSL --retry 2 --connect-timeout 20 --max-time 180 \
    --speed-limit 1024 --speed-time 30 -o "$stage/patchelf.tar.gz" "$1" &&
    echo "$patchelf_sha  $stage/patchelf.tar.gz" | sha256sum -c -
}
fetch_patchelf "${PATCHELF_URL:-https://github.com/NixOS/patchelf/releases/download/0.18.0/patchelf-0.18.0-x86_64.tar.gz}" ||
  fetch_patchelf "https://gh-proxy.com/https://github.com/NixOS/patchelf/releases/download/0.18.0/patchelf-0.18.0-x86_64.tar.gz" ||
  fetch_patchelf "https://ghfast.top/https://github.com/NixOS/patchelf/releases/download/0.18.0/patchelf-0.18.0-x86_64.tar.gz"
tar -xzOf "$stage/patchelf.tar.gz" ./bin/patchelf > "$runtime/patchelf"
chmod 755 "$runtime/patchelf"

step "Packaging the runtime"
tar -C "$payload" --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -cf - . |
  gzip -6n > "$runtime/runtime.tar.gz"
sha256sum "$runtime/runtime.tar.gz" | cut -d' ' -f1 > "$runtime/runtime.sha256"

du -sh "$payload" "$runtime/runtime.tar.gz"
ls -l "$runtime"
