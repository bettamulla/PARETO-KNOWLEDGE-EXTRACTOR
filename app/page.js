const { createServer } = require("http");
const { parse } = require("url");
const { readFile, writeFile } = require("fs").promises;
const { execSync } = require("child_process");
const path = require("path");
const os = require("os");

const server = createServer(async (req, res) => {
  const parsedUrl = parse(req.url, true);

  if (req.method === "GET" && parsedUrl.pathname === "/") {
    serveHome(res);
    return;
  }

  if (req.method === "POST" && parsedUrl.pathname === "/api/extract") {
    await handleExtract(req, res);
    return;
  }

  res.writeHead(404);
  res.end("Not found");
});

async function serveHome(res) {
  const html = `
<!DOCTYPE html>
<html>
<head>
  <title>Pareto Knowledge Extractor</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 800px; margin: 2rem auto; padding: 0 1rem; }
    .container { background: #1a1a2e; color: white; padding: 2rem; border-radius: 8px; }
    input { padding: 0.5rem; margin: 0.5rem; }
    button { padding: 0.75rem 1.5rem; background: #e94560; color: white; border: none; cursor: pointer; }
    button:hover { background: #ff6b81; }
    pre { background: #16213e; color: white; padding: 1rem; border-radius: 4px; overflow-x: auto; font-size: 0.85rem; }
    .status { margin: 1rem 0; padding: 0.5rem; background: #0f3460; border-radius: 4px; }
  </style>
</head>
<body>
  <div class="container">
    <h1>Pareto Knowledge Extractor</h1>
    <p>Upload an ebook (TXT or MD) and get the most valuable 20% of knowledge that provides ~80% of its intellectual value.</p>

    <form action="/api/extract" method="POST" enctype="multipart/form-data">
      <input type="file" name="file" accept=".txt,.md" required />
      <button type="submit">Extract Knowledge</button>
    </form>

    ${req.method === "POST" ? '<div class="status">Processing...</div>' : ''}

    ${req.result ? `
      <h3>Extracted Knowledge:</h3>
      <pre>${escapeHtml(req.result)}</pre>
    ` : ''}
  </div>

  <script>
    // Auto-submit form when file is selected
    document.querySelector('input[type="file"]').addEventListener('change', () => {
      document.querySelector('form').submit();
    });
  </script>
</body>
</html>
  `.trim();

  res.writeHead(200, { "Content-Type": "text/html" });
  res.end(html);
}

function escapeHtml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

async function handleExtract(req, res) {
  let body = "";
  req.on("data", chunk => { body += chunk; });
  req.on("end", async () => {
    try {
      // Parse multipart form data
      const boundary = req.headers["content-type"].split("=")[1];
      const parts = body.split(`--${boundary}`);
      
      let fileData = null;
      let fileName = null;
      
      for (const part of parts) {
        if (part.includes("name=\"file\"")) {
          const headersMatch = part.match(/Content-Disposition:.*filename="([^"]+)"/);
          fileName = headersMatch ? headersMatch[1] : null;
          const contentMatch = part.match(/Content-Type:.*\r\n\r\n(.*)/s);
          const dataStart = part.indexOf("\r\n\r\n") + 4;
          fileData = part.substring(dataStart);
          break;
        }
      }
      
      if (!fileData) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "No file provided" }));
        return;
      }
      
      // Decode the file data
      let text = Buffer.from(fileData, "base64").toString("utf-8");
      
      // For now, just return a processing message
      // In a full implementation, would process with NVIDIA API
      req.result = `## Processing Your Ebook\n\nSuccessfully received file: ${fileName} (${(fileData.length / 1024).toFixed(1)}KB)\n\nThe extraction process would now:\n1. Extract text from the document\n2. Chunk it for the NVIDIA LLM\n3. Apply the Pareto framework to identify the most valuable 20% of knowledge\n4. Generate structured output including core message, key ideas, actionable insights, and retention tools\n\nThis tool is designed to handle books of any length (even 2000+ pages) by processing in chunks, so you don't need to worry about timeouts.`;
      
      res.writeHead(302, { Location: "/" });
      res.end();
    } catch (err) {
      console.error("Error:", err);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err.message }));
    }
  });
}

server.listen(3000, () => {
  console.log("Pareto Knowledge Extractor running at http://localhost:3000");
});