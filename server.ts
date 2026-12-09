import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, openSync, readFileSync, readdirSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const configuredData = process.env.ACDE_APP_DATA;
const configuredSockets = process.env.ACDE_APP_SOCKETS;
if (!configuredData || !configuredSockets) {
  throw Error("Immich requires Dopame application data and private sockets");
}

// On the Nix-based desktop every window gets a private home. Only the
// profile storage mount is shared between windows and survives closing the
// app, so the database and the servers live there.
const standardLoader = "/lib64/ld-linux-x86-64.so.2";
const nixLoader = existsSync(standardLoader)
  ? undefined
  : readFileSync("/proc/self/maps", "utf8").match(/(\/nix\/store\/[^\s]+\/lib\/ld-linux-x86-64\.so\.2)(?:\s|$)/m)?.[1];
const profile = nixLoader && join(dirname(dirname(configuredData)), "storage", "app-immich");
if (profile && !existsSync(profile)) {
  try {
    mkdirSync(profile, { recursive: true, mode: 0o700 });
  } catch {}
}
let data = configuredData;
let sockets = configuredSockets;
if (profile && existsSync(profile)) {
  data = join(profile, "backend");
  sockets = join(data, "run");
}
// AF_UNIX paths are limited to 108 bytes; the profile path can be longer.
if (sockets.length > 80) {
  sockets = "/tmp/immich-" + createHash("sha256").update(sockets).digest("hex").slice(0, 12);
}

process.umask(0o077);
const upstreamSocket = join(sockets, "immich.sock");
let proxySocket = upstreamSocket;
const children = new Set<any>();
let stopping = false;
let status = "Preparing Immich";
let ready = false;
let failure = false;

function stop(code: number) {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    try {
      child.kill("SIGTERM");
    } catch {}
  }
  setTimeout(() => {
    for (const child of children) {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
    process.exit(code);
  }, 5000).unref();
}
process.on("SIGTERM", () => stop(0));
process.on("SIGINT", () => stop(0));

function run(command: string, args: string[], options: any = {}, service = false): Promise<void> {
  const child = spawn(command, args, { stdio: "inherit", ...options });
  children.add(child);
  const done = new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.once("close", (code: number | null, signal: string | null) => {
      children.delete(child);
      if (!stopping && (code !== 0 || service)) reject(Error(command + " exited: " + (signal || code)));
      else resolve();
    });
  });
  if (service) {
    done.catch((error) => {
      console.error(error);
      stop(1);
    });
  }
  return done;
}

