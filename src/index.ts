interface Env {
  FILES: R2Bucket;
  UPLOAD_TOKEN?: string;
  MAX_UPLOAD_BYTES?: string;
  PUBLIC_DOWNLOAD_BASE_URL?: string;
}

type FileRecord = {
  key: string;
  name: string;
  size: number;
  uploaded: string;
  downloadUrl: string;
  hidden: boolean;
};

const MAX_KEY_LENGTH = 512;
const LIST_LIMIT = 1000;
const DEFAULT_MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const url = new URL(request.url);

      if (request.method === "OPTIONS") {
        return new Response(null, { headers: corsHeaders() });
      }

      if (url.pathname === "/" && request.method === "GET") {
        return htmlResponse(PUBLIC_INDEX_HTML);
      }

      if (url.pathname === "/admin" && request.method === "GET") {
        return htmlResponse(ADMIN_HTML);
      }

      if (url.pathname === "/api/public/files" && request.method === "GET") {
        return listFiles(request, env, true);
      }

      if (url.pathname === "/api/files" && request.method === "GET") {
        const auth = requireUploadToken(request, env);
        if (auth) return auth;
        return listFiles(request, env, false);
      }

      if (url.pathname === "/api/upload" && request.method === "PUT") {
        const auth = requireUploadToken(request, env);
        if (auth) return auth;
        return uploadFile(request, env);
      }

      if (url.pathname.startsWith("/api/files/") && request.method === "DELETE") {
        const auth = requireUploadToken(request, env);
        if (auth) return auth;
        return deleteFile(request, env);
      }

      if (url.pathname.startsWith("/api/files/") && request.method === "PATCH") {
        const auth = requireUploadToken(request, env);
        if (auth) return auth;
        return setFileVisibility(request, env);
      }

      if (url.pathname.startsWith("/files/") && (request.method === "GET" || request.method === "HEAD")) {
        return downloadFile(request, env);
      }

      return json({ error: "Not found" }, 404);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error";
      return json({ error: message }, 500);
    }
  }
} satisfies ExportedHandler<Env>;

async function listFiles(request: Request, env: Env, isPublic: boolean): Promise<Response> {
  const url = new URL(request.url);
  const cursor = url.searchParams.get("cursor") || undefined;
  const listed = await env.FILES.list({ cursor, limit: LIST_LIMIT });
  const files: FileRecord[] = listed.objects
    .sort((left, right) => right.uploaded.getTime() - left.uploaded.getTime())
    .filter((object) => !isPublic || object.customMetadata?.hidden !== "1")
    .map((object) => ({
      key: object.key,
      name: displayFileName(object.key),
      size: object.size,
      uploaded: object.uploaded.toISOString(),
      downloadUrl: publicDownloadUrl(request, env, object.key),
      hidden: object.customMetadata?.hidden === "1"
    }));

  return json({
    files,
    cursor: listed.truncated ? listed.cursor : null
  });
}

async function uploadFile(request: Request, env: Env): Promise<Response> {
  if (!request.body) {
    return json({ error: "Missing request body" }, 400);
  }

  const contentLength = Number(request.headers.get("content-length") || "0");
  const maxUploadBytes = readMaxUploadBytes(env);
  if (contentLength > maxUploadBytes) {
    return json({ error: "File is larger than MAX_UPLOAD_BYTES" }, 413);
  }

  const url = new URL(request.url);
  const originalName = url.searchParams.get("name") || "upload.bin";
  const safeName = sanitizeFileName(originalName);
  const key = buildObjectKey(safeName);
  const contentType = request.headers.get("content-type") || "application/octet-stream";
  const hiddenFlag = url.searchParams.get("hidden") === "1" ? "1" : "0";

  const object = await env.FILES.put(key, request.body, {
    httpMetadata: {
      contentType
    },
    customMetadata: {
      originalName,
      uploadedAt: new Date().toISOString(),
      hidden: hiddenFlag
    }
  });

  if (!object) {
    return json({ error: "Upload failed" }, 500);
  }

  return json({
    file: {
      key: object.key,
      name: displayFileName(object.key),
      size: object.size,
      uploaded: object.uploaded.toISOString(),
      downloadUrl: publicDownloadUrl(request, env, object.key),
      hidden: hiddenFlag === "1"
    }
  }, 201);
}

async function deleteFile(request: Request, env: Env): Promise<Response> {
  const key = decodeObjectKey(new URL(request.url).pathname.slice("/api/files/".length));
  const validation = validateObjectKey(key);
  if (validation) return json({ error: validation }, 400);

  await env.FILES.delete(key);
  return json({ ok: true });
}

async function setFileVisibility(request: Request, env: Env): Promise<Response> {
  const key = decodeObjectKey(new URL(request.url).pathname.slice("/api/files/".length));
  const validation = validateObjectKey(key);
  if (validation) return json({ error: validation }, 400);

  let hidden = false;
  try {
    const body = await request.json() as { hidden?: unknown };
    hidden = body?.hidden === true;
  } catch {
    return json({ error: "Invalid request body" }, 400);
  }

  const existing = await env.FILES.get(key);
  if (!existing) return json({ error: "File not found" }, 404);
  if (!existing.body) return json({ error: "File not found" }, 404);

  const customMetadata: Record<string, string> = {};
  for (const [name, value] of Object.entries(existing.customMetadata || {})) {
    customMetadata[name] = value;
  }
  customMetadata.hidden = hidden ? "1" : "0";

  await env.FILES.put(key, existing.body, {
    httpMetadata: existing.httpMetadata,
    customMetadata
  });

  return json({ ok: true, hidden });
}

async function downloadFile(request: Request, env: Env): Promise<Response> {
  const key = decodeObjectKey(new URL(request.url).pathname.slice("/files/".length));
  const validation = validateObjectKey(key);
  if (validation) return new Response(validation, { status: 400 });

  if (request.method === "HEAD") {
    const object = await env.FILES.head(key);
    if (!object) return new Response(null, { status: 404 });

    const headers = fileHeaders(object, key);
    return new Response(null, { headers });
  }

  const rangeHeader = request.headers.get("range");
  if (rangeHeader) {
    const metadata = await env.FILES.head(key);
    if (!metadata) return new Response("Object not found", { status: 404 });

    const range = parseRangeHeader(rangeHeader, metadata.size);
    if (!range) {
      return new Response("Range Not Satisfiable", {
        status: 416,
        headers: {
          "content-range": `bytes */${metadata.size}`
        }
      });
    }

    const rangedObject = await env.FILES.get(key, {
      range: {
        offset: range.start,
        length: range.length
      }
    });
    if (!rangedObject) return new Response("Object not found", { status: 404 });

    const headers = fileHeaders(rangedObject, key);
    headers.set("content-range", `bytes ${range.start}-${range.end}/${metadata.size}`);
    headers.set("content-length", String(range.length));
    return new Response(rangedObject.body, { status: 206, headers });
  }

  const object = await env.FILES.get(key);
  if (!object) return new Response("Object not found", { status: 404 });

  const headers = fileHeaders(object, key);
  return new Response(object.body, { status: 200, headers });
}

function requireUploadToken(request: Request, env: Env): Response | null {
  const expectedToken = env.UPLOAD_TOKEN?.trim();
  if (!expectedToken) {
    return json({ error: "UPLOAD_TOKEN is not configured" }, 503);
  }

  const authorization = request.headers.get("authorization") || "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice("Bearer ".length).trim() : "";
  if (token !== expectedToken) {
    return json({ error: "Unauthorized" }, 401);
  }

  return null;
}

function fileHeaders(object: R2Object, key: string): Headers {
  const headers = new Headers();
  const fileName = object.customMetadata?.originalName || key.split("/").pop() || "download";
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("accept-ranges", "bytes");
  headers.set("content-length", String(object.size));
  headers.set("cache-control", "public, max-age=3600, s-maxage=2592000");
  headers.set("content-disposition", contentDisposition(fileName));
  return headers;
}

function parseRangeHeader(rangeHeader: string, objectSize: number): { start: number; end: number; length: number } | null {
  if (objectSize <= 0 || !rangeHeader.startsWith("bytes=")) {
    return null;
  }

  const rangeSpec = rangeHeader.slice("bytes=".length).split(",")[0]?.trim();
  const separatorIndex = rangeSpec?.indexOf("-") ?? -1;
  if (!rangeSpec || separatorIndex === -1) {
    return null;
  }

  const startText = rangeSpec.slice(0, separatorIndex).trim();
  const endText = rangeSpec.slice(separatorIndex + 1).trim();
  let start: number;
  let end: number;

  if (!startText) {
    const suffixLength = Number(endText);
    if (!Number.isInteger(suffixLength) || suffixLength <= 0) {
      return null;
    }
    start = Math.max(objectSize - suffixLength, 0);
    end = objectSize - 1;
  } else {
    start = Number(startText);
    end = endText ? Number(endText) : objectSize - 1;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || start >= objectSize) {
      return null;
    }
    end = Math.min(end, objectSize - 1);
  }

  return { start, end, length: end - start + 1 };
}

function readMaxUploadBytes(env: Env): number {
  const parsed = Number(env.MAX_UPLOAD_BYTES);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_UPLOAD_BYTES;
}

