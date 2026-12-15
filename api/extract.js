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

async function readUpload(req) {
  return new Promise((resolve, reject) => {
    const bb = Busboy({
      headers: req.headers,
      defParamCharset: "utf8",
      limits: { files: 1, fileSize: 10 * 1024 * 1024 }, // 10MB limit
    });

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
        reject(httpError(400, "No file uploaded"));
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
        model: "nvidia/llama-3.1-nemotron-70b-instruct",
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

async function saveToLibrary(fileName, resultText, wordCount) {
  const dbUrl = process.env.NEON_DATABASE_URL || process.env.DATABASE_URL;
  const redisUrl = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;

  // Library storage is optional — never fail the extraction because of it
  try {
    if (dbUrl) {
      const { Pool } = require("pg");
      const pool = new Pool({ connectionString: dbUrl });
      await pool.query(
        "INSERT INTO extractions (file_name, result_text, word_count, created_at) VALUES ($1, $2, $3, NOW())",
        [fileName, resultText, wordCount]
      );
      await pool.end();
    }
  } catch (e) {
    console.error("Library save error (non-fatal):", e.message);
  }

  try {
    if (redisUrl && redisToken) {
      const { createClient } = require("@upstash/redis");
      const redis = createClient({ url: redisUrl, token: redisToken });
      await redis.set("extraction:" + fileName, resultText);
      await redis.quit();
    }
  } catch (e) {
    console.error("Redis save error (non-fatal):", e.message);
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

  if (req.method !== "POST") {
    send(res, 405, { error: "Method not allowed. Use POST." });
    return;
  }

  try {
    const type = req.headers["content-type"] || "";
    if (!type.includes("multipart")) {
      send(res, 400, { error: "Expected multipart/form-data upload. Content-Type received: " + (type || "(none)") });
      return;
    }

    // 1. Read upload
    const file = await readUpload(req);
    const extension = file.name.split(".").pop()?.toLowerCase() || "";

    // 2. Extract text based on file type
    let text;
    if (extension === "epub") {
      text = await extractEpubText(file.data);
    } else if (extension === "txt" || extension === "md") {
      text = file.data.toString("utf-8");
    } else {
      send(res, 415, { error: "Unsupported file type: ." + extension + ". Upload .epub, .txt, or .md" });
      return;
    }

    // 3. Detect genre
    const gi = detectGenre(text);

    // 4. Build system prompt
    const systemPrompt = buildSystemPrompt(gi);

    // 5. Chunk text
    const chunks = chunkText(text);
    console.log("Chunks:", chunks.length, "Genre:", gi.genre);

    // 6. Process each chunk with NVIDIA
    const chunkResults = [];
    for (let i = 0; i < chunks.length; i++) {
      const result = await callNvidia(systemPrompt, chunks[i], "Words " + (i * 2500 + 1) + "-" + Math.min((i + 1) * 2500, text.split(/\s+/).length));
      chunkResults.push(result);
    }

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
