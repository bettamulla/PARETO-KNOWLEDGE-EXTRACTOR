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

// JSON+base64 upload path (used by the deployed frontend).
// On Vercel, @vercel/node helpers have already parsed the JSON body into
// req.body (an object) before we run — that is the expected path. The raw
// stream fallback below is only for plain-Node local runs (no helpers).
// Avoids multipart streaming entirely on the serverless path.
async function readJsonUpload(req) {
  let obj = req.body;
  if (Buffer.isBuffer(obj)) obj = JSON.parse(obj.toString("utf-8"));
  else if (typeof obj === "string" && obj.trim()) obj = JSON.parse(obj);
  if (!obj || typeof obj !== "object") {
    const raw = await new Promise((resolve, reject) => {
      const parts = [];
      req.on("data", (d) => parts.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
      req.on("end", () => resolve(Buffer.concat(parts).toString("utf-8")));
      req.on("error", reject);
    });
    obj = JSON.parse(raw || "{}");
  }
  const b64 = String(obj.contentBase64 || obj.fileBase64 || "").replace(/\s+/g, "");
  if (!b64) throw httpError(400, "JSON upload missing contentBase64 field");
  const data = Buffer.from(b64, "base64");
  if (data.length > 10 * 1024 * 1024) throw httpError(413, "File too large (max 10MB)");
  return {
    name: obj.filename || obj.name || "uploaded file",
    data,
    // Chunked mode (used by the deployed frontend for multi-chunk books):
    // probe:true -> return chunk count only; chunkIndex:N -> process only
    // section N. Each section is its OWN request/function invocation, so
    // it gets its own full 60s instead of racing one clock for the book.
    probe: obj.probe === true,
    chunkIndex: Number.isInteger(obj.chunkIndex) ? obj.chunkIndex : undefined,
  };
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

// Model fallback chain. Why: global existence != account entitlement.
// google/gemma-3-12b-it exists in the catalog (dummy-key probe: 401) yet
// the deployed app got NVIDIA 404 "Function ... Not found for account"
// with the real key — that function simply isn't available to this
// account. z-ai/glm-5.3-flash IS entitled (it returned 429/timeouts,
// never 404) but slow. So: try fast free-endpoint models first, skip any
// that 404/410 for this account (fast failures), fall through to GLM.
// Set NVIDIA_MODEL to pin a single model and disable the chain.
// Candidates from live GET /v1/models catalog + free-endpoint lists
// (checked 2026-12-15): minimax-m3.1-flash (fast), nemotron-3.5-lightning
// (fast MoE), gemma-3-12b/4b-it, glm-5.3-flash (proven entitled, slow).
const MODEL_CANDIDATES = process.env.NVIDIA_MODEL
  ? [process.env.NVIDIA_MODEL]
  : [
      "minimaxai/minimax-m3.1-flash",
      "nvidia/nemotron-3.5-lightning-30b-a3b",
      "google/gemma-3-12b-it",
      "google/gemma-3-4b-it",
      "z-ai/glm-5.3-flash",
    ];
// Remember the first model that actually works for this account across
// warm invocations, so later chunks don't re-pay the 404 probes.
let workingModel = null;
function modelChain() {
  if (!workingModel || !MODEL_CANDIDATES.includes(workingModel)) return MODEL_CANDIDATES;
  return [workingModel, ...MODEL_CANDIDATES.filter((m) => m !== workingModel)];
}

async function callNvidiaOnce(model, systemPrompt, chunkText, label, timeoutMs, maxTokens) {
  const apiKey = process.env.NVIDIA_API_KEY;
  if (!apiKey) {
    throw httpError(500, "NVIDIA_API_KEY not set in Vercel environment variables");
  }

  // Caller passes a budget derived from the request deadline; the old
  // hard 25s cap here aborted calls the model would have finished in
  // 26-40s (slow queue on the free endpoint) — hence the user-visible
  // "timed out after 25000ms". Now the caller's remaining budget rules.
  const budget = Math.max(3000, timeoutMs || PER_CALL_TIMEOUT_MS);
  const tokens = Math.max(250, maxTokens || parseInt(process.env.NVIDIA_MAX_TOKENS || "700", 10) || 700);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), budget);
  try {
    const response = await fetch("https://integrate.api.nvidia.com/v1/chat/completions", {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + apiKey,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: "Process this chunk (" + label + ") from an ebook.\n\nCHUNK:\n" + chunkText },
        ],
        temperature: 0.3,
        // Shorter output = much faster generation = fits the 60s budget.
        // 700 default (was 1000): at free-tier speeds 1000 tokens alone
        // could take >25s; callWithRetry halves this again on timeout.
        max_tokens: tokens,
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      // Preserve the real status (401 auth, 429 rate limit, 5xx...) so the
      // caller can retry throttling correctly and the UI shows the truth.
      throw httpError(response.status, "NVIDIA API error " + response.status + ": " + errText.substring(0, 200));
    }

    const data = await response.json();
    return data.choices[0]?.message?.content || "(No response from NVIDIA API)";
  } catch (err) {
    if (err.status) throw err;
    if (err.name === "AbortError") {
      throw httpError(504, "NVIDIA call timed out after " + budget + "ms for chunk: " + label);
    }
    throw new Error("NVIDIA call failed: " + err.message);
  } finally {
    clearTimeout(timer);
  }
}

