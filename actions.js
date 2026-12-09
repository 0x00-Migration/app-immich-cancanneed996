// Dopame agent actions for the Immich web app.
//
// The platform module "acde:actions" only resolves inside the Dopame runtime;
// in a plain browser the import fails and this script is a no-op. server.ts
// serves this file at /__dopame/actions.js and injects it into every HTML
// page, so the handlers live in the same origin (and session) as the app.
const boot = async () => {
  let platform = globalThis.__acdeActionsStub;
  if (!platform) {
    try {
      const mod = await import("acde:actions");
      platform = mod.default || mod;
    } catch {
      return;
    }
  }
  if (!platform || typeof platform.handle !== "function") {
    return;
  }

  const signedIn = () =>
    document.cookie.split("; ").some((cookie) => cookie.split("=", 1)[0] === "immich_is_authenticated");

  const notAuthenticated = () => ({
    error: { code: "not_authenticated", message: "Immich 尚未登录：请先在应用窗口中登录，然后重试。" },
  });

  const call = async (path, init) => {
    const response = await fetch(path, { credentials: "same-origin", ...init });
    if (!response.ok) {
      let message = `${response.status} ${response.statusText}`;
      try {
        const body = await response.json();
        if (body && body.message) {
          message = Array.isArray(body.message) ? body.message.join("; ") : String(body.message);
        }
      } catch {}
      const code = response.status === 401 || response.status === 403 ? "not_authenticated" : "upstream_error";
      throw Object.assign(new Error(message), { code });
    }
    if ((response.headers.get("content-type") || "").includes("json")) {
      return response.json();
    }
    return response.text();
  };

  const fail = (error) => ({ error: { code: error.code || "failed", message: String(error.message || error) } });

  platform.handle("get_status", async () => {
    try {
      const state = await (await fetch("/_dopame/ready", { cache: "no-store" })).json();
      return { ok: true, output: { ...state, signedIn: signedIn() } };
    } catch (error) {
      return fail(error);
    }
  });

  platform.handle("library_stats", async () => {
    if (!signedIn()) return notAuthenticated();
    try {
      const statistics = await call("/api/server/statistics");
      let albums = null;
      let users = null;
      try {
        albums = (await call("/api/albums")).length;
      } catch {}
      try {
        users = (await call("/api/admin/users")).length;
      } catch {}
      return {
        ok: true,
        output: { photos: statistics.photos, videos: statistics.videos, usageBytes: statistics.usage, albums, users },
      };
    } catch (error) {
      return fail(error);
    }
  });

  platform.handle("list_albums", async () => {
    if (!signedIn()) return notAuthenticated();
    try {
      const albums = await call("/api/albums");
      return {
        ok: true,
        output: albums.map((album) => ({
          id: album.id,
          name: album.albumName,
          assetCount: album.assetCount,
          hasSharedLink: !!album.hasSharedLink,
        })),
      };
    } catch (error) {
      return fail(error);
    }
  });

  platform.handle("search_assets", async (args) => {
    if (!signedIn()) return notAuthenticated();
    const query = String(args?.query ?? "").trim();
    if (!query) return { error: { code: "invalid_input", message: "query 不能为空" } };
    try {
      const result = await call("/api/search/metadata", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ originalFileName: query, size: 20 }),
      });
      const items = result?.assets?.items ?? [];
      return {
        ok: true,
        output: items.map((asset) => ({
          id: asset.id,
          fileName: asset.originalFileName,
          type: asset.type,
          fileCreatedAt: asset.fileCreatedAt,
        })),
      };
    } catch (error) {
      return fail(error);
    }
  });

  platform.handle("create_album", async (args) => {
    if (!signedIn()) return notAuthenticated();
    const name = String(args?.name ?? "").trim();
    if (!name) return { error: { code: "invalid_input", message: "name 不能为空" } };
    try {
      const album = await call("/api/albums", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ albumName: name }),
      });
      return { ok: true, output: { id: album.id, name: album.albumName, assetCount: album.assetCount } };
    } catch (error) {
      return fail(error);
    }
  });

  platform.handle("add_photo", async (args) => {
    if (!signedIn()) return notAuthenticated();
    const fileName = String(args?.fileName ?? "").trim();
    const dataBase64 = String(args?.dataBase64 ?? "");
    if (!fileName || !dataBase64) {
      return { error: { code: "invalid_input", message: "fileName 与 dataBase64 不能为空" } };
    }
    try {
      const binary = atob(dataBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const created = args?.fileCreatedAt ? new Date(args.fileCreatedAt) : new Date();
      const iso = Number.isNaN(created.getTime()) ? new Date().toISOString() : created.toISOString();
      const form = new FormData();
      form.append("fileCreatedAt", iso);
      form.append("fileModifiedAt", iso);
      form.append("isFavorite", "false");
      const type = fileName.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg";
      form.append("assetData", new File([bytes], fileName, { type }));
      const asset = await call("/api/assets", { method: "POST", body: form });
      return { ok: true, output: { id: asset.id, status: asset.status } };
    } catch (error) {
      return fail(error);
    }
  });

  platform.handle("open_route", async (args) => {
    const route = String(args?.route ?? "/");
    if (!route.startsWith("/") || route.startsWith("//")) {
      return { error: { code: "invalid_input", message: "route 必须是应用内路径，例如 /photos" } };
    }
    setTimeout(() => {
      location.href = route;
    }, 100);
    return { ok: true, output: { opened: route } };
  });
};

boot();
