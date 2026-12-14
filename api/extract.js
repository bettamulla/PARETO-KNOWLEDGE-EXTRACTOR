// Vercel serverless function: POST /api/extract
// Thin wrapper — all logic lives in server.js's handleExtract so local
// (`node server.js`) and Vercel deployment run the exact same code path.
module.exports = require("../server.js").handleExtract;