function buildObjectKey(fileName: string): string {
  const now = new Date();
  const yyyy = String(now.getUTCFullYear());
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(now.getUTCDate()).padStart(2, "0");
  return `${yyyy}/${mm}/${dd}/${crypto.randomUUID()}-${fileName}`;
}

function sanitizeFileName(fileName: string): string {
  const cleaned = fileName
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);

  return cleaned || "upload.bin";
}

function displayFileName(key: string): string {
  const fileName = key.split("/").pop() || key;
  return fileName.replace(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i, "");
}

function validateObjectKey(key: string): string | null {
  if (!key) return "Missing file key";
  if (key.length > MAX_KEY_LENGTH) return "File key is too long";
  if (key.startsWith("/") || key.includes("\\") || key.includes("\u0000")) return "Invalid file key";
  if (key.split("/").some((part) => part === "..")) return "Invalid file key";
  return null;
}

function decodeObjectKey(pathPart: string): string {
  try {
    return decodeURIComponent(pathPart);
  } catch {
    return "";
  }
}

function publicDownloadUrl(request: Request, env: Env, key: string): string {
  const downloadBaseUrl = env.PUBLIC_DOWNLOAD_BASE_URL?.trim();
  if (downloadBaseUrl) {
    const url = new URL(downloadBaseUrl);
    url.pathname = `/files/${encodeObjectKey(key)}`;
    url.search = "";
    return url.toString();
  }

  const url = new URL(request.url);
  url.pathname = `/files/${encodeObjectKey(key)}`;
  url.search = "";
  return url.toString();
}

function encodeObjectKey(key: string): string {
  return key.split("/").map(encodeURIComponent).join("/");
}

function contentDisposition(fileName: string): string {
  const asciiName = fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...corsHeaders()
    }
  });
}

function corsHeaders(): Record<string, string> {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, HEAD, PUT, PATCH, DELETE, OPTIONS",
    "access-control-allow-headers": "authorization, content-type",
    "access-control-max-age": "86400"
  };
}

function htmlResponse(content: string): Response {
  return new Response(content, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store"
    }
  });
}

const THEME_BOOT = `<script>
  (function () {
    var mode = localStorage.getItem("cloudflareDlTheme") || "system";
    document.documentElement.dataset.theme = mode;
  })();
</script>`;

const THEME_RUNTIME = `<script>
  function initThemeControls() {
    var buttons = Array.from(document.querySelectorAll("[data-theme-choice]"));
    var storedMode = localStorage.getItem("cloudflareDlTheme") || "system";
    applyThemeMode(storedMode);

    buttons.forEach(function (button) {
      button.addEventListener("click", function () {
        applyThemeMode(button.dataset.themeChoice || "system");
      });
    });

    var mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    if (mediaQuery.addEventListener) {
      mediaQuery.addEventListener("change", function () {
        if ((localStorage.getItem("cloudflareDlTheme") || "system") === "system") {
          applyThemeMode("system", false);
        }
      });
    }
  }

  function applyThemeMode(mode, persist) {
    var selectedMode = mode === "light" || mode === "dark" ? mode : "system";
    document.documentElement.dataset.theme = selectedMode;
    if (persist !== false) {
      localStorage.setItem("cloudflareDlTheme", selectedMode);
    }

    document.querySelectorAll("[data-theme-choice]").forEach(function (button) {
      var active = button.dataset.themeChoice === selectedMode;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    });
  }
</script>`;

