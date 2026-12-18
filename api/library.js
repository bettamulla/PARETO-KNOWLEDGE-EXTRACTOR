// Library endpoint mount: GET/POST/DELETE /api/library
// All logic lives in api/extract.js (handleLibrary); this file only gives
// Vercel filesystem routing a /api/library target. index.js also forwards
// /api/library here for the catch-all router path — both are safe because
// the handler branches on pathname.
module.exports = require("./extract.js");
module.exports.default = module.exports;
