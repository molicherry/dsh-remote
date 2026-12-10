/**
 * 「产物下载」的宿主侧实现：把 deliverables 坐标解析成工作区文件，流式回传。
 *
 * 坐标与 DSH 产物行一致：`sessionId` + `seq`（deliverables/presented 事件的序号）
 * + `index`（该事件 files 数组里的下标）。解析全部走宿主自己的服务：
 *
 *   sessionQuery.readEvent   读那一条事件，取出 files[index].path
 *   workspaceFiles.stat      按会话工作区根解析成绝对路径（沙箱映射也在这层）
 *   workspaceFiles.readBytes 按字节窗口分块读取（大文件不整块进内存）
 *
 * 授权由调用方（index.js 的管理面）先做完：远端 = 已过网关密码门，本机 =
 * connection 围栏。这里只负责「坐标 → 字节」。
 */
import { once } from "node:events";

/** 分块大小：1 MiB。范围读让大文件不进内存，也不会卡住事件循环太久。 */
const CHUNK_BYTES = 1024 * 1024;

/** 常见扩展名的响应类型；未知一律 application/octet-stream。 */
const MEDIA_TYPES = {
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jsonl": "application/jsonl; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
  ".tsx": "text/plain; charset=utf-8",
  ".py": "text/plain; charset=utf-8",
  ".sh": "text/plain; charset=utf-8",
  ".ps1": "text/plain; charset=utf-8",
  ".yaml": "text/yaml; charset=utf-8",
  ".yml": "text/yaml; charset=utf-8",
  ".toml": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tgz": "application/gzip",
  ".tar": "application/x-tar",
  ".7z": "application/x-7z-compressed",
  ".rar": "application/vnd.rar",
  ".bz2": "application/x-bzip2",
  ".xz": "application/x-xz",
  ".apk": "application/vnd.android.package-archive",
  ".exe": "application/vnd.microsoft.portable-executable",
  ".msi": "application/x-msi",
  ".dll": "application/vnd.microsoft.portable-executable",
  ".dmg": "application/x-apple-diskimage",
  ".pkg": "application/octet-stream",
  ".deb": "application/vnd.debian.binary-package",
  ".rpm": "application/x-rpm",
  ".jar": "application/java-archive",
  ".wasm": "application/wasm",
  ".asar": "application/octet-stream",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".doc": "application/msword",
  ".xls": "application/vnd.ms-excel",
  ".ppt": "application/vnd.ms-powerpoint",
  ".epub": "application/epub+zip",
  ".psd": "image/vnd.adobe.photoshop",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".sql": "text/plain; charset=utf-8",
  ".ini": "text/plain; charset=utf-8",
  ".conf": "text/plain; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

/** 最后一段路径。 */
function baseName(path) {
  const text = String(path ?? "");
  const at = Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\"));
  return at === -1 ? text : text.slice(at + 1);
}

/** 按扩展名给响应类型。 */
export function mediaTypeOf(name) {
  const text = String(name ?? "");
  const at = text.lastIndexOf(".");
  if (at < 0) return "application/octet-stream";
  return MEDIA_TYPES[text.slice(at).toLowerCase()] ?? "application/octet-stream";
}

/**
 * `Content-Disposition`：ASCII 回退 + RFC 5987 的 UTF-8 文件名。
 * 非 ASCII 名字在回退里按下划线处理，现代浏览器用 `filename*`。
 */
export function contentDisposition(name) {
  const ascii = String(name).replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return 'attachment; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(String(name));
}

/** 安全整数坐标。 */
function coordinate(value) {
  if (value === null || value === undefined || /^\d+$/.test(value) !== true) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : undefined;
}

/** JSON 响应。 */
function sendJson(res, statusCode, value) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = Buffer.from(JSON.stringify(value), "utf8");
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(body.byteLength),
    "cache-control": "no-store",
  });
  res.end(body);
}

/**
 * 造一个下载处理器。
 * @param options - 宿主上下文（只用 get 取服务）与日志。
 * @returns `{ handle }`：`handle(req, res)` 自己写响应，不抛错。
 */
