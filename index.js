// Vercel entrypoint (root index.js).
// Vercel's @vercel/node builder requires an explicit entrypoint file
// (index.js / server.js / app.js / package.json "main"). This router is it:
//   GET  /            -> index.html (static UI)
//   GET  /api/extract -> health check (in api/extract.js)
//   POST /api/extract -> extraction (in api/extract.js)
// All logic lives in api/extract.js; this file only routes.
const fs = require("fs");
const path = require("path");
const extractHandler = require("./api/extract.js");

async function handler(req, res) {
  let pathname = "/";
  try {
    pathname = new URL(req.url, "http://" + (req.headers.host || "localhost")).pathname;
  } catch (e) {
    pathname = req.url || "/";
  }

  if (pathname === "/api/extract") {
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
// Keep the request stream untouched by platform body parsing so both the
// JSON path and the Busboy multipart fallback in api/extract.js work.
module.exports.config = { api: { bodyParser: false } };
