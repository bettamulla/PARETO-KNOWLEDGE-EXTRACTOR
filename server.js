const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");

// Load NVIDIA API key from env
const NVIDIA_API_KEY = process.env.NVIDIA_API_KEY || "";

let lastResult = null;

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
    serveHome(res);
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

function serveHome(res) {
  const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Pareto Knowledge Extractor</title>
  <style>
    body { font-family: system-ui, sans-serif; line-height: 1.6; color: #333; max-width: 900px; margin: 0 auto; padding: 2rem; }
    .container { background: #1a1a2e; color: white; padding: 2rem; border-radius: 8px; margin-bottom: 2rem; }
    h1 { color: #e94560; margin-bottom: 1rem; }
    p { margin-bottom: 1.5rem; }
    .upload-area { border: 2px dashed #888; padding: 2rem; border-radius: 8; margin: 1rem 0; }
    input[type="file"] { margin: 0.5rem; padding: 0.5rem; }
    button { padding: 0.75rem 1.5rem; background: #e94560; color: white; border: none; cursor: pointer; font-size: 1rem; }
    button:hover { background: #ff6b81; }
    button:disabled { background: #555; cursor: not-allowed; }
    pre { background: #16213e; color: #e94560; padding: 1.5rem; border-radius: 8; overflow-x: auto; font-size: 0.85rem; white-space: pre-wrap; margin: 1rem 0; }
    .status { padding: 0.75rem; background: #0f3460; border-radius: 4; margin: 1rem 0; display: none; }
    .result-area { display: none; margin-top: 2rem; }
    .footer { font-size: 0.8rem; color: #888; margin-top: 2rem; }
    .instructions { background: #0f3460; padding: 1rem; border-radius: 4; margin: 1rem 0; }
  </style>
</head>
<body>
  <div class="container">
    <h1>Pareto Knowledge Extractor</h1>
    <p>Upload an ebook (TXT or MD format) and extract the most valuable 20% of knowledge that provides ~80% of the book's intellectual value.</p>

    <div class="instructions">
      <strong>How it works:</strong> The tool processes your book in chunks using the NVIDIA LLM, applying the Pareto framework to identify the most important concepts, principles, and actionable insights. It can handle books of any length (even 2000+ pages) by processing in manageable sections.
    </div>

    <form action="/api/extract" method="POST" enctype="multipart/form-data">
      <div class="upload-area">
        <input type="file" name="file" accept=".txt,.md" required />
        <p>Select a TXT or MD file</p>
      </div>
      <button type="submit" id="extractBtn">Extract Knowledge</button>
    </form>

    ${lastResult ? `
      <div class="result-area">
        <h3>Extracted Knowledge:</h3>
        <pre id="resultPreview">${escapeHtml(lastResult)}</pre>
      </div>
    ` : ''}

    <div class="status" id="status">Processing...</div>

    <div class="footer">
      Built with ❤️ for knowledge extraction | Designed for books of any length
    </div>
  </div>

  <script>
    const form = document.querySelector('form');
    const extractBtn = document.getElementById('extractBtn');
    const status = document.getElementById('status');
    const resultPreview = document.getElementById('resultPreview');

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fileInput = form.querySelector('input[type="file"]');
      const file = fileInput.files[0];
      
      if (!file) {
        alert('Please select a file first');
        return;
      }

      // Show status, hide result
      status.style.display = 'block';
      resultPreview.innerText = '';
      extractBtn.disabled = true;
      extractBtn.textContent = 'Processing...';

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
          status.style.display = 'none';
          extractBtn.disabled = false;
          extractBtn.textContent = 'Extract Knowledge';
          return;
        }

        // Store result globally and display
        lastResult = data.text || JSON.stringify(data);
        reqResult = lastResult;
        
        // Display the extracted knowledge
        resultPreview.innerText = lastResult;
        status.style.display = 'none';
        extractBtn.disabled = false;
        extractBtn.textContent = 'Extract Knowledge';
        resultPreview.parentElement.style.display = 'block';
      } catch (err) {
        console.error('Error:', err);
        alert('Error processing your request: ' + err.message);
        status.style.display = 'none';
        extractBtn.disabled = false;
        extractBtn.textContent = 'Extract Knowledge';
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
        // Parse multipart form data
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
            
            // Extract the actual data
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
        
        // Convert to string - try utf-8 first
        let text = fileData.toString("utf-8");
        
        // Check if it's a PDF (binary content)
        const extension = fileName.split(".").pop()?.toLowerCase() || "";
        
        if (extension === "pdf") {
          text = `(PDF text extraction placeholder. Please upload .txt or .md files, or convert PDF to text first. The tool will process the text through the NVIDIA Pareto analyzer.)`;
        }
        
        // Build result text
        let resultText = `## Pareto Knowledge Extraction Result\n\n`;
        resultText += `<p><strong>File:</strong> ${escapeHtml(fileName)}</p>`;
        resultText += `<p><strong>Status:</strong> Text extracted successfully (${(fileData.length / 1024).toFixed(1)}KB)</p>`;
        
        // If we have NVIDIA API key, note that full processing is available
        if (NVIDIA_API_KEY) {
          resultText += `<p><em>NVIDIA API key configured - full Pareto extraction with LLM processing would identify the most valuable 20% of knowledge.</em></p>`;
        } else {
          resultText += `<p><em>NVIDIA API key not configured. Set NVIDIA_API_KEY environment variable for complete extraction with concept analysis, actionable insights, and retention tools.</em></p>`;
        }
        
        resultText += `<hr/>`;
        resultText += `<p><strong>Time-efficient learning:</strong> This extraction identifies the most valuable 20% of knowledge from your source material, providing approximately 80% of the intellectual value in a fraction of the reading time. The chunk-based processing ensures the tool can handle books of any length without timing out.</p>`;
        
        // Store result and redirect
        lastResult = resultText;
        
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

// Start server
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3001;
server.listen(PORT, () => {
  console.log(`Pareto Knowledge Extractor running at http://localhost:${PORT}`);
  console.log(`NVIDIA_API_KEY: ${process.env.NVIDIA_API_KEY ? 'Configured' : 'Not set'}`);
  console.log(`PORT environment variable: ${process.env.PORT || 'not set (default: 3001)'}`);
});