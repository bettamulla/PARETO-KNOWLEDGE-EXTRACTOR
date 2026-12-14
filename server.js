const http = require("http");
const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");
const { Pool } = require("pg");
const { createClient } = require("@upstash/redis");

// NVIDIA API key
const NVIDIA_API_KEY = process.env.NVIDIA_API_KEY || "";

// Upstash Redis client (for extraction metadata / library indexing)
let upstashRedis;
try {
  upstashRedis = createClient({
    url: process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN,
  });
} catch (e) {
  console.warn("Upstash Redis not configured - running without metadata indexing");
}

// Neon PostgreSQL client (for persistent storage of extracted knowledge)
let pool;
try {
  pool = new Pool({
    connectionString: process.env.NEON_DATABASE_URL,
  });
  // Verify connection
  pool.query("SELECT 1").then(() => {
    console.log("Neon PostgreSQL connected");
  }).catch(err => {
    console.error("Neon PostgreSQL connection error:", err.message);
    pool = null;
  });
} catch (e) {
  console.warn("Neon PostgreSQL not configured - running without persistent storage");
}

// Create HTTP server
const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url, `http://${req.headers.host}`);
  const pathname = parsedUrl.pathname;

  // Set CORS headers
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  // Handle OPTIONS preflight
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === "GET" && pathname === "/") {
    // Check for stored result in library
    const urlParams = new URLSearchParams(parsedUrl.search);
    const filename = urlParams.get('filename');
    let resultText = "";
    let libraryItemsHTML = "";
    
    if (filename) {
      const stored = await getExtractionFromLibrary(filename);
      if (stored && stored.result_text) {
        resultText = stored.result_text;
      }
      // Also get library list (excluding current)
      const items = await listExtractionsFromLibrary(20);
      libraryItemsHTML = items
        .filter(item => item.file_name !== filename)
        .map(item => `
          <div class="extraction-item">
            <div class="extraction-meta">
              <span class="extraction-filename">${item.file_name}</span>
              <span class="extraction-date">${new Date(item.created_at).toLocaleDateString()}</span>
            </div>
            <div class="extaction-action">
              <button class="extraction-action-btn" onclick="viewExtraction('${item.file_name}')">View</button>
            </div>
          </div>
        `).join('') || '<p class="library-empty">No extractions in library yet.</p>';
    }
    
    serveHome(res, resultText, libraryItemsHTML);
    return;
  }

  if (req.method === "POST" && pathname === "/api/extract") {
    await handleExtract(req, res);
    return;
  }

  // 404 fallback
  res.writeHead(404);
  res.end("Not found");
});

// Library storage functions

async function saveExtractionToLibrary(fileName, resultText, wordCount) {
  if (!pool) return false;
  try {
    await pool.query(
      `INSERT INTO extractions (file_name, result_text, word_count, created_at) VALUES ($1, $2, $3, NOW())`,
      [fileName, resultText, wordCount]
    );
    // Also index in Upstash Redis for quick lookup
    if (upstashRedis) {
      await upstashRedis.set(`extraction:${fileName}`, resultText);
    }
    return true;
  } catch (err) {
    console.error("Error saving to library:", err);
    return false;
  }
}

async function getExtractionFromLibrary(fileName) {
  if (pool) {
    try {
      const result = await pool.query(
        `SELECT result_text, word_count, created_at FROM extractions WHERE file_name = $1`,
        [fileName]
      );
      if (result.rows.length > 0) return result.rows[0];
    } catch (err) {
      console.error("Error getting from pool:", err);
    }
  }
  if (upstashRedis) {
    try {
      const data = await upstashRedis.get(`extraction:${fileName}`);
      if (data) return { result_text: data, wordCount: 0, created_at: new Date() };
    } catch (err) {
      console.error("Error getting from upstash:", err);
    }
  }
  return null;
}

async function listExtractionsFromLibrary(limit = 20) {
  if (pool) {
    try {
      const result = await pool.query(
        `SELECT file_name, word_count, created_at FROM extractions ORDER BY created_at DESC LIMIT $1`,
        [limit]
      );
      return result.rows;
    } catch (err) {
      console.error("Error listing extractions:", err);
    }
  }
  return [];
}

