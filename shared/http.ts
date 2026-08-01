// Micro HTTP server shared by both processes — zero dependencies by design
// (48h build: no framework version surprises, SSE and static serving in ~120
// lines we fully control).
import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";

export interface Ctx {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  params: Record<string, string>;
  query: URLSearchParams;
  body: unknown; // parsed JSON for POST/PUT with json content-type
}

type Handler = (ctx: Ctx) => void | Promise<void>;
interface Route {
  method: string;
  parts: string[]; // ":name" = param segment
  handler: Handler;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

export function json(res: http.ServerResponse, status: number, body: unknown): void {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": buf.length });
  res.end(buf);
}

export function html(res: http.ServerResponse, status: number, body: string): void {
  const buf = Buffer.from(body);
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Content-Length": buf.length });
  res.end(buf);
}

export class Server {
  private routes: Route[] = [];
  private staticDir: string | null = null;
  readonly server: http.Server;

  constructor() {
    this.server = http.createServer((req, res) => void this.dispatch(req, res));
  }

  on(method: string, path: string, handler: Handler): this {
    this.routes.push({ method, parts: path.split("/").filter(Boolean), handler });
    return this;
  }
  get(path: string, h: Handler): this {
    return this.on("GET", path, h);
  }
  post(path: string, h: Handler): this {
    return this.on("POST", path, h);
  }
  /** Serve files from dir for any GET not matched by a route ("/" -> index.html). */
  static(dir: string): this {
    this.staticDir = dir;
    return this;
  }

  listen(port: number): Promise<void> {
    return new Promise((resolve) => this.server.listen(port, resolve));
  }

  private match(method: string, path: string): { route: Route; params: Record<string, string> } | null {
    const parts = path.split("/").filter(Boolean);
    for (const route of this.routes) {
      if (route.method !== method || route.parts.length !== parts.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < parts.length; i++) {
        const rp = route.parts[i];
        if (rp.startsWith(":")) params[rp.slice(1)] = decodeURIComponent(parts[i]);
        else if (rp !== parts[i]) {
          ok = false;
          break;
        }
      }
      if (ok) return { route, params };
    }
    return null;
  }

  private async dispatch(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://local");
    try {
      const hit = this.match(req.method ?? "GET", url.pathname);
      if (hit) {
        let body: unknown;
        if (req.method === "POST" || req.method === "PUT") {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const raw = Buffer.concat(chunks).toString("utf8");
          try {
            body = raw ? JSON.parse(raw) : {};
          } catch {
            return json(res, 400, { error: { code: "BAD_JSON", message: "request body is not valid JSON" } });
          }
        }
        await hit.route.handler({ req, res, params: hit.params, query: url.searchParams, body });
        // Streaming handlers (SSE) legitimately return with the response still
        // open — only flag a missing response if no headers ever went out.
        if (!res.writableEnded && !res.headersSent) json(res, 500, { error: { code: "NO_RESPONSE", message: "handler ended without responding" } });
        return;
      }
      if (req.method === "GET" && this.staticDir) {
        const rel = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
        const file = normalize(join(this.staticDir, rel));
        if (!file.startsWith(normalize(this.staticDir))) return json(res, 403, { error: { code: "FORBIDDEN", message: "path escape" } });
        try {
          const data = await readFile(file);
          res.writeHead(200, { "Content-Type": MIME[extname(file)] ?? "application/octet-stream", "Content-Length": data.length });
          res.end(data);
          return;
        } catch {
          /* fall through to 404 */
        }
      }
      json(res, 404, { error: { code: "NOT_FOUND", message: `${req.method} ${url.pathname}` } });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      try {
        if (!res.writableEnded && !res.headersSent) json(res, 500, { error: { code: "INTERNAL", message: msg } });
        else res.end();
      } catch {
        /* response already unusable — never let an HTTP error kill the process */
      }
    }
  }
}

/** Server-Sent Events endpoint helper: keeps the response open and offers send(). */
export function sse(res: http.ServerResponse): { send: (event: string, data: unknown) => void; close: () => void } {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "Access-Control-Allow-Origin": "*",
  });
  res.write(":ok\n\n");
  const ping = setInterval(() => res.write(":ping\n\n"), 15000);
  return {
    send: (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
    close: () => {
      clearInterval(ping);
      res.end();
    },
  };
}
