// Self-contained Vercel serverless function: POST /api/extract
// No imports of server.js — everything inline so we can see exactly where it fails

const Busboy = require("busboy");
const JSZip = require("jszip");

function send(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// Manual multipart parser for when the platform (Vercel @vercel/node) has
// already consumed the request stream into req.body as a Buffer.
function parseMultipartBuffer(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType || "");
  if (!m) throw httpError(400, "No multipart boundary in Content-Type: " + contentType);
  const boundary = Buffer.from("--" + (m[1] || m[2]).trim());
  let start = buf.indexOf(boundary);
  while (start !== -1) {
    const segStart = start + boundary.length;
    const next = buf.indexOf(boundary, segStart);
    const segEnd = next === -1 ? buf.length : next;
    const seg = buf.subarray(segStart, segEnd);
    const headerEnd = seg.indexOf("\r\n\r\n");
    if (headerEnd !== -1) {
      const headers = seg.subarray(0, headerEnd).toString("utf-8");
      if (/name="file"/.test(headers)) {
        const nameMatch = /filename="([^"]+)"/.exec(headers);
        let dataEnd = seg.length;
        // strip trailing CRLF that precedes the next boundary
        if (seg[dataEnd - 1] === 0x0a) dataEnd--;
        if (seg[dataEnd - 1] === 0x0d) dataEnd--;
        return {
          name: nameMatch ? nameMatch[1] : "uploaded file",
          data: Buffer.from(seg.subarray(headerEnd + 4, dataEnd)),
        };
      }
    }
    if (next === -1) break;
    start = next;
  }
  throw httpError(400, "No file part found in multipart body");
}

async function readUpload(req) {
  const contentType = req.headers["content-type"] || "";
  // Platform pre-read the body (common on Vercel): parse the Buffer directly.
  if (Buffer.isBuffer(req.body) && req.body.length) {
    return parseMultipartBuffer(req.body, contentType);
  }
  return new Promise((resolve, reject) => {
    let bb;
    try {
      bb = Busboy({
        headers: req.headers,
        defParamCharset: "utf8",
        limits: { files: 1, fileSize: 10 * 1024 * 1024 }, // 10MB limit
      });
    } catch (err) {
      reject(new Error("Busboy init failed: " + err.message + " | content-type=" + contentType));
      return;
    }

    let file = null;
    let tooBig = false;

    bb.on("file", (field, stream, info) => {
      if (field !== "file") {
        stream.resume();
        return;
      }
      const parts = [];
      stream.on("data", (d) => parts.push(d));
      stream.on("limit", () => {
        tooBig = true;
      });
      stream.on("end", () => {
        file = {
          name: info.filename || "uploaded file",
          data: Buffer.concat(parts),
        };
      });
    });

    bb.on("error", (err) => {
      reject(new Error("Upload parse error: " + err.message));
    });

    bb.on("close", () => {
      if (tooBig) {
        reject(httpError(413, "File too large (max 10MB)"));
      } else if (!file) {
        // Stream produced nothing — platform may have pre-read into req.body.
        if (Buffer.isBuffer(req.body) && req.body.length) {
          try {
            resolve(parseMultipartBuffer(req.body, contentType));
            return;
          } catch (e) {
            reject(e);
            return;
          }
        }
        reject(httpError(400, "No file uploaded. content-type=" + (contentType || "(none)") + " bodyType=" + (req.body ? typeof req.body : "undefined")));
      } else {
        resolve(file);
      }
    });

    req.pipe(bb);
  });
}

