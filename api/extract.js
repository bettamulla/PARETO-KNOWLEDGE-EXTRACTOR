// Vercel serverless function for /api/extract
// Handles multipart file upload, genre detection, and NVIDIA LLM extraction

const { detectGenre, buildSystemPrompt, processChunkWithNVIDIA, consolidateResults, extractTextFromEPUB } = require("../server.js");

// Read request body as a buffer
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

module.exports = async function handler(req, res) {
  // Set CORS headers
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }

  // Serve the HTML homepage on GET
  if (req.method === "GET") {
    res.setHeader("Content-Type", "text/html");
    res.status(200).send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Pareto Knowledge Extractor</title>
<style>
:root{--bg:#0a0a0f;--bg-subtle:#12121a;--fg:#e8e8f0;--muted:#6b6b80;--accent:#c048a4;--accent-hover:#d058b4;--card:#1a1a24;--border:#2a2a3a}
*{box-sizing:border-box}body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--fg);margin:0;padding:2rem;min-height:100vh;line-height:1.6}.container{max-width:900px;margin:0 auto;padding:0 1rem}header{margin-bottom:3rem;padding-bottom:2rem;border-bottom:1px solid var(--border)}h1{font-size:2rem;font-weight:600;margin:0 0 0.5rem;letter-spacing:-0.02em}p{color:var(--muted);font-size:1rem;margin:0}.upload-area{margin:3rem 0}.upload-area label{display:block;margin-bottom:0.75rem;font-weight:500;color:var(--fg)}.file-input{width:100%;padding:1rem 1.25rem;background:var(--card);border:1px solid var(--border);border-radius:6px;color:var(--fg);font-size:1rem;cursor:pointer}.button{padding:1rem 1.75rem;background:var(--accent);color:white;border:none;border-radius:6px;font-size:1rem;font-weight:500;cursor:pointer;margin-top:1rem;transition:background 0.2s}.button:hover{background:var(--accent-hover)}.button:disabled{opacity:0.5;cursor:not-allowed}.status{margin-top:1.5rem;padding:1rem 1.25rem;background:var(--bg-subtle);border-radius:6px;color:var(--muted);font-size:0.875rem;display:none}.status.visible{display:block}.result{margin-top:3rem;display:none}.result.visible{display:block}.result h3{font-size:1.25rem;margin:0 0 1rem;color:var(--fg)}.result pre{background:var(--card);border:1px solid var(--border);border-radius:6px;padding:1.5rem;overflow-x:auto;font-size:0.85rem;color:var(--fg);line-height:1.5}
@media(max-width:480px){body{padding:1rem}h1{font-size:1.75rem}.button{width:100%}.file-input{font-size:0.95rem}}
</style></head>
<body><div class="container"><header><h1>Pareto Knowledge Extractor</h1><p>Upload an ebook (TXT or MD) and extract the most valuable 20% of knowledge that provides ~80% of its intellectual value.</p></header>
<main><form id="upload-form"><section class="upload-area"><label for="file">Select a file</label><input type="file" id="file" name="file" accept=".txt,.md,.epub" required class="file-input"><button type="submit" class="button">Extract Knowledge</button></section></form><div class="status" id="status">Processing...</div></main>
<section class="result" id="result"><h3>Extracted Knowledge:</h3><pre id="result-text"></pre></section>
<script>
const form=document.getElementById('upload-form');const fileInput=document.getElementById('file');const status=document.getElementById('status');const result=document.getElementById('result');const resultText=document.getElementById('result-text');
form.addEventListener('submit',async(e)=>{e.preventDefault();const file=fileInput.files[0];if(!file){alert('Please select a file first');return};status.classList.add('visible');result.classList.remove('visible');const btn=form.querySelector('button');btn.disabled=true;btn.textContent='Processing...';const formData=new FormData();formData.append('file',file);try{const response=await fetch('/api/extract',{method:'POST',body:formData});const data=await response.json();if(data.error){alert('Error: '+data.error);status.classList.remove('visible');btn.disabled=false;btn.textContent='Extract Knowledge';return}resultText.textContent=data.text;status.classList.remove('visible');btn.disabled=false;btn.textContent='Extract Knowledge';result.classList.add('visible')}catch(err){console.error('Error:',err);alert('Error processing your request: '+err.message);status.classList.remove('visible');btn.disabled=false;btn.textContent='Extract Knowledge'}});
</script></body></html>`);
    return;
  }

  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  try {
    const body = await readBody(req);
    const contentType = req.headers["content-type"] || "";

    if (!contentType.includes("multipart/form-data")) {
      res.status(400).json({ error: "Missing multipart/form-data header" });
      return;
    }

    const boundary = contentType.split("boundary=")[1];
    if (!boundary) {
      res.status(400).json({ error: "Missing boundary" });
      return;
    }

    // Convert Buffer to string for multipart parsing (boundaries are ASCII)
    const bodyStr = body.toString("utf-8");
    const parts = bodyStr.split(`--${boundary}`);

    let fileDataStr = null;
    let fileDataBuf = null;
    let fileName = null;

    for (const part of parts) {
      if (part.includes('name="file"')) {
        const filenameMatch = part.match(/Content-Disposition:.*filename="([^"]+)"/);
        fileName = filenameMatch ? filenameMatch[1] : "uploaded file";

        const dataMatch = part.match(/Content-Type: [^\r\n]*\r\n\r\n([\s\S]*)/);
        if (dataMatch) {
          let rawData = dataMatch[1].replace(/\r?\n--+$/, '').replace(/\r?\n$/, '');
          fileDataStr = rawData;

          // Find the data section in the original buffer for binary-safe EPUB
          const contentTypeLine = part.match(/Content-Type: [^\r\n]*/)[0];
          const mimeType = contentTypeLine.split(': ')[1];
          const marker = Buffer.from(`Content-Type: ${mimeType}\r\n\r\n`);
          const bufStart = body.indexOf(marker);
          if (bufStart !== -1) {
            const dataStart = bufStart + marker.length;
            const nextBoundary = body.indexOf(Buffer.from(`--${boundary}`), dataStart);
            const dataEnd = nextBoundary !== -1 ? nextBoundary : body.length;
            let trimEnd = dataEnd;
            while (trimEnd > dataStart && (body[trimEnd - 1] === 0x0D || body[trimEnd - 1] === 0x0A)) {
              trimEnd--;
            }
            fileDataBuf = body.slice(dataStart, trimEnd);
          } else {
            fileDataBuf = Buffer.from(rawData, "utf-8");
          }
        }
        break;
      }
    }

    if (!fileDataStr && !fileDataBuf) {
      res.status(400).json({ error: "No file data found" });
      return;
    }

    const extension = fileName.split(".").pop()?.toLowerCase() || "";
    let text;

    if (extension === "pdf") {
      text = `(PDF text extraction placeholder. Please upload .txt or .md files, or convert PDF to text first.)`;
    } else if (extension === "epub") {
      text = await extractTextFromEPUB(fileDataBuf);
    } else {
      text = fileDataStr;
    }

    // ---- Genre detection ----
    const genreInfo = detectGenre(text);

    // ---- Build system prompt ----
    const systemPrompt = buildSystemPrompt(genreInfo);

    // ---- Chunk text ----
    const words = text.split(/\s+/);
    const chunkSize = 2500;
    const overlap = 200;
    const chunks = [];
    for (let i = 0; i < words.length; i += chunkSize - overlap) {
      chunks.push(words.slice(i, i + chunkSize).join(" "));
    }

    // ---- Process chunks with NVIDIA LLM ----
    const chunkResults = [];
    for (let i = 0; i < chunks.length; i++) {
      const result = await processChunkWithNVIDIA(chunks[i], i, chunks.length, systemPrompt);
      chunkResults.push(result);
    }

    // ---- Consolidate results ----
    const resultText = consolidateResults(chunkResults, genreInfo);

    const wordCount = text.split(/\s+/).length || 0;

    res.status(200).json({
      text: resultText,
      wordCount,
      genre: genreInfo.genre,
      fileName,
    });
  } catch (err) {
    console.error("Error handling extract:", err);
    res.status(500).json({ error: err.message || "Internal server error" });
  }
};