export function createDeliverableDownloader(options) {
  const ctxLike = options.ctxLike;
  const log = typeof options.log === "function" ? options.log : () => {};
  const chunkBytes = Number.isInteger(options.chunkBytes) && options.chunkBytes > 0 ? options.chunkBytes : CHUNK_BYTES;

  /** 取服务；不可用时返回 undefined。 */
  const serviceOf = (name) => {
    try {
      return typeof ctxLike?.get === "function" ? ctxLike.get(name) : undefined;
    } catch {
      return undefined;
    }
  };

  /**
   * 取一次会话的工作区根：`sessionQuery.inspectSession` 只读 header，不激活冷会话。
   * @returns 工作区根，或 undefined。
   */
  async function workspaceRootOf(sessionQuery, sessionId, signal) {
    const header = await sessionQuery.inspectSession(sessionId, (session) => ({ cwd: session?.header?.cwd }), signal);
    const policy = serviceOf("sandboxPolicy");
    const root = header?.cwd ?? policy?.workspaceRoot;
    return typeof root === "string" && root !== "" ? root : undefined;
  }

  /**
   * 把查询参数解析成目标文件。两种坐标：
   *   · `sessionId + seq + index`：会话完成时声明的产物（deliverables/presented 事件）；
   *   · `sessionId + path`：右侧边栏正在预览的文件（绝对路径，与预览自己读文件用同一个 scope）。
   * @returns {{ok: true, scope: object, path: string, name: string, bytes?: number}
   *   | {ok: false, status: number, message: string}}
   */
  async function resolve(req, signal) {
    const url = new URL(req.url ?? "/", "http://gateway.invalid");
    const sessionId = url.searchParams.get("sessionId");
    const rawPath = url.searchParams.get("path");
    const seq = coordinate(url.searchParams.get("seq"));
    const index = coordinate(url.searchParams.get("index"));
    if (sessionId === null || sessionId === "") {
      return { ok: false, status: 400, message: "需要 sessionId" };
    }
    const sessionQuery = serviceOf("sessionQuery");
    const workspaceFiles = serviceOf("workspaceFiles");
    if (sessionQuery === undefined || workspaceFiles === undefined) {
      return { ok: false, status: 501, message: "宿主没有提供 sessionQuery / workspaceFiles 服务" };
    }

    // 路径模式：右侧边栏预览直接给出文件的绝对路径。
    if (rawPath !== null && rawPath !== "") {
      const workspaceRoot = await workspaceRootOf(sessionQuery, sessionId, signal);
      if (workspaceRoot === undefined) {
        return { ok: false, status: 409, message: "会话没有可用的工作区根目录" };
      }
      const scope = { sessionId, workspaceRoot };
      const stat = await workspaceFiles.stat(scope, rawPath, signal);
      return { ok: true, path: stat.absolutePath, name: baseName(stat.absolutePath), bytes: stat.bytes, scope };
    }

    // 产物模式：会话完成时声明的文件，用事件坐标定位。
    if (seq === undefined || index === undefined) {
      return { ok: false, status: 400, message: "需要 seq / index，或改用 path" };
    }
    const read = await sessionQuery.readEvent({ sessionId, seq, before: 0, after: 0 }, signal);
    const target = read?.target;
    const session = read?.session;
    const files = target?.type === "deliverables/presented" && Array.isArray(target.data?.files) ? target.data.files : undefined;
    const file = files?.[index];
    if (file === undefined || file === null || typeof file.path !== "string" || file.path.trim() === "") {
      return { ok: false, status: 404, message: "这条会话记录里没有该产物" };
    }
    const workspaceRoot = session?.cwd ?? serviceOf("sandboxPolicy")?.workspaceRoot;
    if (typeof workspaceRoot !== "string" || workspaceRoot === "") {
      return { ok: false, status: 409, message: "会话没有可用的工作区根目录" };
    }
    const scope = { sessionId, workspaceRoot };
    const stat = await workspaceFiles.stat(scope, file.path, signal);
    return { ok: true, path: stat.absolutePath, name: baseName(file.path), bytes: stat.bytes, scope };
  }

  /**
   * 写一个附件响应：HEAD 只回头，GET 按窗口分块读取。
   * @param req - 原始请求（读方法与 URL）。
   * @param res - 响应流。
   */
  async function handle(req, res) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendJson(res, 405, { ok: false, message: "用 GET" });
      return;
    }
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    let resolved;
    try {
      resolved = await resolve(req, controller.signal);
    } catch (error) {
      if (controller.signal.aborted) return;
      const code = String(error?.code ?? error?.name ?? "");
      const status = code.includes("NOT_FOUND") || code.includes("ENOENT") ? 404 : 500;
      if (status === 500) log("warn", "解析产物坐标失败：" + String(error?.message ?? error));
      sendJson(res, status, { ok: false, message: status === 404 ? "产物不存在或已不可读" : "读取产物失败" });
      return;
    }
    if (resolved.ok !== true) {
      sendJson(res, resolved.status, { ok: false, message: resolved.message });
      return;
    }

    const headers = {
      "content-type": mediaTypeOf(resolved.name),
      "content-disposition": contentDisposition(resolved.name),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    };
    if (typeof resolved.bytes === "number" && resolved.bytes >= 0) headers["content-length"] = String(resolved.bytes);
    res.writeHead(200, headers);
    if (req.method === "HEAD") {
      res.end();
      return;
    }

    const workspaceFiles = serviceOf("workspaceFiles");
    let offset = 0;
    try {
      for (;;) {
        const chunk = await workspaceFiles.readBytes(
          resolved.scope,
          resolved.path,
          { range: { offset, length: chunkBytes } },
          controller.signal,
        );
        const data = chunk?.data;
        if (data === undefined || data === null || data.byteLength === 0) break;
        if (res.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength)) !== true) {
          await once(res, "drain");
        }
        offset += data.byteLength;
        if (chunk.eof === true) break;
      }
      res.end();
    } catch (error) {
      if (controller.signal.aborted) return;
      log("warn", "产物下载中断：" + String(error?.message ?? error));
      res.destroy();
    }
  }

  return { handle };
}