function stripHtml(html) {
  if (!html) return "";
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractEpubText(epubBuffer) {
  return new Promise((resolve, reject) => {
    try {
      JSZip.loadAsync(epubBuffer).then((zip) => {
        const htmlFiles = [];
        zip.forEach((relativePath, zipEntry) => {
          if (!zipEntry.dir && (relativePath.endsWith(".html") || relativePath.endsWith(".xhtml"))) {
            htmlFiles.push(relativePath);
          }
        });

        if (htmlFiles.length === 0) {
          reject(httpError(422, "No HTML content found in EPUB"));
          return;
        }

        const promises = htmlFiles.map((path) => zip.file(path).async("text"));
        Promise.all(promises).then((texts) => {
          const allText = texts.map(stripHtml).filter((t) => t.length > 0).join("\n\n");
          if (allText.length < 50) {
            reject(httpError(422, "EPUB text too short — may be image-based"));
            return;
          }
          resolve(allText);
        }).catch((err) => {
          reject(new Error("EPUB read error: " + err.message));
        });
      }).catch((err) => {
        reject(new Error("EPUB zip error: " + err.message));
      });
    } catch (err) {
      reject(new Error("EPUB parse error: " + err.message));
    }
  });
}

function chunkText(text, size = 2500, overlap = 200) {
  const words = text.split(/\s+/);
  const chunks = [];
  for (let i = 0; i < words.length; i += size - overlap) {
    chunks.push(words.slice(i, i + size).join(" "));
    if (i + size >= words.length) break;
  }
  return chunks;
}

async function callNvidia(systemPrompt, chunkText, label) {
  const apiKey = process.env.NVIDIA_API_KEY;
  if (!apiKey) {
    throw httpError(500, "NVIDIA_API_KEY not set in Vercel environment variables");
  }

  try {
    const response = await fetch("https://integrate.api.nvidia.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + apiKey,
      },
      body: JSON.stringify({
        // Configurable so a model retirement is a dashboard env change, not a redeploy.
        // Retired (410 Gone): nvidia/llama-3.1-nemotron-70b-instruct (EOL 2026-11-15),
        // meta/llama-3.3-70b-instruct (EOL 2026-08-26). Default below verified live 2026-12-15
        // (dummy-key probe returns 401 auth, not 410). Alternative live model:
        // nvidia/nemotron-3-ultra-550b-a55b (much slower).
        model: process.env.NVIDIA_MODEL || "z-ai/glm-5.3-flash",
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: "Process this chunk (" + label + ") from an ebook.\n\nCHUNK:\n" + chunkText },
        ],
        temperature: 0.3,
        max_tokens: 1500,
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      throw httpError(500, "NVIDIA API error " + response.status + ": " + errText.substring(0, 200));
    }

    const data = await response.json();
    return data.choices[0]?.message?.content || "(No response from NVIDIA API)";
  } catch (err) {
    if (err.status) throw err;
    throw new Error("NVIDIA call failed: " + err.message);
  }
}