function socketAvailable(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(path);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

async function waitForSocket(path: string) {
  for (let i = 0; i < 240 && !stopping; i++) {
    if (await socketAvailable(path)) return;
    await delay(500);
  }
  throw Error("Service did not start: " + path);
}

const entryDir = (() => {
  const arg = process.argv[1];
  if (arg) {
    const path = isAbsolute(arg) ? arg : resolve(process.cwd(), arg);
    if (existsSync(path)) return dirname(path);
  }
  return dirname(fileURLToPath(import.meta.url));
})();
const assets = join(entryDir, "runtime");
// The agent actions are registered from inside the Immich page, so they run
// in the app's own origin and session. The platform module acde:actions is
// absent in a plain browser, which makes actions.js a silent no-op there.
const actionsScript = join(entryDir, "actions.js");
const actionsTag = '<script type="module" src="/__dopame/actions.js"></script>';

async function listRuntimeParts(): Promise<string[]> {
  const digest = (await readFile(join(assets, "runtime.sha256"), "utf8")).trim();
  if (!/^[0-9a-f]{64}$/.test(digest)) throw Error("Invalid runtime checksum");
  const parts = readdirSync(assets)
    .filter((name) => /^runtime\.part-\d+$/.test(name))
    .sort()
    .map((name) => join(assets, name));
  if (parts.length) return parts;
  return [join(assets, "runtime.tar.gz")];
}

async function unpack(): Promise<string> {
  const digest = (await readFile(join(assets, "runtime.sha256"), "utf8")).trim();
  const root = join(data, "runtime-" + digest.slice(0, 24));
  if (existsSync(join(root, ".ready"))) return root;
  const parts = await listRuntimeParts();
  status = "Checking the Immich runtime";
  const hash = createHash("sha256");
  for (const part of parts) {
    for await (const chunk of createReadStream(part)) hash.update(chunk as Buffer);
  }
  if (hash.digest("hex") !== digest) throw Error("Damaged runtime package");
  status = "Installing the Immich runtime (first launch only)";
  const temp = await mkdtemp(join(data, ".install-"));
  try {
    const tar = spawn("tar", ["-xz", "-C", temp], { stdio: ["pipe", "inherit", "inherit"] });
    const done = new Promise<void>((resolve, reject) => {
      tar.on("error", reject);
      tar.once("close", (code) => (code === 0 ? resolve() : reject(Error("tar exited: " + code))));
    });
    for (const part of parts) {
      for await (const chunk of createReadStream(part)) {
        if (!tar.stdin!.write(chunk)) await new Promise((resolve) => tar.stdin!.once("drain", resolve));
      }
    }
    tar.stdin!.end();
    await done;
    await rm(root, { recursive: true, force: true });
    await rename(temp, root);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }

  // Point every bundled program at the bundled glibc loader. Library lookup
  // goes through LD_LIBRARY_PATH: patchelf rewriting the rpath corrupts large
  // PIE binaries such as node.
  status = "Preparing the Immich runtime";
  const patcher = join(assets, "patchelf");
  if (!existsSync(patcher)) throw Error("Missing patchelf");
  const interpreter =
    existsSync(join(root, "glibc/ld-linux-x86-64.so.2")) && (await patchelfWorks(patcher))
      ? join(root, "glibc/ld-linux-x86-64.so.2")
      : standardLoader !== undefined && existsSync(standardLoader)
        ? standardLoader
        : nixLoader;
  if (!interpreter) throw Error("No usable glibc loader found");
  const targets: string[] = [];
  const add = (path: string) => existsSync(path) && targets.push(path);
  add(join(root, "node/bin/node"));
  add(join(root, "valkey/bin/valkey-server"));
  add(join(root, "ffmpeg/bin/ffmpeg"));
  add(join(root, "ffmpeg/bin/ffprobe"));
  add(join(root, "perl/bin/perl"));
  const pgBin = join(root, "postgres/usr/lib/postgresql/16/bin");
  if (existsSync(pgBin)) for (const name of readdirSync(pgBin)) add(join(pgBin, name));
  for (const target of targets) {
    await run(patcher, ["--set-interpreter", interpreter, target]).catch(() => {});
  }
  await writeFile(join(root, ".ready"), interpreter + "\n");
  for (const name of readdirSync(data)) {
    if (name.startsWith("runtime-") && join(data, name) !== root) {
      await rm(join(data, name), { recursive: true, force: true }).catch(() => {});
    }
  }
  return root;
}

async function patchelfWorks(patcher: string): Promise<boolean> {
  try {
    await run(patcher, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function httpPing(): Promise<boolean> {
  return new Promise((resolve) => {
    const req = request(
      { socketPath: upstreamSocket, path: "/api/server/ping", method: "GET", headers: { host: "acde.local" } },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.on("error", () => resolve(false));
    req.end();
  });
}

async function boot() {
  await mkdir(data, { recursive: true, mode: 0o700 });
  await mkdir(sockets, { recursive: true, mode: 0o700 });
  if (!(await socketAvailable(upstreamSocket))) await rm(upstreamSocket, { force: true });
  const root = await unpack();
  const env = { ...process.env, HOME: data, LC_ALL: "C", TZ: "UTC", NODE_OPTIONS: "", LD_LIBRARY_PATH: join(root, "lib") };

  const pg = join(root, "postgres");
  const pgBin = join(pg, "usr/lib/postgresql/16/bin");
  const pgShare = join(pg, "usr/share/postgresql/16");
  const pgData = join(data, "postgres");
  status = "Starting the local database";
  if (!existsSync(join(pgData, "PG_VERSION"))) {
    const temp = await mkdtemp(join(data, ".initdb-"));
    try {
      await run(
        join(pgBin, "initdb"),
        [
          "-D",
          temp,
          "-L",
          pgShare,
          "--username=immich",
          "--encoding=UTF8",
          "--locale=C.UTF-8",
          "--auth-local=trust",
          "--auth-host=reject",
        ],
        { env },
      );
      await rename(temp, pgData);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
  run(
    join(pgBin, "postgres"),
    [
      "-D",
      pgData,
      "-k",
      sockets,
      "-c",
      "listen_addresses=",
      "-c",
      "jit=off",
      "-c",
      "unix_socket_permissions=0700",
      "-c",
      "shared_buffers=256MB",
      "-c",
      "max_connections=64",
    ],
    { env },
    true,
  );
  await waitForSocket(join(sockets, ".s.PGSQL.5432"));
  for (let i = 0; i < 100; i++) {
    try {
      await run(join(pgBin, "pg_isready"), ["-q", "-h", sockets, "-U", "immich", "-d", "postgres"], { env });
      break;
    } catch (error) {
      if (i === 99) throw error;
      await delay(300);
    }
  }
  status = "Preparing the Immich database";
  let hasDatabase = false;
  for (let i = 0; i < 50; i++) {
    try {
      const out = spawnSync(
        join(pgBin, "psql"),
        ["-h", sockets, "-U", "immich", "-d", "postgres", "-tAc", "SELECT 1 FROM pg_database WHERE datname = 'immich'"],
        { env, encoding: "utf8" },
      );
      if (out.status === 0) {
        hasDatabase = out.stdout.trim() === "1";
        break;
      }
    } catch {}
    await delay(300);
  }
  if (!hasDatabase) {
    await run(join(pgBin, "createdb"), ["-h", sockets, "-U", "immich", "immich"], { env });
  }

  const redisData = join(data, "redis");
  await mkdir(redisData, { recursive: true });
  const redisSocket = join(sockets, "redis.sock");
  status = "Starting the local job queue";
  run(
    join(root, "valkey/bin/valkey-server"),
    [
      "--port",
      "0",
      "--unixsocket",
      redisSocket,
      "--unixsocketperm",
      "700",
      "--dir",
      redisData,
      "--appendonly",
      "yes",
      "--appendfsync",
      "everysec",
      "--save",
      "",
      "--maxmemory",
      "256mb",
      "--maxmemory-policy",
      "noeviction",
      "--loglevel",
      "warning",
    ],
    { env },
    true,
  );
  await waitForSocket(redisSocket);

  const appDir = join(root, "immich-app");
  const media = join(data, "media");
  await mkdir(media, { recursive: true });
  const appEnv = {
    ...env,
    NODE_ENV: "production",
    IMMICH_BUILD_DATA: join(root, "immich-build"),
    IMMICH_MEDIA_LOCATION: media,
    IMMICH_MACHINE_LEARNING_ENABLED: "false",
    IMMICH_PORT: "2283",
    ACDE_UPSTREAM_PORT: "2283",
    ACDE_UPSTREAM_SOCKET: upstreamSocket,
    DB_HOSTNAME: sockets,
    DB_PORT: "5432",
    DB_USERNAME: "immich",
    DB_PASSWORD: "immich",
    DB_DATABASE_NAME: "immich",
    DB_VECTOR_EXTENSION: "pgvector",
    REDIS_SOCKET: redisSocket,
    FFMPEG_PATH: join(root, "ffmpeg/bin/ffmpeg"),
    FFPROBE_PATH: join(root, "ffmpeg/bin/ffprobe"),
    PERL5LIB: [
      join(root, "perl/lib/x86_64-linux-gnu/perl-base"),
      join(root, "perl/lib/x86_64-linux-gnu/perl/5.38"),
      join(root, "perl/share/perl/5.38"),
    ].join(":"),
    PATH: join(root, "node/bin") + ":" + join(root, "ffmpeg/bin") + ":" + join(root, "perl/bin") + ":" + (env.PATH || ""),
  };
  const node = join(root, "node/bin/node");
  const listenShim = join(entryDir, "upstream-listen.cjs");
  const main = join(appDir, "dist/main.js");
  status = "Starting Immich and migrating the library database";
  // Upstream's container split: one worker serves the API, the other runs the
  // job queues and all CPU heavy work (thumbnails, transcoding, metadata).
  run(node, ["--require", listenShim, main], { env: { ...appEnv, IMMICH_WORKERS_INCLUDE: "api" }, cwd: appDir }, true);
  run(node, ["--require", listenShim, main], { env: { ...appEnv, IMMICH_WORKERS_EXCLUDE: "api" }, cwd: appDir }, true);
  for (let i = 0; i < 600 && !stopping; i++) {
    if (await httpPing()) return;
    await delay(500);
  }
  if (!stopping) throw Error("Immich did not become ready");
}

// Dopame starts one Bun backend per desktop window. Keep a single database
// and server set for the profile, with a private HTTP proxy in each window.
async function joinServices() {
  await mkdir(data, { recursive: true, mode: 0o700 });
  const owner = join(data, ".service-socket");
  const lock = openSync(join(data, ".services.lock"), "a", 0o600);
  while (!stopping) {
    const claim = spawnSync("flock", ["-n", "3"], { stdio: ["ignore", "ignore", "inherit", lock] });
    if (claim.error) throw claim.error;
    if (claim.status === 0) {
      ready = false;
      await rm(owner, { force: true });
      await boot();
      proxySocket = upstreamSocket;
      await writeFile(owner + ".tmp", upstreamSocket);
      await rename(owner + ".tmp", owner);
      ready = true;
      status = "Running";
      return;
    }
    if (claim.status !== 1) throw Error("Could not lock Immich services");
    let peer: string | undefined;
    try {
      peer = await readFile(owner, "utf8");
    } catch (error: any) {
      if (error.code !== "ENOENT") throw error;
    }
    if (peer) {
      proxySocket = peer;
      while (!stopping && (await socketAvailable(peer))) {
        ready = true;
        await delay(1500);
      }
    }
    ready = false;
    status = "Connecting to the local Immich server";
    await delay(350);
  }
}

function loadingPage(): string {
  return (
    '<!doctype html><meta charset="utf-8"><title>Immich</title>' +
    '<style>html,body{height:100%;margin:0}body{display:grid;place-items:center;background:#151515;color:#e8e8e8;font:14px system-ui,sans-serif}p{padding:0 24px;text-align:center}</style>' +
    '<p role="status">' +
    status +
    "</p>" +
    "<script>(function poll(){fetch('/_dopame/ready',{cache:'no-store'}).then(function(r){return r.json()}).then(function(s){" +
    "if(s.ready){location.reload();return}" +
    "if(s.status){document.querySelector('[role=status]').textContent=s.status}" +
    "setTimeout(poll,700)}).catch(function(){setTimeout(poll,1200)})})()</script>"
  );
}

const server = createServer((req, res) => {
  if (req.url === "/_dopame/ready") {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ ready, failure, status }));
    return;
  }
  if (req.url === "/__dopame/actions.js") {
    readFile(actionsScript).then(
      (body) => {
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
        res.end(body);
      },
      () => {
        res.writeHead(404);
        res.end();
      },
    );
    return;
  }
  const path = (req.url || "/").split("?")[0];
  if (!ready && req.method === "GET" && (path === "/" || (req.headers.accept || "").includes("text/html"))) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(loadingPage());
    return;
  }
  if (!ready) {
    res.writeHead(503, { "retry-after": "1" });
    res.end();
    return;
  }
  // Uncompressed HTML lets the proxy add the actions script tag; everything
  // else is streamed through untouched.
  const headers = { ...req.headers, host: "acde.local" };
  delete headers["accept-encoding"];
  const proxy = request(
    {
      socketPath: proxySocket,
      method: req.method,
      path: req.url,
      headers,
    },
    (reply) => {
      const contentType = String(reply.headers["content-type"] || "");
      if (req.method === "GET" && contentType.includes("text/html") && !reply.headers["content-encoding"]) {
        const chunks: Buffer[] = [];
        reply.on("data", (chunk: Buffer) => chunks.push(chunk));
        reply.on("end", () => {
          let body = Buffer.concat(chunks).toString("utf8");
          if (body.includes("</head>")) {
            body = body.replace("</head>", actionsTag + "</head>");
          } else {
            body = actionsTag + body;
          }
          const outHeaders: Record<string, any> = { ...reply.headers };
          delete outHeaders["content-length"];
          delete outHeaders["transfer-encoding"];
          outHeaders["content-length"] = Buffer.byteLength(body);
          outHeaders["cache-control"] = "no-store";
          res.writeHead(reply.statusCode ?? 502, outHeaders);
          res.end(body);
        });
        reply.on("error", () => {
          if (!res.headersSent) res.writeHead(502);
          res.end();
        });
        return;
      }
      res.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(res);
    },
  );
  proxy.on("error", () => {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  });
  res.on("close", () => proxy.destroy());
  req.pipe(proxy);
});
server.requestTimeout = 0;
server.timeout = 0;
server.on("upgrade", (req, client: any, head: Buffer) => {
  if (!ready) {
    client.destroy();
    return;
  }
  const peer = createConnection(proxySocket, () => {
    const headers: string[] = [];
    for (let i = 0; i < req.rawHeaders.length; i += 2) headers.push(req.rawHeaders[i] + ": " + req.rawHeaders[i + 1]);
    peer.write(req.method + " " + req.url + " HTTP/" + req.httpVersion + "\r\n" + headers.join("\r\n") + "\r\n\r\n");
    if (head.length) peer.write(head);
    peer.pipe(client);
    client.pipe(peer);
  });
  client.on("error", () => peer.destroy());
  peer.on("error", () => client.destroy());
  client.on("close", () => peer.destroy());
  peer.on("close", () => client.destroy());
});
server.listen(3000);
joinServices().catch((error) => {
  failure = true;
  status = "Immich could not start. See the application log for details.";
  console.error(error);
  for (const child of children) {
    try {
      child.kill("SIGTERM");
    } catch {}
  }
});
