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

## Screenshots

All features verified end-to-end on Dopame OS:

| Timeline | Photo viewer with EXIF |
| --- | --- |
| ![Timeline](./docs/screenshots/timeline.png) | ![EXIF viewer](./docs/screenshots/viewer-exif.png) |

| Albums | Anonymous sharing |
| --- | --- |
| ![Album](./docs/screenshots/album.png) | ![Share](./docs/screenshots/share.png) |

| Admin: user management |
| --- |
| ![Admin users](./docs/screenshots/admin-users.png) |

## What was changed, and why

The upstream deployment is a docker-compose stack with four containers
(postgres, redis, server, machine-learning) plus a separately served web
client. Dopame apps are a single package with one backend entry, so the
following was done:

1. **Supervisor backend (`server.ts`).** One Bun process listens on the
   Dopame socket, unpacks the bundled runtime on first launch, initialises
   PostgreSQL, starts every service, proxies HTTP and WebSocket traffic to
   Immich and exposes `/_dopame/ready` while the workspace is still booting.
   Exactly one service set runs per profile (guarded by a lock file in the
   shared storage mount), while each desktop window keeps its own thin proxy
   process. Nothing is written outside `ACDE_APP_DATA`; all sockets live in
   `ACDE_APP_SOCKETS` or the profile's private run directory.
2. **Upstream process split.** Immich runs as two processes the way upstream
   splits its containers: the `api` process serves HTTP
   (`IMMICH_WORKERS_INCLUDE=api`), the second process runs the job queues and
   all CPU-heavy work — thumbnails, transcoding, metadata
   (`IMMICH_WORKERS_EXCLUDE=api`). This keeps uploads responsive and, more
   importantly, keeps Immich's maintenance-mode worker out of the boot path:
   that worker reads the database schema immediately and would crash while
   the initial migration is still running.
3. **Three small upstream patches (`patches/immich-dopame.patch`):**
   - `server/src/utils/media.ts` — map the requested video codecs to the
     encoder names used by the stock FFmpeg that ships with the runtime
     (`libx264`, `libx265`, `libvpx-vp9`).
   - `server/src/services/metadata.service.ts` — a missing reverse-geocoding
     data set no longer aborts the microservices bootstrap or leaves the
     metadata queue paused; geodata is bundled, but the server must survive a
     damaged copy. The queue is always resumed in a `finally` block.
   - `server/src/repositories/config.repository.ts` — the new-version check
     points at a loopback discard port: the desktop app is offline-first and
     must not reach the public version endpoint.
4. **Portable runtime.** The bundled programs carry their own glibc loader
   and shared libraries. On first launch the supervisor rewrites their ELF
   interpreter with `patchelf`, so the same package runs on regular glibc
   distributions and on NixOS-based desktops.
5. **Agent actions (`actions.js`).** The supervisor injects
   `/__dopame/actions.js` into every HTML page it proxies. Inside Dopame that
   module registers the declared actions (below) with `acde:actions`, so the
   system agent can read statistics, search and upload photos, create albums
   and navigate the app in the user's own session; in a plain browser the
   module import fails and the script is a silent no-op. The upstream web
   client is not modified.

## Bundled services and how they communicate

Everything runs on the device. There are **no separately installed services**
and no network dependencies.

| Service | Version | Ships in the package |
| --- | --- | --- |
| PostgreSQL + pgvector | 16 | yes |
| Valkey | Ubuntu 24.04 build | yes |
| Immich server (`api` + `microservices`) | 3.4.2 | yes |
| Immich web client (SvelteKit) | 3.4.2 | yes, served by the Immich server |
| FFmpeg / FFprobe | Ubuntu 24.04 build | yes |
| Perl (metadata sidecars) | Ubuntu 24.04 build | yes |
| Node.js (runs the Immich server) | 24.22.1 | yes |
| patchelf (first-boot loader rewrite) | 0.18.0 static | yes |

Communication paths:

- The only external entry point is the AF_UNIX socket the Dopame platform
  injects for the app (`$ACDE_APP_SOCKETS/3000.sock`); the Bun backend
  forwards HTTP and WebSocket requests to Immich's own socket.
- The Immich processes reach PostgreSQL and Valkey through private AF_UNIX
  sockets inside the app's data directory.
- All state (database files, uploaded originals, thumbnails, generated
  secrets) lives under `ACDE_APP_DATA` and survives application restarts and
  machine reboots.

## Installing on Dopame OS

1. Download the CI artifact of the latest `check` workflow
   (`package-<commit>.zip`, contains the ready-to-install `.acde/`), or build
   it yourself with `acdev build` (see below) — the output is `.acde/`.
2. Install the `.acde/` package with the Dopame application installer.
3. Launch Immich. The first launch unpacks the bundled runtime (a few hundred
   megabytes) and initialises the library database; wait until the app window
   reaches the sign-in screen (the backend reports readiness on
   `/_dopame/ready`).
4. The first user to sign up becomes the administrator.

No database, cache or system package has to be installed, and no network
access is required at any point.

## Verifying the core functionality

Automated counterpart: `scripts/test-package.sh` boots the packaged backend
exactly like the desktop does (`bun --preload .acde/backend/acde-listen.js
.acde/backend/server.js`, first boot with database initialisation) and checks
every feature below through the HTTP API. CI runs it on every push.