function detectGenre(text) {
  const lower = text.toLowerCase();
  const dialogueCount = (text.match(/"/g) || []).length;
  const wordCount = text.split(/\s+/).length || 1;
  const dialogueRatio = dialogueCount / wordCount;
  const fictionNames = (text.match(/[A-Z][a-z]+ [A-Z][a-z]+/g) || []).length;

  let isFiction = dialogueRatio > 0.08 && fictionNames > 5;
  let genre = "non-fiction";
  let subtype = "business|self-help";

  if (lower.includes("chapter") || lower.includes("act")) {
    if (lower.includes("sakura") || lower.includes("devil fruit") || lower.includes("quincy")) {
      genre = "manga";
      subtype = "comic";
    } else if (isFiction) {
      genre = "fiction";
      subtype = "novel";
    }
  } else if (isFiction) {
    genre = "fiction";
    subtype = "novel";
  } else {
    genre = "non-fiction";
    subtype = "business|self-help";
    if (lower.includes("century") || lower.includes("era") || lower.includes("ancient")) {
      subtype = "history|memoir";
    }
  }

  return { genre, subtype, isFiction, isNonFiction: genre === "non-fiction" };
}

function buildSystemPrompt(gi) {
  if (!gi.isFiction) {
    if (gi.subtype === "history|memoir") {
      return `ROLE: KNOWLEDGE EXTRACTOR — NON-FICTION (HISTORY / MEMOIR)
Extract the most valuable 20% of knowledge from this history/memoir ebook.

1. CORE NARRATIVE: What is this about? Who are the main figures? What period does it cover?
2. KEY MOMENTS: What pivotal events happened? Why did they matter?
3. THEMES: What big ideas run through the work?
4. TAKEAWAYS: 5-8 memorable concepts or facts.
5. CONTEXT: Why does this matter today?

Write like a friend telling you over dinner. Include page/chapter references where possible.`;
    }
    return `ROLE: KNOWLEDGE EXTRACTOR — NON-FICTION (BUSINESS / SELF-HELP)
Extract the most valuable 20% of knowledge from this ebook.

1. CORE MESSAGE: What is the central thesis?
2. VITAL 20%: The 10-20 most important ideas and principles.
3. ACTIONABLE: What should the reader implement? What should they stop doing?
4. INSIGHTS: Counterintuitive discoveries and mental models.
5. DISTILLATION: The 5 things to remember, 3 things to implement, 1 big idea.

Write like a friend teaching you. Be practical and concrete.`;
  }

  if (gi.isFiction) {
    return `ROLE: FICTION KNOWLEDGE EXTRACTOR
Extract the most valuable 20% of this fiction ebook.

1. CORE NARRATIVE: What is this story about? Protagonist, conflict, setting.
2. KEY PLOT BEATS: Inciting incident, turning point, climax, resolution.
3. CHARACTERS: Who are the main characters and how do they change?
4. THEMES: What ideas does the story explore?
5. WHAT STAYS WITH YOU: Most memorable moments and emotional beats.

Write like a friend who just finished the book and is recommending it.`;
  }

  if (gi.genre === "manga") {
    return `ROLE: MANGA / COMICS KNOWLEDGE EXTRACTOR
Extract the most valuable 20% of this manga/comic.

1. CORE STORY: What is this about? Protagonist's goal and stakes.
2. STORY ARCS: Major arcs and turning points.
3. CHARACTERS: Main characters and their development.
4. WORLD: Power systems, factions, rules of the world.
5. MEMORABLE MOMENTS: Key fights, deaths, revelations.

Write like a friend who just finished the manga and is hyping you up.`;
  }

  return `ROLE: KNOWLEDGE EXTRACTOR
Extract the most valuable 20% from this ebook.

1. What is this about?
2. What are the most important ideas?
3. What should the reader remember?

Write like a friend recommending the book.`;
}

function consolidateResults(results, gi) {
  let combined = results.join("\n\n");
  if (!combined.includes("PASSIONATE FRIEND")) {
    combined = "\n\n## PASSIONATE FRIEND TONE\nWrite like a friend who just finished the book:\n- Here's what this is about\n- Here's what actually happens\n- Here's why it's worth your time\n- The part I can't stop thinking about is...\n\n" + combined;
  }
  return combined;
}

// Library storage is OPTIONAL and best-effort. Extraction must never fail
// because Neon/Upstash env vars are missing, misnamed, or the table is absent.
// Verified env var names (Vercel integrations):
//   Neon:    DATABASE_URL / POSTGRES_URL / NEON_DATABASE_URL
//   Upstash: KV_REST_API_URL + KV_REST_API_TOKEN (REST) — NOT KV_URL/REDIS_URL
//            (those are native-protocol URLs the REST client cannot use)
//   Manual:  UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN
async function saveToLibrary(fileName, resultText, wordCount) {
  const dbUrl =
    process.env.NEON_DATABASE_URL || process.env.DATABASE_URL || process.env.POSTGRES_URL;
  const redisUrl = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const redisToken =
    process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;

  // --- Neon/Postgres via pg (creates the table if the integration didn't) ---
  try {
    if (dbUrl) {
      const { Pool } = require("pg");
      const pool = new Pool({ connectionString: dbUrl });
      try {
        await pool.query(
          `CREATE TABLE IF NOT EXISTS extractions (
             id SERIAL PRIMARY KEY,
             file_name TEXT NOT NULL,
             result_text TEXT NOT NULL,
             word_count INT NOT NULL DEFAULT 0,
             created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
           )`
        );
        await pool.query(
          "INSERT INTO extractions (file_name, result_text, word_count, created_at) VALUES ($1, $2, $3, NOW())",
          [fileName, resultText, wordCount]
        );
      } finally {
        await pool.end();
      }
    }
  } catch (e) {
    console.error("Library save error (non-fatal):", e.message);
  }

  // --- Upstash via raw REST fetch (no SDK init needed) ---
  try {
    if (redisUrl && redisToken && /^https?:\/\//.test(redisUrl)) {
      const key = encodeURIComponent("extraction:" + fileName);
      const resp = await fetch(redisUrl.replace(/\/$/, "") + "/set/" + key, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + redisToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(resultText),
      });
      if (!resp.ok) {
        console.error("Redis REST save failed (non-fatal): HTTP " + resp.status);
      }
    }
  } catch (e) {
    console.error("Redis save error (non-fatal):", e.message);
  }
}

// Preferred EPUB path: spine-order parser with chapter-aware chunking.
// Falls back to naive JSZip text dump if the parser rejects the file.
async function extractEpubBook(epubBuffer) {
  try {
    const { parseEpub, chunkBook } = require("../epub-parser");
    const book = await parseEpub(epubBuffer);
    return {
      text: book.sections.map((s) => s.text).join("\n\n"),
      chunks: chunkBook(book),
      book: { ...book.metadata, sections: book.sections.length, words: book.wordCount, warnings: book.warnings },
    };
  } catch (e) {
    console.error("epub-parser failed, falling back to naive extraction:", e.message);
    const text = await extractEpubText(epubBuffer);
    return { text, chunks: null, book: null };
  }
}

module.exports = async function handler(req, res) {
  // CORS
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  // Health check: open /api/extract in a browser to see which env vars
  // Vercel actually attached to this deployment (names only, never values).
  if (req.method === "GET") {
    send(res, 200, {
      ok: true,
      model: process.env.NVIDIA_MODEL || "z-ai/glm-5.3-flash",
      hasNvidiaApiKey: !!process.env.NVIDIA_API_KEY,
      hasDatabaseUrl: !!(process.env.NEON_DATABASE_URL || process.env.DATABASE_URL || process.env.POSTGRES_URL),
      hasRedisRest: !!(
        (process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL) &&
        (process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN)
      ),
      relevantEnvVarNames: Object.keys(process.env)
        .filter((k) => /NVIDIA|DATABASE|POSTGRES|NEON|REDIS|KV_|UPSTASH/.test(k))
        .sort(),
    });
    return;
  }

  if (req.method !== "POST") {
    send(res, 405, { error: "Method not allowed. Use POST." });
    return;
  }

  try {
    // 1. Read upload (Busboy handles multipart parsing)
    const file = await readUpload(req);
    const extension = file.name.split(".").pop()?.toLowerCase() || "";

    // 2. Extract text based on file type
    let text;
    let chunks;
    let book = null;
    if (extension === "epub") {
      const r = await extractEpubBook(file.data);
      text = r.text;
      book = r.book;
      chunks = r.chunks
        ? r.chunks.map((c) => ({ label: c.label, text: c.text }))
        : chunkText(text).map((t, i) => ({ label: "Words " + (i * 2500 + 1) + "-" + Math.min((i + 1) * 2500, text.split(/\s+/).length), text: t }));
    } else if (extension === "txt" || extension === "md") {
      text = file.data.toString("utf-8");
      const totalWords = text.split(/\s+/).length;
      chunks = chunkText(text).map((t, i) => ({
        label: "Words " + (i * 2500 + 1) + "-" + Math.min((i + 1) * 2500, totalWords),
        text: t,
      }));
    } else {
      send(res, 415, { error: "Unsupported file type: ." + extension + ". Upload .epub, .txt, or .md" });
      return;
    }

    // 3. Detect genre
    const gi = detectGenre(text);

    // 4. Build system prompt
    const systemPrompt = buildSystemPrompt(gi);

    console.log("Chunks:", chunks.length, "Genre:", gi.genre);

    // 5. Process each chunk with NVIDIA (3 in parallel so a 41-chunk book
    //    can finish inside the 60s serverless limit; order preserved)
    const chunkResults = new Array(chunks.length);
    let nextChunk = 0;
    async function chunkWorker() {
      while (nextChunk < chunks.length) {
        const i = nextChunk++;
        const result = await callNvidia(systemPrompt, chunks[i].text, chunks[i].label);
        chunkResults[i] = "### " + chunks[i].label + "\n\n" + result;
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, chunks.length) }, () => chunkWorker()));

    // 7. Consolidate
    const resultText = consolidateResults(chunkResults, gi);

    // 8. Save to library (optional, non-fatal)
    const wordCount = text.split(/\s+/).length;
    await saveToLibrary(file.name, resultText, wordCount);

    // 9. Return success
    send(res, 200, {
      text: resultText,
      filename: file.name,
      genre: gi.genre,
      subtype: gi.subtype,
      wordCount: wordCount,
      chunks: chunks.length,
      book,
    });

  } catch (err) {
    console.error("Extract error:", err);
    if (err.status) {
      send(res, err.status, { error: err.message });
    } else {
      send(res, 500, { error: "Unexpected error: " + err.message, stack: err.stack });
    }
  }
};
