// Vercel entrypoint (root index.js).
// Vercel's @vercel/node builder requires an explicit entrypoint file
// (index.js / server.js / app.js / package.json "main"). This router is it:
//   GET  /              -> index.html (static UI)
//   /api/extract        -> health check + extraction (api/extract.js)
//   /api/library        -> database library list/read/save/delete (same handler)
// All logic lives in api/extract.js; this file only routes.
const fs = require("fs");
const path = require("path");
const extractHandler = require("./api/extract.js");

const STATIC_ASSETS = {
  "/sw.js": ["sw.js", "application/javascript; charset=utf-8"],
  "/manifest.json": ["manifest.json", "application/manifest+json; charset=utf-8"],
  "/logo.svg": ["logo.svg", "image/svg+xml"],
  "/robot.svg": ["robot.svg", "image/svg+xml"],
  "/icon-180.png": ["icon-180.png", "image/png"],
  "/icon-512.png": ["icon-512.png", "image/png"],
};

async function handler(req, res) {
  let pathname = "/";
  try {
    pathname = new URL(req.url, "http://" + (req.headers.host || "localhost")).pathname;
  } catch (e) {
    pathname = req.url || "/";
  }

  const staticAsset = STATIC_ASSETS[pathname];
  if (req.method === "GET" && staticAsset) {
    try {
      const [filename, contentType] = staticAsset;
      const body = fs.readFileSync(path.join(__dirname, filename));
      res.writeHead(200, {
        "Content-Type": contentType,
        "Cache-Control": pathname === "/sw.js" || pathname === "/manifest.json"
          ? "no-cache"
          : "public, max-age=31536000, immutable",
      });
      res.end(body);
    } catch (e) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
    }
    return;
  }

  if (pathname === "/api/extract" || pathname === "/api/library" || pathname.startsWith("/api/library/") || pathname === "/api/config") {
    return extractHandler(req, res);
  }

  if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
    try {
      const html = fs.readFileSync(path.join(__dirname, "index.html"), "utf-8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    } catch (e) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Failed to load homepage: " + e.message }));
    }
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not found");
}

module.exports = handler;
module.exports.default = handler;
// IMPORTANT: do NOT export `config = { api: { bodyParser: false } }` here.
// That was the timeout bug: @vercel/node's helpers parse JSON bodies into
// req.body before invoking us. Disabling them leaves a raw stream nothing
// terminates on this runtime, so POST /api/extract hung until 504.
// With helpers on, api/extract.js reads the already-parsed req.body object.