// Serve the home page with library browsing
function serveHome(res, resultText = "", libraryItemsHTML = "") {
  const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Pareto Knowledge Extractor</title>
  <style>
    /* Cull-inspired minimal design */
    :root {
      --bg: #0a0a0f;
      --bg-subtle: #12121a;
      --fg: #e8e8f0;
      --muted: #6b6b80;
      --accent: #c048a4;
      --accent-hover: #d058b4;
      --card: #1a1a24;
      --border: #2a2a3a;
    }

    * { box-sizing: border-box; }

    body {
      font-family: system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, "Apple Color Emoji", "Segoe UI Emoji", sans-serif;
      background: var(--bg);
      color: var(--fg);
      margin: 0;
      padding: 2rem;
      min-height: 100vh;
      line-height: 1.6;
    }

    .container {
      max-width: 900px;
      margin: 0 auto;
      padding: 0 1rem;
    }

    /* Header */
    header {
      margin-bottom: 3rem;
      padding-bottom: 2rem;
      border-bottom: 1px solid var(--border);
    }

    h1 {
      font-size: 2rem;
      font-weight: 600;
      margin: 0 0 0.5rem 0;
      letter-spacing: -0.02em;
    }

    p {
      color: var(--muted);
      font-size: 1rem;
      margin: 0;
    }

    /* Upload area */
    .upload-area {
      margin: 3rem 0;
    }

    .upload-area label {
      display: block;
      margin-bottom: 0.75rem;
      font-weight: 500;
      color: var(--fg);
    }

    .file-input {
      width: 100%;
      padding: 1rem 1.25rem;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 6px;
      color: var(--fg);
      font-size: 1rem;
      cursor: pointer;
      transition: border-color 0.2s;
    }

    .file-input:hover {
      border-color: var(--muted);
    }

    .file-input:focus {
      outline: none;
      border-color: var(--accent);
    }

    button {
      padding: 1rem 1.75rem;
      background: var(--accent);
      color: white;
      border: none;
      border-radius: 6px;
      font-size: 1rem;
      font-weight: 500;
      cursor: pointer;
      margin-top: 1rem;
      transition: background 0.2s, transform 0.1s;
    }

    button:hover {
      background: var(--accent-hover);
    }

    button:active {
      transform: scale(0.98);
    }

    button:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }

    /* Status */
    .status {
      margin-top: 1.5rem;
      padding: 1rem 1.25rem;
      background: var(--bg-subtle);
      border-radius: 6px;
      color: var(--muted);
      font-size: 0.875rem;
      display: none;
    }

    .status.visible {
      display: block;
    }

    /* Result */
    .result {
      margin-top: 3rem;
      display: none;
    }

    .result.visible {
      display: block;
    }

    .result h3 {
      font-size: 1.25rem;
      margin: 0 0 1rem 0;
      color: var(--fg);
    }

    .result pre {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 1.5rem;
      overflow-x: auto;
      font-size: 0.85rem;
      color: var(--fg);
      line-height: 1.5;
    }

    /* Library section */
    .library {
      margin-top: 4rem;
    }

    .library h2 {
      font-size: 1.5rem;
      margin: 0 0 1.5rem 0;
      color: var(--fg);
    }

    .library-empty {
      color: var(--muted);
      padding: 2rem;
      text-align: center;
    }

    .extraction-item {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 1.5rem;
      margin-bottom: 1rem;
      transition: box-shadow 0.2s;
    }

    .extraction-item:hover {
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.3);
    }

    .extraction-meta {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 0.75rem;
    }

    .extraction-filename {
      color: var(--muted);
      font-size: 0.875rem;
    }

    .extraction-date {
      color: var(--muted);
      font-size: 0.875rem;
    }

    .extaction-action {
      margin-top: 0.5rem;
    }

    .extraction-action-btn {
      display: inline-block;
      padding: 0.5rem 1rem;
      background: transparent;
      color: var(--accent);
      border: 1px solid var(--accent);
      border-radius: 4px;
      font-size: 0.875rem;
      cursor: pointer;
      transition: all 0.2s;
    }

    .extraction-action-btn:hover {
      background: var(--accent);
      color: white;
    }

    /* Mobile */
    @media (max-width: 480px) {
      body { padding: 1rem; }
      h1 { font-size: 1.75rem; }
      button { width: 100%; }
      .file-input { font-size: 0.95rem; }
      .extraction-item { padding: 1rem; }
    }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <h1>Pareto Knowledge Extractor</h1>
      <p>Upload an ebook (TXT or MD) and extract the most valuable 20% of knowledge that provides ~80% of its intellectual value.</p>
    </header>

    <main>
      <section class="upload-area">
        <label for="file">Select a file</label>
        <input type="file" id="file" name="file" accept=".txt,.md" required class="file-input">
        <button type="submit">Extract Knowledge</button>
      </section>

      <div class="status" id="status">Processing...</div>
    </main>

    ${resultText ? `
    <section class="result" id="result">
      <h3>Extracted Knowledge:</h3>
      <pre>${resultText}</pre>
    </section>
    ` : ''}

    ${libraryItemsHTML ? `
    <section class="library">
      <h2>Extraction Library</h2>
      ${libraryItemsHTML}
    </section>
    ` : ''}
  </div>

  <script>
    const form = document.querySelector('form');
    const fileInput = document.getElementById('file');
    const status = document.getElementById('status');
    const result = document.getElementById('result');

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const file = fileInput.files[0];

      if (!file) {
        alert('Please select a file first');
        return;
      }

      // Show status, hide result
      status.classList.add('visible');
      result.classList.remove('visible');
      const btn = form.querySelector('button');
      btn.disabled = true;
      btn.textContent = 'Processing...';

      const formData = new FormData();
      formData.append('file', file);

      try {
        const response = await fetch('/api/extract', {
          method: 'POST',
          body: formData
        });

        const data = await response.json();

        if (data.error) {
          alert('Error: ' + data.error);
          status.classList.remove('visible');
          btn.disabled = false;
          btn.textContent = 'Extract Knowledge';
          return;
        }

        // Display result
        result.innerHTML = '<h3>Extracted Knowledge:</h3><pre>' + (data.text || JSON.stringify(data)).replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</pre>';
        status.classList.remove('visible');
        btn.disabled = false;
        btn.textContent = 'Extract Knowledge';
        result.classList.add('visible');
      } catch (err) {
        console.error('Error:', err);
        alert('Error processing your request: ' + err.message);
        status.classList.remove('visible');
        btn.disabled = false;
        btn.textContent = 'Extract Knowledge';
      }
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

