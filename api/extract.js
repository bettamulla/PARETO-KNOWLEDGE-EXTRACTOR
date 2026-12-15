// Vercel serverless function: POST /api/extract
// Imports handleExtract from server.js with safe fallback if import fails

let handler;
try {
  const mod = require("../server.js");
  handler = mod.handleExtract;
  if (!handler || typeof handler !== "function") {
    throw new Error("server.js does not export handleExtract");
  }
} catch (e) {
  console.error("Failed to load server module:", e);
  handler = async (req, res) => {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      error: "Server initialization failed",
      detail: e.message,
      stack: e.stack,
    }));
  };
}

module.exports = handler;
