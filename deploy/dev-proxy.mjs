/**
 * A stand-in for the Compose reverse proxy, for verifying the application
 * without a container runtime.
 *
 * It does what deploy/nginx.conf does and nothing more: serve the built
 * terminal, forward /api and /health to the exchange, and keep both on ONE
 * origin so the browser needs no CORS. It is not part of the deployment.
 */
import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";

const PORT = Number(process.argv[2] ?? 8081);
const API = process.argv[3] ?? "http://127.0.0.1:8080";
const ROOT = path.resolve(process.argv[4] ?? "frontend/dist");

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");

  if (url.pathname.startsWith("/api/") || url.pathname === "/health") {
    const target = new URL(url.pathname + url.search, API);
    const upstream = http.request(target, {
      method: req.method,
      headers: { ...req.headers, host: target.host },
    }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    upstream.on("error", (error) => {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({
        error: {
          category: "read-unavailable", code: "UPSTREAM_UNAVAILABLE",
          message: `the exchange could not be reached: ${error.message}`, retryable: true,
        },
      }));
    });
    req.pipe(upstream);
    return;
  }

  // Static, with an SPA fallback to index.html.
  let file = path.join(ROOT, url.pathname);
  if (!file.startsWith(ROOT)) { res.writeHead(403).end(); return; }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    file = path.join(ROOT, "index.html");
  }
  const type = TYPES[path.extname(file)] ?? "application/octet-stream";
  res.writeHead(200, {
    "content-type": type,
    "cache-control": path.extname(file) === ".html" ? "no-store" : "public, max-age=31536000",
  });
  fs.createReadStream(file).pipe(res);
});

server.listen(PORT, "127.0.0.1", () => {
  process.stdout.write(`${JSON.stringify({ proxy: `http://127.0.0.1:${PORT}`, api: API })}\n`);
});
