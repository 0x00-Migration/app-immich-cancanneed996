"use strict";
// The packaged Immich runs as an unmodified copy of upstream v3.4.2 on the
// bundled Node runtime. Dopame only provides a private AF_UNIX socket per
// window, so the HTTP listener is redirected from the requested port to the
// socket given by the supervisor.
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");

const port = Number(process.env.ACDE_UPSTREAM_PORT || 2283);
const socketPath = process.env.ACDE_UPSTREAM_SOCKET;

if (socketPath) {
  const listen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (...args) {
    let requested = null;
    if (typeof args[0] === "number") requested = args[0];
    else if (args[0] && typeof args[0] === "object" && args[0].port !== undefined) requested = Number(args[0].port);
    if (requested !== port) return listen.apply(this, args);
    const callback = args.find((arg) => typeof arg === "function");
    try {
      fs.mkdirSync(path.dirname(socketPath), { recursive: true });
    } catch {}
    try {
      fs.unlinkSync(socketPath);
    } catch {}
    return listen.call(this, { path: socketPath, backlog: 511 }, callback);
  };
}