const PAGE_STYLES = `<style>
  :root,
  :root[data-theme="light"] {
    color-scheme: light;
    --bg: #f7f7f5;
    --grid: rgba(15, 23, 42, 0.055);
    --ink: #08090a;
    --ink-soft: #6d6f73;
    --muted: #85878b;
    --panel: rgba(255, 255, 255, 0.78);
    --panel-strong: rgba(255, 255, 255, 0.94);
    --panel-soft: rgba(250, 250, 249, 0.7);
    --line: rgba(12, 14, 17, 0.12);
    --line-strong: rgba(12, 14, 17, 0.2);
    --chip: rgba(12, 14, 17, 0.06);
    --chip-active: #111315;
    --chip-active-text: #ffffff;
    --accent: #f5a400;
    --accent-soft: rgba(245, 164, 0, 0.18);
    --green: #18c66a;
    --red: #ef4444;
    --button: #08090a;
    --button-text: #ffffff;
    --button-secondary: #ffffff;
    --button-secondary-text: #08090a;
    --shadow: 0 24px 80px rgba(15, 23, 42, 0.08);
  }

  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      color-scheme: dark;
      --bg: #050606;
      --grid: rgba(255, 255, 255, 0.075);
      --ink: #f6f7f8;
      --ink-soft: #a9abb0;
      --muted: #7d8087;
      --panel: rgba(8, 9, 10, 0.72);
      --panel-strong: rgba(7, 8, 9, 0.92);
      --panel-soft: rgba(255, 255, 255, 0.055);
      --line: rgba(255, 255, 255, 0.12);
      --line-strong: rgba(255, 255, 255, 0.2);
      --chip: rgba(255, 255, 255, 0.08);
      --chip-active: #f8fafc;
      --chip-active-text: #050606;
      --accent: #f5a400;
      --accent-soft: rgba(245, 164, 0, 0.2);
      --green: #20df75;
      --red: #fb4d55;
      --button: #ffffff;
      --button-text: #050606;
      --button-secondary: rgba(255, 255, 255, 0.08);
      --button-secondary-text: #f6f7f8;
      --shadow: 0 28px 90px rgba(0, 0, 0, 0.32);
    }
  }

  :root[data-theme="dark"] {
    color-scheme: dark;
    --bg: #050606;
    --grid: rgba(255, 255, 255, 0.075);
    --ink: #f6f7f8;
    --ink-soft: #a9abb0;
    --muted: #7d8087;
    --panel: rgba(8, 9, 10, 0.72);
    --panel-strong: rgba(7, 8, 9, 0.92);
    --panel-soft: rgba(255, 255, 255, 0.055);
    --line: rgba(255, 255, 255, 0.12);
    --line-strong: rgba(255, 255, 255, 0.2);
    --chip: rgba(255, 255, 255, 0.08);
    --chip-active: #f8fafc;
    --chip-active-text: #050606;
    --accent: #f5a400;
    --accent-soft: rgba(245, 164, 0, 0.2);
    --green: #20df75;
    --red: #fb4d55;
    --button: #ffffff;
    --button-text: #050606;
    --button-secondary: rgba(255, 255, 255, 0.08);
    --button-secondary-text: #f6f7f8;
    --shadow: 0 28px 90px rgba(0, 0, 0, 0.32);
  }

  * {
    box-sizing: border-box;
  }

  html {
    min-width: 320px;
    background: var(--bg);
  }

  body {
    margin: 0;
    min-height: 100vh;
    color: var(--ink);
    font-family: "Trebuchet MS", "Aptos", "Segoe UI", sans-serif;
    background:
      linear-gradient(var(--grid) 1px, transparent 1px),
      linear-gradient(90deg, var(--grid) 1px, transparent 1px),
      radial-gradient(circle at 50% 8%, rgba(245, 164, 0, 0.12), transparent 30rem),
      var(--bg);
    background-size: 28px 28px, 28px 28px, auto, auto;
    overflow-x: hidden;
  }

  button,
  input {
    font: inherit;
  }

  button,
  .button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
    min-height: 38px;
    border: 1px solid transparent;
    border-radius: 999px;
    padding: 0 16px;
    color: var(--button-text);
    background: var(--button);
    cursor: pointer;
    text-decoration: none;
    white-space: nowrap;
    transition: border-color 180ms ease, background 180ms ease, color 180ms ease, opacity 180ms ease;
  }

  button:hover,
  .button:hover {
    border-color: var(--line-strong);
  }

  button:focus-visible,
  .button:focus-visible,
  input:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 3px;
  }

  button:disabled {
    cursor: not-allowed;
    opacity: 0.55;
  }

  input[type="password"],
  input[type="search"] {
    width: 100%;
    min-height: 44px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: var(--panel-strong);
    color: var(--ink);
    padding: 0 16px;
    box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.02);
  }

  input::placeholder {
    color: var(--muted);
  }

  .app {
    width: min(1280px, calc(100vw - 48px));
    margin: 0 auto;
    padding: 46px 0 64px;
  }

  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 18px;
  }

  .brandline {
    display: flex;
    align-items: center;
    min-width: 0;
    gap: 12px;
    color: var(--ink-soft);
    font-size: 13px;
    font-weight: 800;
    letter-spacing: 0.12em;
    text-transform: uppercase;
  }

  .brand-mark {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 30px;
    height: 30px;
    border-radius: 9px;
    color: var(--button-text);
    background: var(--button);
    flex: 0 0 auto;
  }

  .brand-mark svg,
  .icon svg {
    display: block;
  }

  .top-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 10px;
    flex-wrap: wrap;
  }

  .theme-toggle {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    min-height: 38px;
    border: 1px solid var(--line);
    border-radius: 999px;
    padding: 3px;
    background: var(--panel);
  }

  .theme-toggle button {
    min-height: 30px;
    min-width: 38px;
    padding: 0 10px;
    border: 0;
    color: var(--ink-soft);
    background: transparent;
    font-size: 12px;
  }

  .theme-toggle button.is-active {
    color: var(--chip-active-text);
    background: var(--chip-active);
  }

  .hero-grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(320px, 390px);
    gap: 40px;
    align-items: end;
    margin-top: 34px;
  }

  .headline {
    margin: 0;
    color: var(--ink);
    font-size: clamp(48px, 7vw, 86px);
    line-height: 0.96;
    letter-spacing: 0;
    text-transform: uppercase;
  }

  .headline .muted-line {
    display: block;
    color: var(--ink-soft);
  }

  .control-stack {
    display: grid;
    justify-items: end;
    gap: 13px;
  }

  .search-wrap {
    position: relative;
    width: min(100%, 310px);
  }

  .search-wrap svg {
    position: absolute;
    left: 15px;
    top: 50%;
    transform: translateY(-50%);
    color: var(--muted);
    pointer-events: none;
  }

  .search-wrap input {
    padding-left: 42px;
  }

  .segmented,
  .meta-row {
    display: flex;
    justify-content: flex-end;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .chip {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-height: 28px;
    border: 1px solid transparent;
    border-radius: 999px;
    padding: 0 12px;
    color: var(--ink-soft);
    background: var(--chip);
    font-size: 12px;
    font-weight: 700;
    white-space: nowrap;
  }

  .chip.active {
    color: var(--chip-active-text);
    background: var(--chip-active);
  }

  .chip.accent {
    color: #8a5700;
    background: var(--accent-soft);
  }

  :root[data-theme="dark"] .chip.accent {
    color: #ffc857;
  }

  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) .chip.accent {
      color: #ffc857;
    }
  }

  .dot {
    width: 8px;
    height: 8px;
    border-radius: 999px;
    background: var(--green);
    box-shadow: 0 0 0 4px rgba(32, 223, 117, 0.12);
  }

  .list {
    display: grid;
    gap: 14px;
    margin-top: 44px;
  }

  .file-row,
  .panel {
    border: 1px solid var(--line);
    border-radius: 22px;
    background: linear-gradient(90deg, var(--panel-strong), var(--panel));
    box-shadow: var(--shadow);
    backdrop-filter: blur(16px);
  }

  .file-row {
    display: grid;
    grid-template-columns: 28px 42px minmax(0, 1fr) auto;
    gap: 14px;
    align-items: center;
    min-height: 92px;
    padding: 18px 22px;
  }

  .grip {
    display: grid;
    grid-template-columns: repeat(2, 3px);
    gap: 4px;
    justify-content: center;
    opacity: 0.55;
  }

  .grip span {
    width: 3px;
    height: 3px;
    border-radius: 999px;
    background: var(--ink-soft);
  }

  .chevron {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 42px;
    height: 42px;
    border: 1px solid var(--line);
    border-radius: 999px;
    color: var(--ink);
    background: var(--panel-soft);
  }

  .file-main {
    min-width: 0;
  }

  .file-title-line {
    display: flex;
    align-items: center;
    gap: 9px;
    min-width: 0;
    flex-wrap: wrap;
  }

  .file-name {
    display: block;
    min-width: 0;
    max-width: 100%;
    overflow-wrap: anywhere;
    color: var(--ink);
    font-size: clamp(18px, 2.1vw, 25px);
    font-weight: 900;
    line-height: 1.1;
  }

  .file-key {
    display: block;
    margin-top: 8px;
    overflow-wrap: anywhere;
    color: var(--muted);
    font-family: "Cascadia Mono", "SFMono-Regular", Consolas, monospace;
    font-size: 12px;
    line-height: 1.45;
  }

  .file-stats {
    display: flex;
    align-items: center;
    gap: 12px;
    margin-top: 8px;
    color: var(--ink-soft);
    font-size: 12px;
    flex-wrap: wrap;
  }

  .stat {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    white-space: nowrap;
  }

  .stat-dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    background: var(--green);
  }

  .stat-dot.warn {
    background: var(--accent);
  }

  .actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 9px;
    flex-wrap: wrap;
  }

  .button.secondary,
  button.secondary {
    color: var(--button-secondary-text);
    background: var(--button-secondary);
    border-color: var(--line);
  }

  .button.danger,
  button.danger {
    color: #ffffff;
    background: var(--red);
  }

  .file-row.is-hidden {
    opacity: 0.7;
    border-style: dashed;
  }

  .file-row.is-hidden .file-name {
    color: var(--ink-soft);
  }

  .empty {
    display: none;
    margin-top: 36px;
    border: 1px solid var(--line);
    border-radius: 22px;
    padding: 42px 24px;
    color: var(--ink-soft);
    background: var(--panel);
    text-align: center;
  }

  .admin-grid {
    display: grid;
    grid-template-columns: minmax(300px, 380px) minmax(0, 1fr);
    gap: 18px;
    align-items: start;
    margin-top: 44px;
  }

  .panel {
    overflow: hidden;
  }

  .panel-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 18px 20px;
    border-bottom: 1px solid var(--line);
  }

  .panel-title {
    margin: 0;
    font-size: 15px;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }

  .panel-body {
    padding: 20px;
  }

  .login-card {
    width: min(520px, 100%);
    margin: 54px auto 0;
  }

  .field {
    display: grid;
    gap: 8px;
    margin-bottom: 16px;
  }

  label {
    color: var(--ink-soft);
    font-size: 12px;
    font-weight: 800;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }

  .dropzone {
    display: grid;
    place-items: center;
    min-height: 210px;
    border: 1px dashed var(--line-strong);
    border-radius: 20px;
    background:
      radial-gradient(circle at 50% 0%, rgba(245, 164, 0, 0.13), transparent 16rem),
      var(--panel-soft);
    text-align: center;
    padding: 24px;
    transition: border-color 180ms ease, background 180ms ease;
  }

  .dropzone.dragging {
    border-color: var(--accent);
    background: var(--accent-soft);
  }

  .drop-title {
    margin: 0 0 12px;
    color: var(--ink);
    font-size: 24px;
    font-weight: 900;
  }

  .dropzone input {
    width: 100%;
    max-width: 290px;
    color: var(--ink-soft);
  }

  .progress {
    display: none;
    overflow: hidden;
    height: 10px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: var(--panel-soft);
  }

  .progress.is-visible {
    display: block;
  }

  .progress-row {
    display: none;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 10px;
    align-items: center;
    margin-top: 16px;
  }

  .progress-row.is-visible {
    display: grid;
  }

  .progress-row .progress {
    display: block;
  }

  .progress-label {
    color: var(--ink-soft);
    font-family: "Cascadia Mono", "SFMono-Regular", Consolas, monospace;
    font-size: 12px;
    min-width: 42px;
    text-align: right;
  }

  .progress-label.is-complete {
    color: var(--green);
  }

  .progress span {
    display: block;
    width: 0;
    height: 100%;
    background: var(--green);
    transition: width 180ms ease;
  }

  .hidden {
    display: none !important;
  }

  .toast {
    position: fixed;
    right: 20px;
    bottom: 20px;
    z-index: 20;
    max-width: min(420px, calc(100vw - 40px));
    border: 1px solid var(--line);
    border-radius: 16px;
    color: var(--ink);
    background: var(--panel-strong);
    box-shadow: var(--shadow);
    padding: 13px 15px;
    opacity: 0;
    transform: translateY(14px);
    pointer-events: none;
    transition: opacity 180ms ease, transform 180ms ease;
  }

  .toast.show {
    opacity: 1;
    transform: translateY(0);
  }

  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }

  @media (max-width: 1040px) {
    .app {
      width: min(100% - 32px, 860px);
    }

    .hero-grid,
    .admin-grid {
      grid-template-columns: 1fr;
    }

    .control-stack {
      justify-items: start;
    }

    .search-wrap {
      width: min(100%, 460px);
    }

    .segmented,
    .meta-row {
      justify-content: flex-start;
    }
  }

  @media (max-width: 720px) {
    .app {
      width: min(100% - 22px, 560px);
      padding: 24px 0 42px;
    }

    .topbar {
      align-items: flex-start;
      flex-direction: column;
    }

    .top-actions {
      justify-content: flex-start;
    }

    .headline {
      font-size: clamp(42px, 15vw, 62px);
    }

    .file-row {
      grid-template-columns: 34px minmax(0, 1fr);
      gap: 12px;
      padding: 18px;
    }

    .grip {
      display: none;
    }

    .chevron {
      width: 34px;
      height: 34px;
    }

    .actions {
      grid-column: 1 / -1;
      justify-content: flex-start;
      padding-left: 46px;
    }

    .button,
    button {
      min-height: 36px;
      padding: 0 13px;
    }
  }

  @media (max-width: 430px) {
    .brandline {
      font-size: 11px;
      letter-spacing: 0.08em;
    }

    .theme-toggle {
      width: 100%;
      justify-content: space-between;
    }

    .theme-toggle button {
      flex: 1;
      min-width: 0;
    }

    .actions {
      padding-left: 0;
    }

    .actions .button,
    .actions button {
      flex: 1 1 120px;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    *,
    *::before,
    *::after {
      scroll-behavior: auto !important;
      transition: none !important;
    }
  }
</style>`;