Manual steps (admin user, fresh library):

1. **Timeline** — sign in; the timeline page groups photos by date. A fresh
   library shows the empty state. *Expected: page renders without errors.*
2. **Upload** — click *Upload* (cloud icon), select one or more photos.
   *Expected: no error toast; the photos appear in the timeline as
   thumbnails.*
3. **EXIF metadata** — click a photo to open the viewer, then the details
   panel. *Expected: file name, capture date and camera information are
   shown.* (After upload the metadata and thumbnail jobs run automatically;
   results appear within seconds.)
4. **Albums** — open *Albums*, create an album, add the uploaded photo.
   *Expected: the album lists exactly the added assets.*
5. **Sharing** — open the album, *Share* → create a public link, open the
   link in a new private window. *Expected: the album is browsable without
   signing in.*
6. **User management** — *Administration* → *Users* → create a user.
   *Expected: the new user appears in the list and can sign in.*

## Agent actions (总管调用)

The package declares seven actions in `acde.config.jsonc`; `actions.js` (injected
into every HTML page by the supervisor) registers their handlers with
`acde:actions` inside the Immich page. They therefore run in the user's own
session: sign in to Immich once in the app window, then call them with
`acdev action immich <name> '<json args>'`. Read-only actions are annotated
`readOnly: true`. Errors are returned as `{ error: { code, message } }`; without
a signed-in session the mutating and statistics actions answer
`not_authenticated`.

| Action | Core task it drives | Test data | Expected result |
| --- | --- | --- | --- |
| `get_status` (read-only) | Service availability | none | `{ok:true, output:{ready:true, status:"Running", signedIn:true}}` |
| `library_stats` (read-only) | Library overview | none | Photo/video counts and storage bytes; with an admin session also album and user counts |
| `list_albums` (read-only) | Albums | none | Array of `{id, name, assetCount, hasSharedLink}` for the albums the user can see |
| `search_assets` (read-only) | Search | `{"query":"photo1"}` | Matches with `fileName` containing `photo1` (id, type, capture date) |
| `create_album` | Albums | `{"name":"总管相册"}` | New album id; `list_albums` lists it afterwards |
| `add_photo` | Upload | `{"fileName":"agent-photo.jpg","dataBase64":"<base64 JPEG>"}` | Asset id with `status:"created"` (or `"duplicate"` when the same bytes already exist — Immich de-duplicates by checksum); the photo appears in the timeline |
| `open_route` | UI navigation | `{"route":"/albums"}` | The app window navigates to the albums page |

## Known limitations

- Reverse geocoding uses the geodata snapshot bundled at build time
  (`geodata/geodata-date.txt` records its date); it is never refreshed
  because the device is offline.
- The version/update check is intentionally disabled (the endpoint points at
  `127.0.0.1:9`); the administration page will not advertise new versions.
- FUTO Backups (restic) is not bundled. The server logs one warning about the
  missing `restic` binary; backup/restore through FUTO is unavailable. All
  other functionality is unaffected.
- The mobile apps are out of scope; this package is the web application.
- Multiple desktop windows share one service set; each window is a thin
  proxy. Closing the last window does not lose data — everything is persisted
  in `ACDE_APP_DATA`.
- Video transcoding uses the CPU encoders of the bundled FFmpeg
  (`libx264`/`libx265`/`libvpx-vp9`); there is no hardware acceleration. The
  upstream machine-learning container (smart search) is not included; regular
  search works.

## Building (developers)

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

`scripts/package-runtime.sh` downloads Immich from GitHub (pinned by commit),
applies `patches/immich-dopame.patch`, builds the SDKs and web client, deploys
the production server, stages PostgreSQL/Valkey/FFmpeg/Perl/Node from the
host, collects their shared libraries and packs a reproducible
`runtime.tar.gz` with a SHA-256 manifest. The CI artifact contains the
result; the runtime itself is not committed to the repository.

## Continuous integration

`.github/workflows/check.yml` builds the runtime from source on ubuntu-24.04,
runs `acdev check --platform linux` and `acdev build`, smoke-tests the
packaged backend (`scripts/test-package.sh`) and uploads the resulting
`.acde/` as the `package-<commit>` artifact.

## AI tools used

This migration was implemented with **Qoder**, an AI coding agent, which was
used for: analysing upstream Immich and the Dopame/acdev platform, writing
the supervisor backend and packaging scripts, generating and debugging the
upstream patch and the CI workflow, and iterating on the smoke tests. Every
change was verified by running the packaged backend locally and in CI.

## Bundled third-party components

The runtime packages the following programs next to the Immich server. Their
license texts are collected under `runtime/licenses/` in the build output.

- PostgreSQL 16 (PostgreSQL License) with pgvector (PostgreSQL License)
- Valkey (BSD-3-Clause)
- FFmpeg (LGPL/GPL, Ubuntu build)
- Perl (Artistic License / GPL)
- Node.js (MIT)
- patchelf (GPL-3.0)

## License

AGPL-3.0 — see [LICENSE](./LICENSE). This project is an unofficial migration
package; upstream Immich remains copyright its authors.