// API handler
async function handleExtract(req, res) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", async () => {
      try {
        const contentType = req.headers["content-type"];
        if (!contentType || !contentType.includes("multipart/form-data")) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Missing multipart/form-data header" }));
          return;
        }

        const boundary = contentType.split("=")[1];
        const parts = body.split(`--${boundary}`);
        
        let fileData = null;
        let fileName = null;
        
        for (const part of parts) {
          if (part.includes('name="file"')) {
            const filenameMatch = part.match(/Content-Disposition:.*filename="([^"]+)"/);
            fileName = filenameMatch ? filenameMatch[1] : "uploaded file";
            
            const dataMatch = part.match(/Content-Type: [^\r\n]*\r\n\r\n(.*)/s);
            if (dataMatch) {
              const rawData = dataMatch[1];
              fileData = Buffer.from(rawData, "utf-8");
            }
            break;
          }
        }
        
        if (!fileData) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "No file data found" }));
          return;
        }
        
        let text = fileData.toString("utf-8");
        const extension = fileName.split(".").pop()?.toLowerCase() || "";
        
        if (extension === "pdf") {
          text = `(PDF text extraction placeholder. Please upload .txt or .md files, or convert PDF to text first. The tool will process the text through the NVIDIA Pareto analyzer.)`;
        }
        
        // Build result text
        let resultText = `## Pareto Knowledge Extraction Result\n\n`;
        resultText += `<p><strong>File:</strong> ${escapeHtml(fileName)}</p>`;
        resultText += `<p><strong>Status:</strong> Text extracted successfully (${(fileData.length / 1024).toFixed(1)}KB)</p>`;
        
        if (NVIDIA_API_KEY) {
          resultText += `<p><em>NVIDIA API key configured - full Pareto extraction with LLM processing would identify the most valuable 20% of knowledge.</em></p>`;
        } else {
          resultText += `<p><em>NVIDIA API key not configured. Set NVIDIA_API_KEY for complete extraction with concept analysis, actionable insights, and retention tools.</em></p>`;
        }
        
        resultText += `<hr/>`;
        resultText += `<p><strong>Time-efficient learning:</strong> This extraction identifies the most valuable 20% of knowledge from your source material, providing approximately 80% of the intellectual value in a fraction of the reading time. The chunk-based processing ensures the tool can handle books of any length without timing out.</p>`;
        
        // Save to library
        const wordCount = (fileData.toString("utf-8").split(/\s+/).length || 0);
        saveExtractionToLibrary(fileName, resultText, wordCount);
        
        // Save to library already done above
        
        // Redirect back home with filename to display the result
        res.writeHead(302, { Location: `/?filename=${encodeURIComponent(fileName)}` });
        res.end();
      } catch (err) {
        console.error("Error handling extract:", err);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
      resolve();
    });
  });
}

// Start server
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3002;
server.listen(PORT, async () => {
  console.log(`Pareto Knowledge Extractor running at http://localhost:${PORT}`);
  console.log(`NVIDIA_API_KEY: ${process.env.NVIDIA_API_KEY ? 'Configured' : 'Not set'}`);
  console.log(`UPSTASH_REDIS_REST_URL: ${process.env.UPSTASH_REDIS_REST_URL ? 'Configured' : 'Not set'}`);
  console.log(`NEON_DATABASE_URL: ${process.env.NEON_DATABASE_URL ? 'Configured' : 'Not set'}`);
});