const LANDING_STYLES = `<style>
  .landing-app {
    width: min(1180px, calc(100vw - 40px));
    padding-top: 24px;
  }

  .landing-app .topbar {
    position: sticky;
    top: 12px;
    z-index: 10;
    border: 1px solid var(--line);
    border-radius: 8px;
    background: var(--panel-strong);
    box-shadow: 0 16px 44px rgba(15, 23, 42, 0.08);
    padding: 10px;
    backdrop-filter: blur(18px);
  }

  .landing-app .brandline {
    color: var(--ink);
    letter-spacing: 0;
    text-transform: none;
  }

  .landing-app .brand-mark,
  .landing-icon,
  .feature-icon {
    border-radius: 8px;
  }

  .landing-app .button,
  .landing-app button {
    min-height: 40px;
    border-radius: 8px;
    font-weight: 750;
  }

  .landing-app .button.secondary,
  .landing-app button.secondary {
    border-color: var(--line);
    color: var(--ink);
    background: var(--panel-strong);
  }

  .landing-app .button.sponsor {
    color: #2a1600;
    background: #f97316;
  }

  .landing-app .button.is-disabled {
    cursor: not-allowed;
    opacity: 0.56;
  }

  .landing-app .chip {
    border-radius: 7px;
  }

  .landing-hero {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(330px, 430px);
    gap: 36px;
    align-items: center;
    min-height: auto;
    padding: 54px 0 34px;
  }

  .landing-kicker,
  .section-kicker {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    margin-bottom: 18px;
  }

  .landing-kicker .chip,
  .section-kicker .chip {
    min-height: 30px;
    border: 1px solid var(--line);
    background: var(--panel-strong);
  }

  .landing-kicker .chip.active,
  .section-kicker .chip.active {
    color: var(--chip-active-text);
    background: var(--chip-active);
  }

  .landing-title {
    max-width: 820px;
    margin: 0;
    color: var(--ink);
    font-size: clamp(42px, 7vw, 78px);
    line-height: 0.98;
    letter-spacing: 0;
  }

  .landing-title span {
    display: block;
    color: var(--ink-soft);
  }

  .landing-copy {
    max-width: 680px;
    margin: 22px 0 0;
    color: var(--ink-soft);
    font-size: clamp(16px, 2vw, 19px);
    line-height: 1.72;
  }

  .landing-cta-row,
  .release-actions,
  .vault-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
  }

  .landing-cta-row {
    margin-top: 28px;
  }

  .landing-meta-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 10px;
    margin-top: 30px;
    max-width: 720px;
  }

  .landing-stat,
  .release-card,
  .feature-card,
  .faq-item,
  .mock-panel,
  .vault-row {
    border: 1px solid var(--line);
    border-radius: 8px;
    background: var(--panel-strong);
    box-shadow: 0 18px 55px rgba(15, 23, 42, 0.06);
  }

  .landing-stat {
    padding: 14px;
  }

  .landing-stat strong,
  .release-title,
  .feature-card h3 {
    display: block;
    color: var(--ink);
  }

  .landing-stat span {
    display: block;
    margin-top: 5px;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.45;
  }

  .mock-panel {
    padding: 18px;
  }

  .mock-panel-head,
  .mock-row,
  .release-head,
  .vault-row {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .mock-panel-head {
    justify-content: space-between;
    padding-bottom: 14px;
    border-bottom: 1px solid var(--line);
  }

  .mock-title {
    margin: 0;
    font-size: 15px;
  }

  .mock-grid {
    display: grid;
    gap: 10px;
    margin-top: 14px;
  }

  .mock-row {
    justify-content: space-between;
    border: 1px solid var(--line);
    border-radius: 8px;
    padding: 12px;
    background: var(--panel-soft);
  }

  .mock-row b {
    color: var(--ink);
    font-size: 13px;
  }

  .mock-row span {
    color: var(--muted);
    font-size: 12px;
  }

  .mock-switch {
    width: 38px;
    height: 22px;
    border-radius: 999px;
    padding: 3px;
    background: var(--chip-active);
  }

  .mock-switch::after {
    display: block;
    width: 16px;
    height: 16px;
    border-radius: 999px;
    background: var(--chip-active-text);
    content: "";
    transform: translateX(16px);
  }

  .mock-terminal {
    margin-top: 14px;
    border: 1px solid var(--line);
    border-radius: 8px;
    background: #08090a;
    color: #e7f7ee;
    padding: 14px;
    font: 12px/1.7 Consolas, "Cascadia Mono", monospace;
  }

  .landing-section {
    padding: 38px 0;
  }

  .section-title {
    max-width: 760px;
    margin: 0;
    color: var(--ink);
    font-size: clamp(28px, 4vw, 44px);
    line-height: 1.08;
    letter-spacing: 0;
  }

  .section-copy {
    max-width: 760px;
    margin: 14px 0 0;
    color: var(--ink-soft);
    line-height: 1.68;
  }

  .release-grid,
  .feature-grid,
  .faq-grid {
    display: grid;
    gap: 14px;
    margin-top: 22px;
  }

  .release-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .feature-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }

  .faq-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .release-card,
  .feature-card {
    padding: 18px;
  }

  .release-head {
    justify-content: space-between;
  }

  .landing-icon,
  .feature-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 42px;
    height: 42px;
    color: var(--ink);
    background: var(--chip);
    flex: 0 0 auto;
  }

  .release-title {
    margin: 0;
    font-size: 20px;
  }

  .release-copy,
  .feature-card p,
  .faq-item p,
  .vault-key {
    color: var(--ink-soft);
    line-height: 1.58;
  }

  .release-copy {
    min-height: 52px;
    margin: 14px 0;
  }

  .release-file {
    display: grid;
    gap: 6px;
    min-height: 70px;
    border: 1px dashed var(--line-strong);
    border-radius: 8px;
    padding: 12px;
    background: var(--panel-soft);
  }

  .release-file strong,
  .vault-name {
    color: var(--ink);
    word-break: break-word;
  }

  .release-file span,
  .vault-key,
  .vault-meta {
    font-size: 12px;
  }

  .release-actions {
    margin-top: 14px;
  }

  .feature-card h3 {
    margin: 14px 0 8px;
    font-size: 17px;
  }

  .feature-card p {
    margin: 0;
  }

  .vault-toolbar {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 12px;
    align-items: center;
    margin-top: 20px;
  }

  .vault-toolbar .search-wrap {
    width: 100%;
    max-width: none;
  }

  .vault-list {
    display: grid;
    gap: 10px;
    margin-top: 14px;
  }

  .vault-row {
    justify-content: space-between;
    padding: 14px;
  }

  .vault-main {
    display: grid;
    gap: 5px;
    min-width: 0;
  }

  .vault-name {
    font-weight: 750;
  }

  .vault-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 8px;
    color: var(--muted);
  }

  .faq-item {
    padding: 0;
    overflow: hidden;
  }

  .faq-item summary {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    cursor: pointer;
    padding: 16px 18px;
    color: var(--ink);
    font-weight: 750;
  }

  .faq-item summary::-webkit-details-marker {
    display: none;
  }

  .faq-item summary::after {
    color: var(--muted);
    content: "+";
  }

  .faq-item[open] summary::after {
    content: "-";
  }

  .faq-item p {
    margin: 0;
    border-top: 1px solid var(--line);
    padding: 0 18px 16px;
  }

  .landing-footer {
    display: flex;
    justify-content: space-between;
    gap: 14px;
    flex-wrap: wrap;
    border-top: 1px solid var(--line);
    margin-top: 34px;
    padding-top: 22px;
    color: var(--muted);
    font-size: 13px;
  }

  @media (max-width: 980px) {
    .landing-hero,
    .release-grid,
    .feature-grid,
    .faq-grid {
      grid-template-columns: 1fr;
    }

    .landing-hero {
      min-height: auto;
      padding-top: 42px;
    }

    .feature-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }

  @media (max-width: 720px) {
    .landing-app {
      width: min(100% - 22px, 560px);
      padding-top: 12px;
    }

    .landing-app .topbar {
      position: static;
    }

    .landing-title {
      font-size: clamp(38px, 14vw, 56px);
    }

    .landing-meta-grid,
    .feature-grid,
    .vault-toolbar {
      grid-template-columns: 1fr;
    }

    .landing-cta-row .button,
    .release-actions .button,
    .release-actions button,
    .vault-actions .button,
    .vault-actions button,
    .top-actions .button {
      flex: 1 1 160px;
    }

    .vault-row {
      align-items: stretch;
      flex-direction: column;
    }
  }
</style>`;