// Try the chain: on 404 (function not found for this account) or 410
// (model retired), move to the next candidate — these failures return
// in well under a second, so falling through costs almost nothing.
// Timeouts/429/auth propagate immediately (caller retries those).
async function callNvidia(systemPrompt, chunkText, label, timeoutMs, maxTokens) {
  let lastErr = null;
  for (const model of modelChain()) {
    try {
      const out = await callNvidiaOnce(model, systemPrompt, chunkText, label, timeoutMs, maxTokens);
      workingModel = model;
      return out;
    } catch (e) {
      lastErr = e;
      if (e.status === 404 || e.status === 410) {
        console.warn("model unavailable for this account (" + e.status + "): " + model + " — trying next");
        continue;
      }
      throw e;
    }
  }
  throw httpError(
    404,
    "No NVIDIA model available for this account. Tried: " + modelChain().join(", ") +
      ". Last error: " + (lastErr ? lastErr.message : "none")
  );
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

// No server-side library storage (Neon/Upstash removed by owner).
// The browser UI saves extractions to localStorage instead — see index.html.

// Preferred EPUB path: spine-order parser with chapter-aware chunking.
// Falls back to naive JSZip text dump if the parser rejects the file.
async function extractEpubBook(epubBuffer) {
  try {
    const { parseEpub, chunkBook } = require("../epub-parser");
    const book = await parseEpub(epubBuffer);
    return {
      text: book.sections.map((s) => s.text).join("\n\n"),
      // Larger chunks than the 2500-word default: fewer LLM calls, so a
      // full book can finish inside the 60s serverless limit.
      chunks: chunkBook(book, { targetWords: 4000, maxWords: 5000 }),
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
      build: BUILD_TAG,
      model: modelChain()[0],
      models: modelChain(),
      workingModel,
      concurrency: CONCURRENCY,
      budgetMs: REQUEST_BUDGET_MS,
      firstAttemptTimeoutMs: FIRST_ATTEMPT_TIMEOUT_MS,
      hasNvidiaApiKey: !!process.env.NVIDIA_API_KEY,
      // Only NVIDIA_API_KEY (+ optional NVIDIA_MODEL) are required now.
      // No database/Redis: the library lives in the browser (localStorage).
      relevantEnvVarNames: Object.keys(process.env)
        .filter((k) => /^NVIDIA_(API_KEY|MODEL)$/.test(k))
        .sort(),
    });
    return;
  }

  if (req.method !== "POST") {
    send(res, 405, { error: "Method not allowed. Use POST." });
    return;
  }

  try {
    // 1. Read upload: JSON+base64 (frontend/deployed) or multipart fallback
    const ct = (req.headers["content-type"] || "").toLowerCase();
    const file = ct.includes("application/json") ? await readJsonUpload(req) : await readUpload(req);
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
      // Same larger chunks as EPUB: fewer LLM calls, fits the time budget.
      chunks = chunkText(text, 4000, 200).map((t, i) => ({
        label: "Words " + (i * 4000 + 1) + "-" + Math.min((i + 1) * 4000, totalWords),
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

    console.log("Chunks:", chunks.length, "Genre:", gi.genre, "build:", BUILD_TAG);

    const wordCount = text.split(/\s+/).length;

    // Probe mode: no LLM call — just tell the frontend how many sections
    // the book splits into, so it can fetch them one request at a time.
    if (file.probe) {
      send(res, 200, {
        probe: true,
        filename: file.name,
        genre: gi.genre,
        subtype: gi.subtype,
        wordCount,
        chunks: chunks.length,
        build: BUILD_TAG,
        book,
      });
      return;
    }

    // 5. Process chunks with NVIDIA, CONCURRENCY-wide, against a hard
    //    deadline. A slow chunk or a full book must NEVER blow past
    //    Vercel's 60s maxDuration (that surfaces as a 504 timeout with
    //    no body at all) — instead we return whatever finished, marked
    //    partial. One failed chunk no longer kills the whole book.
    const startedAt = Date.now();
    const deadline = startedAt + REQUEST_BUDGET_MS;
    const chunkResults = new Array(chunks.length).fill("");
    let nextChunk = 0;
    let successes = 0;
    let firstError = null;
    let skipped = 0;
    // Shared rate-limit gate: when ANY worker gets a 429, every worker
    // pauses until cooldownUntil before its next call. This paces the
    // whole request to NVIDIA's limit instead of all workers hammering
    // into the wall simultaneously (which is what produced the 429s).
    let cooldownUntil = 0;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    async function callWithRetry(chunk) {
      const MAX_ATTEMPTS = 4;
      let lastErr = null;
      let tokens = Math.max(250, parseInt(process.env.NVIDIA_MAX_TOKENS || "700", 10) || 700);
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const wait = cooldownUntil - Date.now();
        if (wait > 0) await sleep(Math.min(wait, Math.max(0, deadline - Date.now())));
        const remaining = deadline - Date.now();
        if (remaining <= 1500) {
          throw httpError(504, "server time budget reached while waiting out rate limit");
        }
        // First attempt is capped at ~22s so a timeout leaves room for a
        // degraded retry; retries may use the full remaining budget.
        // (Previously the first attempt could eat everything, or the
        // fixed 25s cap killed calls that would have finished at 30s.)
        const callTimeout = attempt === 0
          ? Math.min(remaining - 2000, FIRST_ATTEMPT_TIMEOUT_MS)
          : remaining - 2000;
        try {
          return await callNvidia(systemPrompt, chunk.text, chunk.label, Math.max(3000, callTimeout), tokens);
        } catch (e) {
          lastErr = e;
          // Slow-model timeout (our AbortController -> 504): retry once
          // with HALF the output tokens — a shorter generation usually
          // completes where the long one timed out.
          if (e.status === 504 && attempt === 0 && deadline - Date.now() > 10000) {
            tokens = Math.max(250, Math.floor(tokens / 2));
            console.warn("timeout on " + chunk.label + ", retrying shorter (max_tokens=" + tokens + ")");
            continue;
          }
          const retryable = e.status === 429 || e.status === 502 || e.status === 503;
          if (!retryable || attempt === MAX_ATTEMPTS - 1) throw e;
          // Exponential backoff 1s -> 2s -> 4s (+jitter), shared by all workers.
          const backoff = Math.min(8000, 1000 * Math.pow(2, attempt)) + Math.floor(Math.random() * 500);
          cooldownUntil = Math.max(cooldownUntil, Date.now() + backoff);
          console.warn("rate-limited on " + chunk.label + ", backing off " + backoff + "ms (attempt " + (attempt + 1) + ")");
          await sleep(backoff);
        }
      }
      throw lastErr || new Error("NVIDIA call failed");
    }

    // Single-section mode: process exactly one chunk in this invocation.
    // The frontend calls this sequentially per section, so every section
    // gets the full function budget — a slow model or a 100-section book
    // degrades to "takes a few minutes with visible progress", not a
    // hard timeout failure for the whole book.
    if (typeof file.chunkIndex === "number") {
      const idx = file.chunkIndex;
      if (idx < 0 || idx >= chunks.length) {
        send(res, 400, { error: "chunkIndex " + idx + " out of range (0.." + (chunks.length - 1) + ")" });
        return;
      }
      const result = await callWithRetry(chunks[idx]); // errors -> outer catch (status/message)
      send(res, 200, {
        text: "### " + chunks[idx].label + "\n\n" + result,
        label: chunks[idx].label,
        chunkIndex: idx,
        filename: file.name,
        genre: gi.genre,
        subtype: gi.subtype,
        wordCount,
        chunks: chunks.length,
        chunksProcessed: 1,
        partial: false,
        build: BUILD_TAG,
        elapsedMs: Date.now() - startedAt,
        book,
      });
      return;
    }

    async function chunkWorker() {
      while (nextChunk < chunks.length) {
        const i = nextChunk++;
        const remaining = deadline - Date.now();
        if (remaining <= 1500) {
          skipped++;
          chunkResults[i] = "### " + chunks[i].label + "\n\n_(skipped: server time budget reached — re-run or upload in parts for the rest)_";
          continue;
        }
        try {
          const result = await callWithRetry(chunks[i]);
          chunkResults[i] = "### " + chunks[i].label + "\n\n" + result;
          successes++;
          console.log("chunk " + (i + 1) + "/" + chunks.length + " done in " + (Date.now() - startedAt) + "ms");
        } catch (e) {
          if (!firstError) firstError = e;
          chunkResults[i] = "### " + chunks[i].label + "\n\n_(chunk skipped: " + e.message + ")_";
          console.error("chunk " + (i + 1) + " failed:", e.message);
          // Auth/model/config errors fail every chunk identically; stop
          // this worker fast instead of burning the budget on placeholders.
          if (e.status === 401 || e.status === 404) return;
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, chunks.length) }, () => chunkWorker()));

    if (successes === 0 && firstError) {
      // Nothing worked at all (bad key, model gone, rate limit): surface
      // the real error fast instead of returning empty placeholders.
      if (firstError.status === 429) {
        throw httpError(429, "NVIDIA rate limit hit (429) even after backoff — wait ~60 seconds, then try again. Smaller files help: very large books send many large chunks per minute.");
      }
      if (firstError.status === 504) {
        throw httpError(504, "NVIDIA model was too slow to finish a chunk in time even after a shorter retry (" + firstError.message + "). Try again in a moment, or a smaller file — the free endpoint queues under load.");
      }
      throw firstError;
    }
    const partial = successes < chunks.length;

    // 7. Consolidate
    const resultText = consolidateResults(chunkResults, gi);

    // 8. (No server-side library — the browser saves this to localStorage)
    // wordCount computed above (probe/single modes use it too).

    // 9. Return success
    send(res, 200, {
      text: resultText,
      filename: file.name,
      genre: gi.genre,
      subtype: gi.subtype,
      wordCount: wordCount,
      chunks: chunks.length,
      chunksProcessed: successes,
      partial,
      build: BUILD_TAG,
      elapsedMs: Date.now() - startedAt,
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

// VERSION marker: bump when deploying fixes so /api/extract GET can prove
// the new code is live (not a stale cached deployment).
const BUILD_TAG = "modelfallback-fix-5";
// 6-wide parallelism tripped NVIDIA's per-minute rate limit (429) with
// ~5k-token chunks. 3-wide + shared-cooldown retry (below) paces us.
const CONCURRENCY = Math.max(1, parseInt(process.env.NVIDIA_CONCURRENCY || "3", 10) || 3);
// Hard budget: always respond before Vercel's 60s maxDuration kills us.
const REQUEST_BUDGET_MS = Math.max(5000, parseInt(process.env.REQUEST_BUDGET_MS || "48000", 10) || 48000);
// Fallback per-call timeout only (callers normally pass deadline-derived
// budgets). Was a hard 25s cap — aborted calls that would finish at 30-40s
// on the slow free endpoint, surfacing as "timed out after 25000ms".
const PER_CALL_TIMEOUT_MS = Math.max(3000, parseInt(process.env.NVIDIA_TIMEOUT_MS || "45000", 10) || 45000);
// First attempt per chunk is capped here so a timeout still leaves time
// for the shorter-output retry inside the same request budget.
const FIRST_ATTEMPT_TIMEOUT_MS = Math.max(5000, parseInt(process.env.NVIDIA_FIRST_TIMEOUT_MS || "22000", 10) || 22000);
// NOTE: no `module.exports.config = { api: { bodyParser: false } }` here —
// that disabled @vercel/node's JSON parsing into req.body and caused the
// upload POST to hang until the function timed out. Leave helpers on.
