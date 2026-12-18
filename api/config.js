// Public Supabase Auth config mount: GET /api/config
// Delegates to the shared handler in api/extract.js (pathname branch).
module.exports = require("./extract.js");
module.exports.default = module.exports;