const ICONS = {
  pulse: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4 13h3.2l2.1-6 4 12 2.5-6H20" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  search: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m21 21-4.3-4.3m1.3-5.2a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0Z" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`,
  refresh: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M20 6v5h-5M4 18v-5h5M6.1 9A7 7 0 0 1 18 6.2L20 11M4 13l2 4.8A7 7 0 0 0 17.9 15" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  copy: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M8 8h11v11H8z" stroke="currentColor" stroke-width="2"/><path d="M5 16H4V4h12v1" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`,
  download: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3v12m0 0 4-4m-4 4-4-4M5 21h14" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  upload: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 21V9m0 0 4 4m-4-4-4 4M5 3h14" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  delete: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4 7h16M10 11v6m4-6v6M6 7l1 14h10l1-14M9 7V4h6v3" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  chevron: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m8 10 4 4 4-4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  external: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M14 5h5v5M19 5l-9 9M11 5H6v13h13v-5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  calendar: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M8 2v4m8-4v4M4 10h16M6 5h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`,
  layers: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m12 3 9 5-9 5-9-5 9-5Zm-7 9 7 4 7-4M5 16l7 4 7-4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  map: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m9 18-6 3V6l6-3 6 3 6-3v15l-6 3-6-3Zm0 0V3m6 18V6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  shield: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  settings: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z" stroke="currentColor" stroke-width="2"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.88-.34 1.7 1.7 0 0 0-1.03 1.56V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 8.97 19.35a1.7 1.7 0 0 0-1.88.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.56-1.03H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.65 8.94a1.7 1.7 0 0 0-.34-1.88l-.06-.06A2 2 0 1 1 7.08 4.17l.06.06a1.7 1.7 0 0 0 1.88.34H9A1.7 1.7 0 0 0 10 3V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1.03 1.56 1.7 1.7 0 0 0 1.88-.34l.06-.06A2 2 0 1 1 19.8 7.08l-.06.06a1.7 1.7 0 0 0-.34 1.88V9c.2.6.77 1 1.4 1H21a2 2 0 1 1 0 4h-.09A1.7 1.7 0 0 0 19.4 15Z" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`,
  terminal: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m4 17 6-6-6-6M12 19h8" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  eye: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><circle cx="12" cy="12" r="3" stroke="currentColor" stroke-width="2"/></svg>`,
  eyeOff: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 3l18 18M10.6 10.6a3 3 0 0 0 4.2 4.2M9.4 5.1A10 10 0 0 1 12 5c6.5 0 10 7 10 7a18 18 0 0 1-2.7 3.6M6.1 6.1A18 18 0 0 0 2 12s3.5 7 10 7a10 10 0 0 0 4.4-.9" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`
};

