# Immich for Dopame OS

Self-hosted photo and video management, packaged for [Dopame OS](https://0x00.community).

This repository is a migration of [immich-app/immich](https://github.com/immich-app/immich)
(release `v3.4.2`, commit `b6b4b80df113656bfa4872cab31c7319e89438a9`) to the
Dopame application model: a web app served at `http://acde.local` plus an
optional Bun backend. All of Immich's original functionality — timeline,
upload, EXIF metadata, albums, sharing, user management and administration —
runs locally on the device without network access.

Immich is licensed under AGPL-3.0. See [LICENSE](./LICENSE). Upstream credit:
[Immich](https://immich.app) by FUTO / Alex Tran and the Immich contributors.

## How the migration works

The complete Immich stack ships inside the application package and boots on
first launch:

- **PostgreSQL 16 + pgvector** — library database, listening only on a private
  AF_UNIX socket inside the app's own data directory.
- **Valkey** — job queue for metadata extraction, thumbnails and transcoding,
  again on a private socket.
- **Immich server v3.4.2** — unmodified upstream build (plus three small
  patches, see below), running as two processes the way upstream splits its
  containers: `api` and `microservices` (the CPU-heavy workers, isolated so
  uploads stay responsive).
- **SvelteKit web client** — upstream `web/build` output, served by the Immich
  server itself.

`server.ts` is the Dopame supervisor. It unpacks the runtime on first launch,
initialises the database, starts every service, proxies HTTP and WebSocket
traffic to Immich and exposes `/_dopame/ready` while the workspace is still
migrating. Exactly one service set runs per profile (guarded by a lock file in
the shared storage mount), while each desktop window keeps its own thin proxy
process. Nothing is written outside `ACDE_APP_DATA`; all sockets live in
`ACDE_APP_SOCKETS` or the profile's private run directory.

The bundled programs carry their own glibc loader and shared libraries. On
first launch the supervisor rewrites their ELF interpreter with `patchelf`, so
the same package runs on regular glibc distributions and on NixOS-based
desktops.

### Upstream patches (`patches/immich-dopame.patch`)

1. `server/src/utils/media.ts` — map the requested video codecs to the encoder
   names used by the stock FFmpeg that ships with the runtime
   (`libx264`, `libx265`, `libvpx-vp9`).
2. `server/src/services/metadata.service.ts` — a missing reverse-geocoding
   data set no longer aborts the microservices bootstrap or leaves the
   metadata queue paused; geodata is bundled, but the server must survive a
   damaged copy.
3. `server/src/repositories/config.repository.ts` — the new-version check
   points at a loopback discard port: the desktop app is offline-first and
   must not reach the public version endpoint.

## Verified functionality

The CI pipeline (`.github/workflows/check.yml`) builds the runtime from
source, then `scripts/test-package.sh` boots the packaged backend exactly like
the desktop does (`bun --preload .acde/backend/acde-listen.js`, first boot with
database initialisation and migrations) and verifies:

- web client served at `/` and `GET /api/server/ping`
- admin sign-up through `/api/auth/admin-sign-up` and login through
  `/api/auth/login`
- photo upload (`POST /api/assets`) and the timeline (`/api/timeline/buckets`)
- EXIF and thumbnail pipeline (metadata jobs mark the asset processed)
- album creation and adding assets (`/api/albums`)
- album sharing (`POST /api/shared-links`)
- user management (`POST /api/admin/users`)

Everything above can also be checked manually in the running app: sign in,
upload a photo, open it to see EXIF details, group photos into an album, share
the album with a public link, and manage users from Administration.

## Building

Requirements on the build host: Ubuntu 24.04, Node 24, `postgresql-16`,
`postgresql-16-pgvector`, `valkey`, `unzip` (FFmpeg, Perl and build tools come
with the runner image).

```sh
bash scripts/package-runtime.sh   # fetches immich v3.4.2, builds, stages runtime/
bun install --frozen-lockfile
acdev check --platform linux
acdev build
bash scripts/test-package.sh      # end-to-end smoke test of .acde/
```

`scripts/package-runtime.sh` downloads Immich from GitHub, applies
`patches/immich-dopame.patch`, builds the SDKs and web client, deploys the
production server, stages PostgreSQL/Valkey/FFmpeg/Perl/Node from the host,
collects their shared libraries and packs a reproducible `runtime.tar.gz`
with a SHA-256 manifest. The CI artifact contains the result; the runtime
itself is not committed to the repository.

## Bundled third-party components

The runtime packages the following programs next to the Immich server. Their
license texts are collected under `runtime/licenses/` in the build output.

- PostgreSQL 16 (PostgreSQL License) with pgvector (PostgreSQL License)
- Valkey (BSD-3-Clause)
- FFmpeg (LGPL/GPL, Ubuntu build)
- Perl (Artistic License / GPL)
- Node.js (MIT)

## License

AGPL-3.0 — see [LICENSE](./LICENSE). This project is an unofficial migration
package; upstream Immich remains copyright its authors.
