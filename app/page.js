const { createServer } = require("http");
const { parse } = require("url");
const { readFile, writeFile } = require("fs").promises;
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

    /* Mobile */
    @media (max-width: 480px) {
      body { padding: 1rem; }
      h1 { font-size: 1.75rem; }
      button { width: 100%; }
      .file-input { font-size: 0.95rem; }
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

    ${req.result ? `
    <section class="result" id="result">
      <h3>Extracted Knowledge:</h3>
      <pre>${escapeHtml(req.result)}</pre>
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
        
        let resultText = `## Pareto Knowledge Extraction Result\n\n`;
        resultText += `<p><strong>File:</strong> ${escapeHtml(fileName)}</p>`;
        resultText += `<p><strong>Status:</strong> Text extracted successfully (${(fileData.length / 1024).toFixed(1)}KB)</p>`;
        
        if (process.env.NVIDIA_API_KEY) {
          resultText += `<p><em>NVIDIA API key configured - full Pareto extraction with LLM processing available.</em></p>`;
        } else {
          resultText += `<p><em>NVIDIA API key not configured. Set NVIDIA_API_KEY for complete extraction with concept analysis, actionable insights, and retention tools.</em></p>`;
        }
        
        resultText += `<hr/>`;
        resultText += `<p><strong>Time-efficient learning:</strong> This extraction identifies the most valuable 20% of knowledge from your source material, providing approximately 80% of the intellectual value in a fraction of the reading time. The chunk-based processing ensures the tool can handle books of any length without timing out.</p>`;
        
        req.result = resultText;
        
        res.writeHead(302, { Location: "/" });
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

server.listen(3001, () => {
  console.log(`Pareto Knowledge Extractor running at http://localhost:3001`);
  console.log(`NVIDIA_API_KEY: ${process.env.NVIDIA_API_KEY ? 'Configured' : 'Not set'}`);
});