const PUBLIC_INDEX_HTML = `<!doctype html>
<html lang="zh-CN" data-theme="system">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>XYZW Monkey 下载</title>
  <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='9' fill='black'/%3E%3Cpath d='M7 17h5l2-7 4 13 2-6h5' stroke='white' stroke-width='2.5' fill='none' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E">
  ${THEME_BOOT}
  ${PAGE_STYLES}
  ${LANDING_STYLES}
</head>
<body>
  <main class="app landing-app">
    <header class="topbar">
      <div class="brandline">
        <span class="brand-mark">${ICONS.pulse}</span>
        <span>XYZW Monkey</span>
        <span class="chip">v4.4.7</span>
        <span class="chip accent">Tampermonkey</span>
      </div>
      <div class="top-actions">
        <a class="button" href="#download" data-release-link="free">${ICONS.download}下载免费版</a>
        <a class="button sponsor" href="#download" data-release-link="sponsor">${ICONS.download}下载赞助版</a>
        <a class="button secondary" href="/admin">后台上传 ${ICONS.external}</a>
        <div class="theme-toggle" aria-label="主题模式">
          <button type="button" data-theme-choice="system">系统</button>
          <button type="button" data-theme-choice="light">浅色</button>
          <button type="button" data-theme-choice="dark">深色</button>
        </div>
      </div>
    </header>

    <section class="landing-hero">
      <div>
        <div class="landing-kicker">
          <span class="chip active"><span class="dot"></span>公开下载页预览</span>
          <span class="chip">PC / 移动端自适应</span>
        </div>
        <h1 class="landing-title">
          鲨鱼之王
          <span>助手脚本下载</span>
        </h1>
        <p class="landing-copy">
          XYZW Monkey 是面向鲨鱼之王的油猴助手脚本，集中提供日常任务、定时任务、活动工具、游戏增强、盐场地图导出与更新检查等常用入口。
        </p>
        <div class="landing-cta-row">
          <a class="button" href="#download" data-release-link="free">${ICONS.download}下载免费版</a>
          <a class="button sponsor" href="#download" data-release-link="sponsor">${ICONS.download}下载赞助版</a>
          <a class="button secondary" href="#features">查看功能</a>
        </div>
        <div class="landing-meta-grid" aria-label="版本信息">
          <div class="landing-stat">
            <strong>4.4.7</strong>
            <span>当前源码版本，页面会优先显示后台上传的最新文件</span>
          </div>
          <div class="landing-stat">
            <strong>R2 分发</strong>
            <span>继续复用现有 Cloudflare R2 文件上传与下载链路</span>
          </div>
          <div class="landing-stat">
            <strong>无需改后台</strong>
            <span>管理员仍通过 /admin 登录、上传、删除和复制链接</span>
          </div>
        </div>
      </div>

      <aside class="mock-panel" aria-label="工具面板预览">
        <div class="mock-panel-head">
          <div>
            <h2 class="mock-title">助手面板预览</h2>
            <span class="chip">模块化功能入口</span>
          </div>
          <span class="chip active">ON</span>
        </div>
        <div class="mock-grid">
          <div class="mock-row">
            <div><b>日常任务</b><span>补差、领奖、挂机加钟</span></div>
            <span class="mock-switch"></span>
          </div>
          <div class="mock-row">
            <div><b>定时任务</b><span>日常、爬塔、盐罐、梦境</span></div>
            <span class="mock-switch"></span>
          </div>
          <div class="mock-row">
            <div><b>游戏增强</b><span>属性、宝箱、邮件、飘字</span></div>
            <span class="mock-switch"></span>
          </div>
        </div>
        <div class="mock-terminal">
          &gt; check update<br>
          latest source version: 4.4.7<br>
          channel: free / sponsor
        </div>
      </aside>
    </section>

    <section id="download" class="landing-section">
      <div class="section-kicker">
        <span class="chip accent">Download</span>
        <span id="updatedAt" class="chip">更新时间 --</span>
      </div>
      <h2 class="section-title">顶部固定两个下载入口，文件从后台上传后自动挂载。</h2>
      <p class="section-copy">
        首页会读取公开文件列表，按文件名优先识别“免费版”和“赞助版”。如果文件名没有明确标识，免费版会回退到最新脚本文件，赞助版保持等待上传状态。
      </p>
      <div class="release-grid">
        <article class="release-card">
          <div class="release-head">
            <div>
              <h3 class="release-title">免费版</h3>
              <span class="chip">公开下载</span>
            </div>
            <span class="landing-icon">${ICONS.download}</span>
          </div>
          <p class="release-copy">适合首次安装与基础更新，优先匹配文件名包含 free、免费 或常规脚本名的最新文件。</p>
          <div class="release-file">
            <strong id="freeFileName">等待后台上传</strong>
            <span id="freeFileMeta">识别到文件后会自动启用下载按钮</span>
          </div>
          <div class="release-actions">
            <a class="button" href="#vault" data-release-link="free">${ICONS.download}下载免费版</a>
            <button class="secondary" type="button" data-copy-release="free">${ICONS.copy}复制链接</button>
          </div>
        </article>

        <article class="release-card">
          <div class="release-head">
            <div>
              <h3 class="release-title">赞助版</h3>
              <span class="chip accent">Sponsor</span>
            </div>
            <span class="landing-icon">${ICONS.shield}</span>
          </div>
          <p class="release-copy">适合赞助用户获取对应版本，优先匹配文件名包含 sponsor、赞助、vip、pro 或 supporter 的文件。</p>
          <div class="release-file">
            <strong id="sponsorFileName">等待后台上传</strong>
            <span id="sponsorFileMeta">上传赞助版文件后会自动显示在这里</span>
          </div>
          <div class="release-actions">
            <a class="button sponsor" href="#vault" data-release-link="sponsor">${ICONS.download}下载赞助版</a>
            <button class="secondary" type="button" data-copy-release="sponsor">${ICONS.copy}复制链接</button>
          </div>
        </article>
      </div>
    </section>

    <section id="features" class="landing-section">
      <div class="section-kicker">
        <span class="chip accent">Features</span>
        <span class="chip">工具类 App 风格</span>
      </div>
      <h2 class="section-title">功能介绍页面预览。</h2>
      <p class="section-copy">文案基于 xyzw_monkey 当前源码模块整理，实际入口与开关仍以脚本内助手面板为准。</p>
      <div class="feature-grid">
        <article class="feature-card">
          <span class="feature-icon">${ICONS.calendar}</span>
          <h3>日常与周常补差</h3>
          <p>集中处理签到、挂机奖励、免费点金、招募、竞技场、邮件、盐罐等常用任务。</p>
        </article>
        <article class="feature-card">
          <span class="feature-icon">${ICONS.refresh}</span>
          <h3>定时任务调度</h3>
          <p>支持日常、爬塔、怪异塔、俱乐部发车、咸王梦境、盐罐助手等定时配置。</p>
        </article>
        <article class="feature-card">
          <span class="feature-icon">${ICONS.layers}</span>
          <h3>阵容与切磋工具</h3>
          <p>提供当前阵容、无限阵容、战斗记录、切磋查询和双方阵容对比等辅助视图。</p>
        </article>
        <article class="feature-card">
          <span class="feature-icon">${ICONS.map}</span>
          <h3>盐场地图导出</h3>
          <p>进入盐场战场后捕获数据，渲染地图、统计俱乐部信息并导出图片。</p>
        </article>
        <article class="feature-card">
          <span class="feature-icon">${ICONS.settings}</span>
          <h3>游戏增强开关</h3>
          <p>包含敌人信息、武将属性、宝箱、灯神、招募、邮件快捷领取和战斗飘字优化。</p>
        </article>
        <article class="feature-card">
          <span class="feature-icon">${ICONS.terminal}</span>
          <h3>更新与调试</h3>
          <p>内置版本检查、调试日志、配置导出和面板显示设置，方便排查与迁移。</p>
        </article>
      </div>
    </section>

    <section id="vault" class="landing-section">
      <div class="section-kicker">
        <span class="chip accent">Files</span>
        <span class="chip active"><span class="dot"></span>R2 Public</span>
      </div>
      <h2 class="section-title">版本文件列表仍保留，方便下载历史包或复制直链。</h2>
      <div class="vault-toolbar">
        <label class="search-wrap">
          <span class="sr-only">搜索文件</span>
          ${ICONS.search}
          <input id="searchInput" type="search" placeholder="搜索文件名、版本或后缀...">
        </label>
        <button id="refreshButton" type="button" class="secondary">${ICONS.refresh}刷新文件</button>
      </div>
      <section id="fileRows" class="vault-list" aria-live="polite"></section>
      <div id="empty" class="empty">暂无可下载文件</div>
    </section>

    <section class="landing-section">
      <div class="section-kicker">
        <span class="chip accent">FAQ</span>
        <span class="chip">安装与后台</span>
      </div>
      <h2 class="section-title">FAQ 页面预览。</h2>
      <div class="faq-grid">
        <details class="faq-item" open>
          <summary>后台上传入口还在吗？</summary>
          <p>还在。顶部“后台上传”会进入 /admin，原来的 UPLOAD_TOKEN 登录、上传、删除和复制链接逻辑不变。</p>
        </details>
        <details class="faq-item">
          <summary>免费版和赞助版如何识别？</summary>
          <p>首页按文件名关键词自动匹配。免费版建议带 free、免费 或常规脚本名；赞助版建议带 sponsor、赞助、vip、pro 或 supporter。</p>
        </details>
        <details class="faq-item">
          <summary>手机可以打开这个页面吗？</summary>
          <p>可以。当前预览稿按 375px、平板和桌面宽度做响应式布局，下载按钮和文件列表会自动换行。</p>
        </details>
        <details class="faq-item">
          <summary>安装脚本需要什么环境？</summary>
          <p>脚本面向 Tampermonkey 或兼容 userscript 管理器。下载 .js 或 .user.js 文件后，按浏览器扩展提示安装即可。</p>
        </details>
        <details class="faq-item">
          <summary>会影响已有 R2 文件直链吗？</summary>
          <p>不会。下载仍走 /files/{key}，列表仍走 /api/public/files，后台上传仍写入同一个 R2 bucket。管理员可以把某些文件标记为"从首页隐藏"，隐藏后首页列表不再展示，但直链 /files/{key} 仍可正常下载。</p>
        </details>
        <details class="faq-item">
          <summary>赞助版没有上传时会怎样？</summary>
          <p>赞助版按钮会显示等待上传并阻止跳转，管理员上传匹配文件名后刷新页面即可启用。</p>
        </details>
      </div>
    </section>

    <footer class="landing-footer">
      <span>XYZW Monkey / 鲨鱼之王扩展下载页预览</span>
      <span>Powered by Cloudflare Workers + R2</span>
    </footer>
  </main>
  <div id="toast" class="toast" role="status" aria-live="polite"></div>
  ${THEME_RUNTIME}
  <script>
    const fileRows = document.getElementById("fileRows");
    const empty = document.getElementById("empty");
    const toast = document.getElementById("toast");
    const updatedAt = document.getElementById("updatedAt");
    const searchInput = document.getElementById("searchInput");
    const refreshButton = document.getElementById("refreshButton");
    let allFiles = [];
    let releaseFiles = { free: null, sponsor: null };

    initThemeControls();
    refreshButton.addEventListener("click", loadFiles);
    searchInput.addEventListener("input", function () { renderFiles(allFiles); });
    updateReleaseCards([]);
    document.querySelectorAll("[data-copy-release]").forEach(function (button) {
      button.addEventListener("click", function () {
        const release = releaseFiles[button.dataset.copyRelease || ""];
        if (!release) {
          showToast("后台上传对应版本后才能复制链接");
          return;
        }
        copyText(release.downloadUrl);
      });
    });
    document.addEventListener("click", function (event) {
      const target = event.target instanceof Element ? event.target : null;
      const link = target ? target.closest("a.is-disabled") : null;
      if (!link) return;
      event.preventDefault();
      showToast("后台上传对应版本后会自动启用下载");
    });

    async function loadFiles() {
      refreshButton.disabled = true;
      try {
        const response = await fetch("/api/public/files");
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "加载失败");
        allFiles = (data.files || []).slice().sort(function (left, right) {
          return new Date(right.uploaded).getTime() - new Date(left.uploaded).getTime();
        });
        updateReleaseCards(allFiles);
        renderFiles(allFiles);
        updatedAt.textContent = "更新时间 " + formatDate(new Date().toISOString());
      } catch (error) {
        allFiles = [];
        updateReleaseCards(allFiles);
        renderFiles(allFiles);
        showToast(error.message || "加载失败");
      } finally {
        refreshButton.disabled = false;
      }
    }

    function renderFiles(files) {
      const keyword = searchInput.value.trim().toLowerCase();
      const filtered = keyword
        ? files.filter(function (file) { return (file.name + " " + file.key).toLowerCase().includes(keyword); })
        : files;

      fileRows.innerHTML = "";
      empty.style.display = filtered.length === 0 ? "block" : "none";
      filtered.forEach(function (file) {
        fileRows.appendChild(vaultRow(file));
      });
    }

    function updateReleaseCards(files) {
      releaseFiles = {
        free: pickRelease(files, "free"),
        sponsor: pickRelease(files, "sponsor")
      };

      renderRelease("free", releaseFiles.free);
      renderRelease("sponsor", releaseFiles.sponsor);
      updateReleaseLinks("free", releaseFiles.free, "下载免费版");
      updateReleaseLinks("sponsor", releaseFiles.sponsor, "下载赞助版");
    }

    function renderRelease(type, file) {
      const name = document.getElementById(type + "FileName");
      const meta = document.getElementById(type + "FileMeta");
      if (!name || !meta) return;

      if (!file) {
        name.textContent = "等待后台上传";
        meta.textContent = type === "free"
          ? "识别到免费版文件后会自动启用下载按钮"
          : "上传赞助版文件后会自动显示在这里";
        return;
      }

      name.textContent = file.name;
      meta.textContent = formatBytes(file.size) + " / " + formatDate(file.uploaded);
    }

    function updateReleaseLinks(type, file, label) {
      document.querySelectorAll('[data-release-link="' + type + '"]').forEach(function (link) {
        if (file) {
          link.href = file.downloadUrl;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.classList.remove("is-disabled");
          link.setAttribute("aria-disabled", "false");
          link.innerHTML = '${ICONS.download}' + label;
        } else {
          const waitLabel = type === "free" ? "免费版待上传" : "赞助版待上传";
          link.href = "#vault";
          link.removeAttribute("target");
          link.removeAttribute("rel");
          link.classList.add("is-disabled");
          link.setAttribute("aria-disabled", "true");
          link.innerHTML = '${ICONS.download}' + waitLabel;
        }
      });
    }

    function pickRelease(files, type) {
      if (!files.length) return null;
      if (type === "sponsor" && !files.some(hasSponsorKeyword)) return null;

      const ranked = files
        .map(function (file, index) {
          return { file: file, score: releaseScore(file, type), index: index };
        })
        .sort(function (left, right) {
          if (right.score !== left.score) return right.score - left.score;
          return left.index - right.index;
        });

      if (ranked[0] && ranked[0].score > 0) {
        return ranked[0].file;
      }

      if (type === "free") {
        return files.find(function (file) {
          return !hasSponsorKeyword(file) && !isMetaFile(file) && isDownloadCandidate(file);
        }) || null;
      }

      return null;
    }

    function releaseScore(file, type) {
      let score = 0;
      const name = normalizedName(file);

      if (isDownloadCandidate(file)) score += 10;
      if (isScriptFile(file)) score += 20;
      if (isMetaFile(file)) score -= 80;
      if (name.includes("xyzw") || name.includes("鲨鱼之王") || name.includes("monkey")) score += 12;

      if (type === "free") {
        if (name.includes("free") || name.includes("免费")) score += 100;
        if (hasSponsorKeyword(file)) score -= 120;
      } else {
        if (hasSponsorKeyword(file)) score += 120;
        if (name.includes("free") || name.includes("免费")) score -= 80;
      }

      return score;
    }

    function hasSponsorKeyword(file) {
      const name = normalizedName(file);
      return ["sponsor", "supporter", "赞助", "vip", "pro", "donate", "donation"].some(function (keyword) {
        return name.includes(keyword);
      });
    }

    function normalizedName(file) {
      return (file.name + " " + file.key).toLowerCase();
    }

    function isScriptFile(file) {
      return /\\.user\\.js$/i.test(file.name) || /\\.js$/i.test(file.name);
    }

    function isMetaFile(file) {
      return /\\.meta\\.js$/i.test(file.name);
    }

    function isDownloadCandidate(file) {
      return /\\.(js|user\\.js|zip|rar|7z|txt)$/i.test(file.name);
    }

    function vaultRow(file) {
      const row = document.createElement("article");
      const main = document.createElement("div");
      const name = document.createElement("span");
      const typeChip = document.createElement("span");
      const key = document.createElement("span");
      const stats = document.createElement("div");
      const actions = document.createElement("div");
      const copyButton = document.createElement("button");
      const downloadLink = document.createElement("a");

      row.className = "vault-row";

      main.className = "vault-main";
      name.className = "vault-name";
      name.textContent = file.name;
      typeChip.className = "chip accent";
      typeChip.textContent = fileExt(file.name);
      key.className = "vault-key";
      key.textContent = file.key;
      stats.className = "vault-meta";
      stats.innerHTML = '<span>' + formatBytes(file.size) + '</span><span>' + formatDate(file.uploaded) + '</span>';

      main.append(name, typeChip, key, stats);

      actions.className = "vault-actions";
      copyButton.type = "button";
      copyButton.className = "secondary";
      copyButton.innerHTML = '${ICONS.copy}复制';
      copyButton.addEventListener("click", function () { copyText(file.downloadUrl); });

      downloadLink.className = "button";
      downloadLink.href = file.downloadUrl;
      downloadLink.target = "_blank";
      downloadLink.rel = "noopener noreferrer";
      downloadLink.innerHTML = '${ICONS.download}下载';

      actions.append(copyButton, downloadLink);
      row.append(main, actions);
      return row;
    }

    async function copyText(text) {
      try {
        await navigator.clipboard.writeText(text);
        showToast("已复制下载链接");
      } catch {
        window.prompt("复制链接", text);
      }
    }

    function fileExt(name) {
      const index = name.lastIndexOf(".");
      return index > -1 ? name.slice(index + 1).toUpperCase() : "FILE";
    }

    function showToast(message) {
      toast.textContent = message;
      toast.classList.add("show");
      clearTimeout(showToast.timeoutId);
      showToast.timeoutId = setTimeout(function () { toast.classList.remove("show"); }, 2600);
    }

    function formatBytes(bytes) {
      if (!Number.isFinite(bytes)) return "-";
      const units = ["B", "KB", "MB", "GB", "TB"];
      let value = bytes;
      let unit = 0;
      while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
      }
      return value.toFixed(value >= 10 || unit === 0 ? 0 : 1) + " " + units[unit];
    }

    function formatDate(value) {
      const date = value instanceof Date ? value : new Date(value);
      if (Number.isNaN(date.getTime())) return "-";
      return date.toLocaleString("zh-CN", { hour12: false });
    }

    loadFiles();
  </script>
</body>
</html>`;

