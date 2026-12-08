#!/usr/bin/env bash
# End-to-end smoke test of the built Dopame bundle: unpack the packaged
# runtime, boot PostgreSQL/Valkey/Immich through the platform listen shim and
# exercise the core APIs (sign-up, upload, timeline, EXIF job, album, share,
# user management). Run after scripts/package-runtime.sh and acdev build.
set -euo pipefail
cd "$(dirname "$0")/.."
for file in .acde/backend/server.js .acde/backend/acde-listen.js .acde/backend/runtime/runtime.tar.gz; do
  [ -f "$file" ] || { echo "missing $file: run scripts/package-runtime.sh and acdev build first"; exit 1; }
done
command -v bun >/dev/null || { echo "bun is required for the packaged backend"; exit 1; }

work=$(mktemp -d)
backend_pid=
cleanup() {
  [ -n "$backend_pid" ] && kill "$backend_pid" 2>/dev/null || true
  wait 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

export ACDE_APP_DATA=$work/data
export ACDE_APP_SOCKETS=$work/sockets
mkdir -p "$ACDE_APP_DATA" "$ACDE_APP_SOCKETS"
# An unclean shutdown can leave a stale listener behind; the backend must cope.
python3 - "$ACDE_APP_SOCKETS/immich.sock" <<'EOF'
import socket, sys
s = socket.socket(socket.AF_UNIX)
s.bind(sys.argv[1])
EOF

bun --preload ./.acde/backend/acde-listen.js .acde/backend/server.js > "$work/backend.log" 2>&1 &
backend_pid=$!

sock=$ACDE_APP_SOCKETS/3000.sock
api() { curl -sS --unix-socket "$sock" "$@"; }
fail() {
  echo "FAIL: $*"
  tail -n 200 "$work/backend.log"
  exit 1
}

echo "waiting for the packaged backend (first boot unpacks the runtime)"
ready=
for _ in $(seq 1 900); do
  ready=$(api http://localhost/_dopame/ready 2>/dev/null || true)
  case $ready in *'"ready":true'*) break ;; esac
  kill -0 "$backend_pid" 2>/dev/null || fail "backend exited while starting"
  sleep 1
done
case $ready in *'"ready":true'*) ;; *) fail "backend did not become ready" ;; esac
echo "backend is ready"

echo "checking ping"
api -f http://localhost/api/server/ping >/dev/null || fail "ping"

echo "checking web frontend"
api -f http://localhost/ | grep -qi '<!doctype html' || fail "web index"

echo "signing up the admin user"
api -f -X POST http://localhost/api/auth/admin-sign-up \
  -H 'content-type: application/json' \
  -d '{"email":"admin@acde.local","password":"acde-smoke-pass","name":"Admin"}' >/dev/null || fail "sign-up"

echo "logging in"
token=$(api -f -X POST http://localhost/api/auth/login \
  -H 'content-type: application/json' \
  -d '{"email":"admin@acde.local","password":"acde-smoke-pass"}' |
  python3 -c 'import json,sys; print(json.load(sys.stdin)["accessToken"])') || fail "login"
auth="Authorization: Bearer $token"

echo "uploading a photo"
python3 - "$work/photo.jpg" <<'EOF'
import base64, sys
data = base64.b64decode(
    '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD3+iiigD//2Q=='
)
open(sys.argv[1], 'wb').write(data)
EOF
asset=$(api -f -X POST http://localhost/api/assets \
  -H "$auth" \
  -F "assetData=@$work/photo.jpg;type=image/jpeg" \
  -F 'deviceAssetId=acde-smoke-1' -F 'deviceId=acde-smoke' \
  -F 'fileCreatedAt=2026-12-08T10:00:00.000Z' -F 'fileModifiedAt=2026-12-08T10:00:00.000Z') || fail "upload"
asset_id=$(echo "$asset" | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')

echo "checking the timeline"
api -f -H "$auth" http://localhost/api/timeline/buckets | grep -q timeBucket || fail "timeline buckets"

echo "waiting for the metadata/thumbnail jobs (EXIF pipeline)"
exif_seen=
thumb_seen=
for _ in $(seq 1 120); do
  info=$(api -H "$auth" "http://localhost/api/assets/$asset_id" || true)
  case $info in *'"exifInfo"'*) exif_seen=1 ;; esac
  case $info in *'"thumbhash":"'*) thumb_seen=1 ;; esac
  [ -n "$exif_seen" ] && [ -n "$thumb_seen" ] && break
  sleep 2
done
[ -n "$exif_seen" ] || fail "asset has no exif info"
[ -n "$thumb_seen" ] || fail "thumbnail job did not run"

echo "creating an album with the photo"
album=$(api -f -X POST http://localhost/api/albums -H "$auth" -H 'content-type: application/json' \
  -d '{"albumName":"Smoke album"}') || fail "album"
album_id=$(echo "$album" | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')
api -f -X PUT "http://localhost/api/albums/$album_id/assets" -H "$auth" -H 'content-type: application/json' \
  -d "{\"ids\":[\"$asset_id\"]}" >/dev/null || fail "album assets"
api -f -H "$auth" "http://localhost/api/albums/$album_id" | grep -q "$asset_id" || fail "album contents"

echo "creating a shared link"
api -f -X POST http://localhost/api/shared-links -H "$auth" -H 'content-type: application/json' \
  -d "{\"type\":\"ALBUM\",\"albumId\":\"$album_id\"}" | grep -q '"key"' || fail "shared link"

echo "creating another user"
api -f -X POST http://localhost/api/admin/users -H "$auth" -H 'content-type: application/json' \
  -d '{"email":"user@acde.local","password":"acde-smoke-pass","name":"User"}' | grep -q '"email"' || fail "admin users"

echo "all smoke checks passed"