const ADMIN_HTML = `<!doctype html>
<html lang="zh-CN" data-theme="system">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Cloudflare DL Admin</title>
  <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='9' fill='black'/%3E%3Cpath d='M7 17h5l2-7 4 13 2-6h5' stroke='white' stroke-width='2.5' fill='none' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E">
  ${THEME_BOOT}
  ${PAGE_STYLES}
</head>
<body>
  <main class="app">
    <header class="topbar">
      <div class="brandline">
        <span class="brand-mark">${ICONS.pulse}</span>
        <span>Cloudflare DL</span>
        <span class="chip accent">Admin</span>
      </div>
      <div class="top-actions">
        <a class="button secondary" href="/">Public ${ICONS.external}</a>
        <div class="theme-toggle" aria-label="主题模式">
          <button type="button" data-theme-choice="system">系统</button>
          <button type="button" data-theme-choice="light">浅色</button>
          <button type="button" data-theme-choice="dark">深色</button>
        </div>
      </div>
    </header>

    <section class="hero-grid">
      <div>
        <h1 class="headline">
          UPLOAD
          <span class="muted-line">CONTROL</span>
          <span class="muted-line">CONSOLE</span>
        </h1>
      </div>
      <div class="control-stack">
        <label class="search-wrap">
          <span class="sr-only">搜索文件</span>
          ${ICONS.search}
          <input id="searchInput" type="search" placeholder="搜索文件...">
        </label>
        <div class="meta-row">
          <span id="adminStatus" class="chip active"><span class="dot"></span>LOCKED</span>
        </div>
        <div class="meta-row">
          <span id="updatedAt" class="chip">更新时间 --</span>
          <button id="refreshButton" type="button" class="secondary">${ICONS.refresh}刷新</button>
        </div>
      </div>
    </section>

    <section id="loginView" class="panel login-card">
      <div class="panel-head">
        <h2 class="panel-title">Secret Login</h2>
        <span class="chip">UPLOAD_TOKEN</span>
      </div>
      <div class="panel-body">
        <div class="field">
          <label for="token">Secret</label>
          <input id="token" type="password" autocomplete="current-password" placeholder="输入 secret">
        </div>
        <button id="loginButton" type="button">登录</button>
      </div>
    </section>

    <section id="adminView" class="admin-grid hidden">
      <aside class="panel">
        <div class="panel-head">
          <h2 class="panel-title">Upload Node</h2>
          <span class="chip accent">R2</span>
        </div>
        <div class="panel-body">
          <div id="dropzone" class="dropzone">
            <div>
              <p class="drop-title">Drop files here</p>
              <input id="fileInput" type="file" multiple>
            </div>
          </div>
          <div class="field" style="margin-top: 16px; margin-bottom: 0;">
            <label style="display: flex; align-items: center; gap: 8px; text-transform: none; letter-spacing: 0; font-weight: 600;">
              <input id="uploadHiddenInput" type="checkbox" style="width: auto; min-height: auto; margin: 0;">
              上传后从首页隐藏（直链仍可访问）
            </label>
          </div>
          <div class="actions" style="margin-top: 16px;">
            <button id="uploadButton" type="button">${ICONS.upload}上传</button>
            <button id="logoutButton" type="button" class="secondary">退出</button>
          </div>
          <div id="progressRow" class="progress-row">
            <div id="progress" class="progress"><span></span></div>
            <span id="progressLabel" class="progress-label">0%</span>
          </div>
        </div>
      </aside>

      <section>
        <div id="fileRows" class="list" style="margin-top: 0;"></div>
        <div id="empty" class="empty">暂无文件</div>
      </section>
    </section>
  </main>
  <div id="toast" class="toast" role="status" aria-live="polite"></div>
  ${THEME_RUNTIME}
  <script>
    const loginView = document.getElementById("loginView");
    const adminView = document.getElementById("adminView");
    const tokenInput = document.getElementById("token");
    const loginButton = document.getElementById("loginButton");
    const logoutButton = document.getElementById("logoutButton");
    const fileInput = document.getElementById("fileInput");
    const uploadButton = document.getElementById("uploadButton");
    const refreshButton = document.getElementById("refreshButton");
    const searchInput = document.getElementById("searchInput");
    const fileRows = document.getElementById("fileRows");
    const empty = document.getElementById("empty");
    const adminStatus = document.getElementById("adminStatus");
    const updatedAt = document.getElementById("updatedAt");
    const toast = document.getElementById("toast");
    const dropzone = document.getElementById("dropzone");
    const progressRow = document.getElementById("progressRow");
    const progress = document.getElementById("progress");
    const progressLabel = document.getElementById("progressLabel");
    const progressBar = progress.querySelector("span");
    const uploadHiddenInput = document.getElementById("uploadHiddenInput");
    let allFiles = [];

    initThemeControls();
    tokenInput.value = sessionStorage.getItem("uploadToken") || "";
    loginButton.addEventListener("click", login);
    tokenInput.addEventListener("keydown", function (event) {
      if (event.key === "Enter") login();
    });
    logoutButton.addEventListener("click", logout);
    refreshButton.addEventListener("click", function () { loadFiles(false); });
    uploadButton.addEventListener("click", uploadSelectedFiles);
    searchInput.addEventListener("input", function () { renderFiles(allFiles); });

    ["dragenter", "dragover"].forEach(function (eventName) {
      dropzone.addEventListener(eventName, function (event) {
        event.preventDefault();
        dropzone.classList.add("dragging");
      });
    });

    ["dragleave", "drop"].forEach(function (eventName) {
      dropzone.addEventListener(eventName, function (event) {
        event.preventDefault();
        dropzone.classList.remove("dragging");
      });
    });

    dropzone.addEventListener("drop", function (event) {
      fileInput.files = event.dataTransfer.files;
      uploadSelectedFiles();
    });

    async function login() {
      const token = tokenInput.value.trim();
      if (!token) {
        showToast("请输入 secret");
        return;
      }
      sessionStorage.setItem("uploadToken", token);
      await loadFiles(true);
    }

    function logout() {
      sessionStorage.removeItem("uploadToken");
      allFiles = [];
      tokenInput.value = "";
      loginView.classList.remove("hidden");
      adminView.classList.add("hidden");
      adminStatus.innerHTML = '<span class="dot"></span>LOCKED';
      updatedAt.textContent = "更新时间 --";
    }

    async function loadFiles(fromLogin) {
      setBusy(true);
      try {
        const response = await fetch("/api/files", { headers: authHeaders() });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "登录失败");
        allFiles = data.files || [];
        renderFiles(allFiles);
        loginView.classList.add("hidden");
        adminView.classList.remove("hidden");
        adminStatus.innerHTML = '<span class="dot"></span>OPERATIONAL';
        updatedAt.textContent = "更新时间 " + formatDate(new Date().toISOString());
      } catch (error) {
        if (fromLogin) sessionStorage.removeItem("uploadToken");
        showToast(error.message || "登录失败");
      } finally {
        setBusy(false);
      }
    }

    async function uploadSelectedFiles() {
      const files = Array.from(fileInput.files || []);
      if (files.length === 0) {
        showToast("请选择文件");
        return;
      }

      setBusy(true);
      showProgress(0);
      try {
        const totalBytes = files.reduce(function (sum, file) { return sum + file.size; }, 0);
        let completedBytes = 0;
        for (let index = 0; index < files.length; index += 1) {
          const file = files[index];
          await uploadFile(file, function (uploadedBytes) {
            if (totalBytes > 0) {
              showProgress(((completedBytes + uploadedBytes) / totalBytes) * 100);
            }
          });
          completedBytes += file.size;
          showProgress(totalBytes > 0 ? (completedBytes / totalBytes) * 100 : 100);
        }
        fileInput.value = "";
        showToast("上传完成");
        await loadFiles(false);
      } catch (error) {
        showToast(error.message || "上传失败");
      } finally {
        setBusy(false);
        setTimeout(hideProgress, 700);
      }
    }

    function uploadFile(file, onProgress) {
      return new Promise(function (resolve, reject) {
        const hiddenParam = uploadHiddenInput.checked ? "&hidden=1" : "";
        const xhr = new XMLHttpRequest();
        xhr.open("PUT", "/api/upload?name=" + encodeURIComponent(file.name) + hiddenParam);
        xhr.responseType = "json";
        xhr.setRequestHeader("authorization", authHeaders().authorization);
        xhr.setRequestHeader("content-type", file.type || "application/octet-stream");

        xhr.upload.onprogress = function (event) {
          if (event.lengthComputable) {
            onProgress(event.loaded);
          }
        };

        xhr.onload = async function () {
          const data = typeof xhr.response === "object" && xhr.response !== null
            ? xhr.response
            : JSON.parse(xhr.responseText || "{}");
          if (xhr.status < 200 || xhr.status >= 300) {
            reject(new Error(data.error || "上传失败"));
            return;
          }
          await copyText(data.file.downloadUrl);
          resolve(data.file);
        };

        xhr.onerror = function () {
          reject(new Error("上传连接失败"));
        };

        xhr.onabort = function () {
          reject(new Error("上传已取消"));
        };

        xhr.send(file);
      });
    }

    function renderFiles(files) {
      const keyword = searchInput.value.trim().toLowerCase();
      const filtered = keyword
        ? files.filter(function (file) { return (file.name + " " + file.key).toLowerCase().includes(keyword); })
        : files;

      fileRows.innerHTML = "";
      empty.style.display = filtered.length === 0 ? "block" : "none";
      filtered.forEach(function (file) {
        fileRows.appendChild(fileRow(file));
      });
    }

    function fileRow(file) {
      const row = document.createElement("article");
      const grip = document.createElement("div");
      const chevron = document.createElement("div");
      const main = document.createElement("div");
      const titleLine = document.createElement("div");
      const name = document.createElement("span");
      const typeChip = document.createElement("span");
      const hiddenChip = document.createElement("span");
      const key = document.createElement("span");
      const stats = document.createElement("div");
      const actions = document.createElement("div");
      const copyButton = document.createElement("button");
      const visibilityButton = document.createElement("button");
      const downloadLink = document.createElement("a");
      const deleteButton = document.createElement("button");

      row.className = "file-row";
      if (file.hidden) row.classList.add("is-hidden");
      grip.className = "grip";
      for (let index = 0; index < 6; index += 1) {
        grip.appendChild(document.createElement("span"));
      }
      chevron.className = "chevron";
      chevron.innerHTML = '${ICONS.chevron}';

      main.className = "file-main";
      titleLine.className = "file-title-line";
      name.className = "file-name";
      name.textContent = file.name;
      typeChip.className = "chip accent";
      typeChip.textContent = fileExt(file.name);
      hiddenChip.className = "chip";
      hiddenChip.textContent = file.hidden ? "已隐藏" : "首页可见";
      key.className = "file-key";
      key.textContent = file.key;
      stats.className = "file-stats";
      stats.innerHTML = '<span class="stat"><span class="stat-dot"></span>' + formatBytes(file.size) + '</span><span class="stat"><span class="stat-dot warn"></span>' + formatDate(file.uploaded) + '</span>';

      titleLine.append(name, typeChip, hiddenChip);
      main.append(titleLine, key, stats);

      actions.className = "actions";
      copyButton.type = "button";
      copyButton.className = "secondary";
      copyButton.innerHTML = '${ICONS.copy}复制';
      copyButton.addEventListener("click", function () { copyText(file.downloadUrl); });

      visibilityButton.type = "button";
      visibilityButton.className = "secondary";
      if (file.hidden) {
        visibilityButton.innerHTML = '${ICONS.eye}显示';
        visibilityButton.addEventListener("click", function () { toggleVisibility(file.key, false); });
      } else {
        visibilityButton.innerHTML = '${ICONS.eyeOff}隐藏';
        visibilityButton.addEventListener("click", function () { toggleVisibility(file.key, true); });
      }

      downloadLink.className = "button secondary";
      downloadLink.href = file.downloadUrl;
      downloadLink.target = "_blank";
      downloadLink.rel = "noopener noreferrer";
      downloadLink.innerHTML = '${ICONS.download}下载';

      deleteButton.type = "button";
      deleteButton.className = "danger";
      deleteButton.innerHTML = '${ICONS.delete}删除';
      deleteButton.addEventListener("click", function () { deleteFile(file.key); });

      actions.append(copyButton, visibilityButton, downloadLink, deleteButton);
      row.append(grip, chevron, main, actions);
      return row;
    }

    async function toggleVisibility(key, hidden) {
      setBusy(true);
      try {
        const response = await fetch("/api/files/" + encodeKey(key), {
          method: "PATCH",
          headers: Object.assign({}, authHeaders(), { "content-type": "application/json" }),
          body: JSON.stringify({ hidden: hidden })
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "操作失败");
        showToast(hidden ? "已从首页隐藏" : "已在首页显示");
        await loadFiles(false);
      } catch (error) {
        showToast(error.message || "操作失败");
      } finally {
        setBusy(false);
      }
    }

    async function deleteFile(key) {
      setBusy(true);
      try {
        const response = await fetch("/api/files/" + encodeKey(key), {
          method: "DELETE",
          headers: authHeaders()
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "删除失败");
        showToast("已删除");
        await loadFiles(false);
      } catch (error) {
        showToast(error.message || "删除失败");
      } finally {
        setBusy(false);
      }
    }

    function authHeaders() {
      return { authorization: "Bearer " + (sessionStorage.getItem("uploadToken") || tokenInput.value).trim() };
    }

    function encodeKey(key) {
      return key.split("/").map(encodeURIComponent).join("/");
    }

    async function copyText(text) {
      try {
        await navigator.clipboard.writeText(text);
        showToast("已复制下载链接");
      } catch {
        window.prompt("复制链接", text);
      }
    }

    function fileExt(name) {
      const index = name.lastIndexOf(".");
      return index > -1 ? name.slice(index + 1).toUpperCase() : "FILE";
    }

    function setBusy(isBusy) {
      loginButton.disabled = isBusy;
      uploadButton.disabled = isBusy;
      refreshButton.disabled = isBusy;
    }

    function showProgress(value) {
      const boundedValue = Math.max(0, Math.min(100, Math.round(value)));
      progressRow.classList.add("is-visible");
      progress.classList.add("is-visible");
      progressLabel.classList.toggle("is-complete", boundedValue === 100);
      progressLabel.textContent = boundedValue + "%";
      progressBar.style.width = boundedValue + "%";
    }

    function hideProgress() {
      progressRow.classList.remove("is-visible");
      progress.classList.remove("is-visible");
      progressLabel.classList.remove("is-complete");
      progressLabel.textContent = "0%";
      progressBar.style.width = "0";
    }

    function showToast(message) {
      toast.textContent = message;
      toast.classList.add("show");
      clearTimeout(showToast.timeoutId);
      showToast.timeoutId = setTimeout(function () { toast.classList.remove("show"); }, 2600);
    }

    function formatBytes(bytes) {
      if (!Number.isFinite(bytes)) return "-";
      const units = ["B", "KB", "MB", "GB", "TB"];
      let value = bytes;
      let unit = 0;
      while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
      }
      return value.toFixed(value >= 10 || unit === 0 ? 0 : 1) + " " + units[unit];
    }

    function formatDate(value) {
      const date = value instanceof Date ? value : new Date(value);
      if (Number.isNaN(date.getTime())) return "-";
      return date.toLocaleString("zh-CN", { hour12: false });
    }

    if (tokenInput.value.trim()) {
      login();
    }
  </script>
</body>
</html>`;
