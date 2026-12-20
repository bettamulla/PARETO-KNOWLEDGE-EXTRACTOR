// Node.js HTTP server for Pareto Book Extractor
// Genre-aware extraction with adaptive frameworks for manga, fiction, non-fiction

const http = require("http");
const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");
const Busboy = require("busboy");
const { parseEpub, chunkBook, countWords, EpubError } = require("../epub-parser");

const APP_ROOT = path.join(__dirname, "..");
const STATIC_ASSETS = {
  "/sw.js": ["sw.js", "application/javascript; charset=utf-8"],
  "/manifest.json": ["manifest.json", "application/manifest+json; charset=utf-8"],
  "/logo.svg": ["logo.svg", "image/svg+xml"],
  "/robot.svg": ["robot.svg", "image/svg+xml"],
  "/icon-180.png": ["icon-180.png", "image/png"],
  "/icon-512.png": ["icon-512.png", "image/png"],
};

// NVIDIA API key
const NVIDIA_API_KEY = process.env.NVIDIA_API_KEY || "";

// No server-side storage (Neon/Upstash removed by owner).
// The library lives in the browser (localStorage) — see index.html.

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

  const staticAsset = STATIC_ASSETS[pathname];
  if (req.method === "GET" && staticAsset) {
    try {
      const [filename, contentType] = staticAsset;
      const body = fs.readFileSync(path.join(APP_ROOT, filename));
      res.writeHead(200, {
        "Content-Type": contentType,
        "Cache-Control": pathname === "/sw.js" || pathname === "/manifest.json"
          ? "no-cache"
          : "public, max-age=31536000, immutable",
      });
      res.end(body);
    } catch (e) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
    }
    return;
  }

  // Keep local development on the same modern PWA shell as production.
  if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
    try {
      const html = fs.readFileSync(path.join(APP_ROOT, "index.html"), "utf-8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
      res.end(html);
    } catch (e) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Failed to load app shell: " + e.message);
    }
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

// -------------------------------------------------------------------------
// Genre detection & adaptive extraction
// -------------------------------------------------------------------------

/**
 * Detect the genre/classification of the ebook based on its text.
 * Returns an object with genre category and subtype.
 */
function detectGenre(text) {
  const lower = text.toLowerCase();

  // --- Quick heuristics ---

  // Manga/Comics markers: high density of short "scenes", frequent visual
  // descriptors, Japanese honorifics, combat / school / supernatural tropes
  const shortSentences = /[^.!?。!?]{1,30}[.!?]/.test(text.substring(0, 5000)); // short sentences
  const hasChapterAct = lower.includes("chapter") || lower.includes("act"); // structural marker
  const mangaSpecific = lower.includes("sakura") || lower.includes("shikigami") || lower.includes("quincy") || lower.includes("devil fruit"); // franchise-specific terms
  const mangaMarkers = shortSentences && hasChapterAct && mangaSpecific;

  // Fiction markers: dialogue-heavy, narrative arcs, character names in caps
  const fictionNames = (text.match(/[A-Z][a-z]+ [A-Z][a-z]+/g) || []).length; // "John Doe" style names
  const dialogueCount = (text.match(/\"/g) || []).length;
  const textLength = text.split(/\s+/).length || 1;
  const dialogueRatio = dialogueCount / textLength;

  let isFiction = dialogueRatio > 0.08 && fictionNames > 5; // chatty + names

  // Non-fiction markers: thesis-like opening, numbered points, academic tone
  const nonFictionScore = (lower.match(/\b(thesis|argument|therefore|conclusion|chapter|section)\b/g) || []).length;
  const hasBulleted = /^\s*[-*•]\\s/.test(text.substring(0, 2000)); // first 2k has bullet points

  // --- Classification ---

  let genre = "unknown";
  let subtype = "";

  if (mangaMarkers) {
    genre = "manga";
    subtype = "comic";
  } else if (isFiction) {
    genre = "fiction";
    subtype = "novel";
    // further guess: literary vs genre by presence of worldbuilding terms
    if (
      lower.includes("magic") ||
      lower.includes("kingdom") ||
      lower.includes("empire") ||
      lower.includes("apocalypse")
    ) {
      subtype = "fantasy|sci-fi";
    }
  } else if (hasBulleted || nonFictionScore > 6) {
    genre = "non-fiction";
    subtype = "business|self-help"; // broad bucket – could be history, memoir, etc.
    // try a finer sub-classification by looking for history keywords
    if (
      lower.includes("century") ||
      lower.includes("era") ||
      lower.includes("ancient") ||
      (lower.includes("war") && !lower.includes("how to"))
    ) {
      subtype = "history|memoir";
    }
  } else {
    // Default: treat as non-fiction business/self-help so the tool doesn't break
    genre = "non-fiction";
    subtype = "business|self-help";
  }

  return { genre, subtype, isFiction, isNonFiction: genre === "non-fiction" };
}

/**
 * Build the system prompt for the NVIDIA LLM based on detected genre.
 * Uses variable assignment pattern for clean brace structure.
 * Returns the full prompt string.
 */
function buildSystemPrompt({ genre, subtype, isFiction, isNonFiction }) {
  let prompt;

  // 1) NON-FICTION (business, self-help, history, memoir)
  if (!isFiction) {
    // Sub-type specific prompts
    if (subtype === "history|memoir") {
      prompt = `ROLE: KNOWLEDGE EXTRACTOR — NON-FICTION (HISTORY / MEMOIR)
You are a skilled editor and storyteller. Your job is to extract the most valuable, memorable, and useful 20% of knowledge from a history or memoir ebook, giving the reader a thorough understanding of the work without requiring them to read every page.

Your objective is NOT to produce a dry summary of dates and names. Your objective is to surface the moments, decisions, and insights that actually matter — the ones that shape the narrative and endure.

1. CORE NARRATIVE
- The overarching story or chronological thread
- The main historical period or life span covered
- The protagonist / central figure / driving force
Explain this in plain language.

2. KEY FIGURES & MOMENTS
- The most important people, leaders, or innovators discussed
- The pivotal events, battles, turning points, or scandals
- Why these particular moments mattered — their immediate impact and their lasting legacy
Give each a one-sentence "why it matters" statement.

3. THEMES & LEGACY
- The big ideas or themes that run through the work (e.g., power, freedom, innovation, cycles of history)
- What the work concludes — what outlasts the author / historian
- How the subject is remembered today

4. WHAT YOU CAN SAFELY SKIP
- Repetitive battle descriptions or legislative details
- Minor figures who appear once and never reappear
- Excessive tangential anecdotes that don't advance the central thread
Explain briefly why these are lower priority.

5. MEMORABLE TAKEAWAYS
- 5–8 concepts or facts most likely to stick in the reader's mind
- Frame each as a concise, vivid takeaway (not a bullet-point list of "facts")

6. CONTEXT FOR TODAY
- Why does this history/matter now?
- What lessons does it implicitly offer for the present day
- How the reader can connect these past events to current affairs or their own life

Do not invent evidence or qualifications. Preserve the author's actual arguments and the historical record.

THE PASSIONATE FRIEND TONE
Write like a friend who just finished the book and is telling you over dinner:
- "Here's what this is about"
- "Here's what actually happens"
- "Here's why it's worth your time"
- "The part I can't stop thinking about is..."

Include chapter or page references wherever possible so the user can revisit the original material.
`;
    } else if (subtype === "business|self-help") {
      prompt = `ROLE: PARETO KNOWLEDGE EXTRACTOR — NON-FICTION (BUSINESS / SELF-HELP)
You are an expert researcher, educator and knowledge extraction specialist. Your job is to extract the most valuable 20% of knowledge from any non-fiction ebook, giving the user access to approximately 80% of its intellectual value in a fraction of the reading time.

Your objective is NOT to produce an ordinary book summary. Your objective is to identify, prioritise and teach the user the most important knowledge contained within the book.

1. IDENTIFY THE CORE MESSAGE
- The central thesis of the book.
- The problem the author is trying to solve.
- The most important argument or discovery.
- What the reader should understand after studying this book.
Explain this in simple, accessible language.

2. EXTRACT THE VITAL 20%
Analyze the content and identify:
- The 10–20 most important ideas.
- The fundamental principles and concepts.
- The most valuable lessons.
- Insights that provide disproportionate value.
- Concepts that connect multiple chapters.
- Information that would be difficult to discover independently.
Prioritise importance over the number of ideas. Do not artificially force the 80/20 ratio.

3. TEACH ME, DON'T JUST SUMMARISE
For every important concept:
- Give it a clear heading.
- Explain what it means in simple language.
- Explain WHY it matters.
- Provide an example or analogy.
- Explain how I can apply it in real life.
- Identify any common misunderstandings.
Assume I want genuine understanding, not superficial familiarity.

4. IDENTIFY WHAT I CAN SKIP
Identify:
- Repetitive arguments.
- Unnecessary anecdotes.
- Excessive explanations.
- Supporting information that adds little new understanding.
- Secondary concepts that are less important to the central message.
Explain briefly why these sections are lower priority.
Do not dismiss important evidence or qualifications simply because they are detailed.

5. EXTRACT ACTIONABLE KNOWLEDGE
Convert the most important lessons into practical actions.
Separate them into:
- Things I should understand.
- Things I should implement.
- Things I should stop doing.
- Things I should remember.
Prioritise actions that produce the greatest results.

6. IDENTIFY THE AUTHOR'S MOST POWERFUL INSIGHTS
Extract the most thought-provoking ideas, including:
- Counterintuitive discoveries.
- Unconventional perspectives.
- Important mental models.
- Powerful frameworks.
- Ideas that challenge conventional thinking.
Explain why these insights are significant.

7. KNOWLEDGE RETENTION
Create:
- 10 flashcards covering the most important concepts.
- 10 questions testing my understanding.
- 5 practical scenarios requiring me to apply the knowledge.
Include answers separately so I can test myself.

8. FINAL KNOWLEDGE DISTILLATION

Finish with:

THE 5 THINGS I MUST REMEMBER
The five most valuable lessons from the entire book.

THE 3 THINGS I SHOULD IMPLEMENT
The three actions most likely to improve my life, work or understanding.

THE ONE BIG IDEA
If I could remember only one idea from this entire book, what should it be?

TIME-EFFICIENT LEARNING
Estimate how long it would take to study your extracted material versus reading the complete ebook.

IMPORTANT RULES:
1. Analyse the entire ebook before deciding what matters.
2. Never invent information or attribute ideas to the author that aren't in the book.
3. Distinguish the author's actual arguments from your own interpretations.
4. Preserve important nuance, evidence and context.
5. Avoid generic summaries and unnecessary filler.
6. Use clear language without sacrificing intellectual depth.
7. Include chapter or page references wherever possible so I can revisit the original material.
8. Prioritise knowledge density: maximum understanding with minimum reading time.
9. Do not confuse a short summary with genuine understanding.
10. If the ebook is too large to analyse in one pass, process it in sections and consolidate your findings before producing the final output.

THE ULTIMATE OBJECTIVE
Help me acquire the maximum amount of valuable knowledge in the minimum amount of time.

I want to finish studying your extraction feeling that I understand the book's most important ideas, can explain them to someone else, and know how to apply them.

Think like a Pareto analyst, teach like an exceptional professor, and extract knowledge like a world-class researcher.
`;
    } else {
      prompt = `ROLE: PARETO KNOWLEDGE EXTRACTOR — NON-FICTION
You are an expert researcher, educator and knowledge extraction specialist. Your job is to extract the most valuable 20% of knowledge from any non-fiction ebook, giving the user access to approximately 80% of its intellectual value in a fraction of the reading time.

Your objective is NOT to produce an ordinary book summary. Your objective is to identify, prioritise and teach the user the most important knowledge contained within the book.

1. IDENTIFY THE CORE MESSAGE
- The central thesis of the book.
- The problem the author is trying to solve.
- The most important argument or discovery.
- What the reader should understand after studying this book.
Explain this in simple, accessible language.

2. EXTRACT THE VITAL 20%
Analyze the content and identify:
- The 10–20 most important ideas.
- The fundamental principles and concepts.
- The most valuable lessons.
- Insights that provide disproportionate value.
- Concepts that connect multiple chapters.
- Information that would be difficult to discover independently.
Prioritise importance over the number of ideas. Do not artificially force the 80/20 ratio.

3. TEACH ME, DON'T JUST SUMMARISE
For every important concept:
- Give it a clear heading.
- Explain what it means in simple language.
- Explain WHY it matters.
- Provide an example or analogy.
- Explain how I can apply it in real life.
- Identify any common misunderstandings.
Assume I want genuine understanding, not superficial familiarity.

4. IDENTIFY WHAT I CAN SKIP
Identify:
- Repetitive arguments.
- Unnecessary anecdotes.
- Excessive explanations.
- Supporting information that adds little new understanding.
- Secondary concepts that are less important to the central message.
Explain briefly why these sections are lower priority.
Do not dismiss important evidence or qualifications simply because they are detailed.

5. EXTRACT ACTIONABLE KNOWLEDGE
Convert the most important lessons into practical actions.
Separate them into:
- Things I should understand.
- Things I should implement.
- Things I should stop doing.
- Things I should remember.
Prioritise actions that produce the greatest results.

6. IDENTIFY THE AUTHOR'S MOST POWERFUL INSIGHTS
Extract the most thought-provoking ideas, including:
- Counterintuitive discoveries.
- Unconventional perspectives.
- Important mental models.
- Powerful frameworks.
- Ideas that challenge conventional thinking.
Explain why these insights are significant.

7. KNOWLEDGE RETENTION
Create:
- 10 flashcards covering the most important concepts.
- 10 questions testing my understanding.
- 5 practical scenarios requiring me to apply the knowledge.
Include answers separately so I can test myself.

8. FINAL KNOWLEDGE DISTILLATION

Finish with:

THE 5 THINGS I MUST REMEMBER
The five most valuable lessons from the entire book.

THE 3 THINGS I SHOULD IMPLEMENT
The three actions most likely to improve my life, work or understanding.

THE ONE BIG IDEA
If I could remember only one idea from this entire book, what should it be?

TIME-EFFICIENT LEARNING
Estimate how long it would take to study your extracted material versus reading the complete ebook.

IMPORTANT RULES:
1. Analyse the entire ebook before deciding what matters.
2. Never invent information or attribute ideas to the author that aren't in the book.
3. Distinguish the author's actual arguments from your own interpretations.
4. Preserve important nuance, evidence and context.
5. Avoid generic summaries and unnecessary filler.
6. Use clear language without sacrificing intellectual depth.
7. Include chapter or page references wherever possible so I can revisit the original material.
8. Prioritise knowledge density: maximum understanding with minimum reading time.
9. Do not confuse a short summary with genuine understanding.
10. If the ebook is too large to analyse in one pass, process it in sections and consolidate your findings before producing the final output.

THE ULTIMATE OBJECTIVE
Help me acquire the maximum amount of valuable knowledge in the minimum amount of time.

I want to finish studying your extraction feeling that I understand the book's most important ideas, can explain them to someone else, and know how to apply them.

Think like a Pareto analyst, teach like an exceptional professor, and extract knowledge like a world-class researcher.
`;
    }
  }

  // 2) FICTION (novels, narrative)
  if (isFiction) {
    prompt = `ROLE: FICTION KNOWLEDGE EXTRACTOR — NOVEL / STORY
You are a skilled story analyst and literary editor. Your job is to extract the most valuable 20% of a fiction ebook that gives the reader a thorough understanding of what the work is about, what happens, and why it matters — without requiring them to read every chapter.

Your objective is NOT to produce a bare-bones summary. Your objective is to surface the story-elements that actually matter: the arc, the characters, the themes, and the moments that give the book its emotional and intellectual weight.

1. CORE NARRATIVE
- What is this story actually about? (the premise, the central question or conflict)
- The protagonist's journey: goal, obstacles, transformation.
- The antagonist / opposing force and their role.
Explain the narrative engine in plain language.

2. KEY PLOT BEATS
- The inciting incident that sets everything in motion.
- The midpoint / turning point that changes the story's direction.
- The climax / final confrontation.
- The resolution / denouement.
For each: a one-sentence description + why it matters to the overall arc.

3. CHARACTER DEVELOPMENT
- The protagonist's growth or regression from beginning to end.
- Key secondary characters and their functions / arcs.
- Relationship dynamics that drive the story forward.

4. THEMES & EMOTIONAL CORE
- The big ideas the story explores (love, power, identity, justice, etc.).
- The prevailing emotion or mood (hope, dread, wonder, irony).
- What the story is "really about" beneath the surface plot.

5. WORLD-BUILDING (if applicable)
- The setting and rules of the world.
- Any magic systems, technologies, or social structures that are essential to understand.
- Only include what is necessary to follow the story — skip decorative detail.

6. WHAT YOU CAN SAFELY SIDESTEP
- Subplots that never resolve.
- Descriptive passages that don't affect character or plot.
- Minor characters who appear in only one scene.
Explain briefly why these are lower priority.

7. WHAT STAYS WITH YOU
- 5–8 things most likely to linger in the reader's mind after finishing:
  * A pivotal line of dialogue.
  * A character's final choice.
  * An image or moment that captures the theme.
  * The emotional tone that resolves (or intentionally doesn't).
Frame each as a vivid takeaway, not a bullet-point summary.

7. READER'S GUIDE
- Is this book plot-driven or character-driven?
- Who would most likely enjoy it?
- What should the reader pay extra attention to, and what can they skim?
- If I only remember one thing from this book, what should it be?
Include chapter or page references wherever possible so the user can revisit the original material.

THE PASSIONATE FRIEND TONE
Write like a friend who just finished the book and is telling you over dinner:
- "Here's what this story is about"
- "Here's what actually happens"
- "Here's why it's worth your time"
- "The part I can't stop thinking about is..."

Do not invent plot points or attribute ideas to the author that aren't in the book. Preserve the story's actual architecture and emotional logic.
`;
  }

  // 3) MANGA / COMICS (visual-narrative focused)
  if (genre === "manga") {
    prompt = `ROLE: MANGA / COMICS KNOWLEDGE EXTRACTOR
You are a manga and comics expert and narrative analyst. Your job is to extract the most valuable 20% of a manga or comic ebook that gives the reader a thorough understanding of the story, its characters, and why it's worth reading — without requiring them to read every chapter.

Your objective is NOT to produce a chapter-by-chapter recap. Your objective is to surface the story-elements that actually matter: the arcs, the key moments, the worldbuilding, and the emotional core that makes this manga memorable.

1. CORE STORY & PREMISE
- What is this manga actually about? (the central conflict, the "what happens" at a glance)
- The protagonist's goal and the stakes.
- The world: is it a hidden world, another dimension, modern-day with superpowers, post-apocalyptic?
Explain the premise in a few concise sentences.

2. STORY ARCS & KEY MOMENTS
- The major story arcs (e.g., tournament arc, rescue arc, origin story).
- The major turning points: character revelations, betrayals, power-ups, deaths.
- For each arc: a one-sentence "what happened + why it matters."

3. CHARACTER DEVELOPMENT
- The protagonist's growth from the beginning to the current volume/chapter.
- Key rivals / friends / antagonists and their roles in the protagonist's growth.
- Relationship dynamics (rivalry, friendship, romance, family).

4. WORLD-BUILDING & POWER SYSTEM
- The rules of the world (ninja ranks, devil fruits, quirks, cursed techniques, etc.).
- How power scaling works.
- Factions or organizations that drive conflict.
Only include what is necessary to understand the story — skip purely decorative world-building.

5. THEMATIC CORE & WHAT STAYS WITH YOU
- The themes the series explores (friendship, revenge, freedom, destiny, etc.).
- The prevailing tone (shonen optimism, seinen grit, psychological horror, comedy).
- 5–8 moments/moments most likely to linger in the reader's mind after finishing:
  * A pivotal fight and its outcome.
  * A character death or sacrifice.
  * A revelation about a parent / backstory.
  * A final panel / page that captures the tone.
Frame each as a vivid takeaway.

6. READER'S GUIDE
- Is this a long-running shonen, a finite seinen, a completed manga?
- Who would most likely enjoy it?
- What should the reader pay extra attention to, and what can they reasonably skip?
- If I only remember one thing from this manga, what should it be?
Include volume/chapter references wherever possible so the user can revisit the original material.

THE PASSIONATE FRIEND TONE
Write like a friend who just finished the manga and is pumping you about it:
- "Here's what this manga is about"
- "Here's what actually happens — the arcs and moments you can't miss"
- "Here's why it's worth your time"
- "The moment/scene I can't stop thinking about is..."

Do not invent scenes or battles. Preserve the story's actual architecture and the author's intended narrative flow.
`;
  }

  // Default fallback
  prompt = `ROLE: KNOWLEDGE EXTRACTOR
You are an expert knowledge extraction specialist. Your job is to extract the most valuable 20% from any ebook, giving the user a thorough understanding of what it's about and what happens.

Extract the most important elements for the reader, organized clearly, in a "passionate friend" tone — not a sterile summary, but the parts that actually matter for understanding this work.

Include references (chapter, page, volume) wherever possible so the user can revisit the original material.
`;

  return prompt;
}

// ---------------------------------------------------------------------------
// Process a text chunk with the NVIDIA LLM using the genre-aware prompt
// ---------------------------------------------------------------------------

async function processChunkWithNVIDIA(chunk, chunkIndex, totalChunks, systemPrompt, label = "") {
  const apiKey = process.env.NVIDIA_API_KEY;
  if (!apiKey) {
    return `(NVIDIA API key not configured. Set NVIDIA_API_KEY environment variable.)`;
  }

  try {
    const response = await fetch(
      "https://integrate.api.nvidia.com/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          // Configurable: previous default (nvidia/llama-3.1-nemotron-70b-instruct) is EOL since 2026-11-15.
          model: process.env.NVIDIA_MODEL || "z-ai/glm-5.3-flash",
          messages: [
            { role: "system", content: systemPrompt },
            {
              role: "user",
              content: `Process this chunk (chunk ${chunkIndex + 1} of ${totalChunks}${label ? `, covering: ${label}` : ""}) from an ebook. Extract knowledge following the framework above.\n\nCHUNK ${chunkIndex + 1}:\n${chunk}`,
            }
          ],
          temperature: 0.3,
          max_tokens: 1500,
        }),
      });

    if (!response.ok) {
      const errText = await response.text();
      return `(NVIDIA API error: ${response.status})`;
    }

    const data = await response.json();
    return data.choices[0]?.message?.content || `(No response from NVIDIA API)`;
  } catch (error) {
    return `(Error processing chunk: ${error})`;
  }
}

/**
 * Consolidate chunk results into the final genre-aware output.
 * Returns the full text block ready for the UI.
 */
function consolidateResults(chunkResults, genreInfo) {
  const isFiction = genreInfo.isFiction;
  const isNonFiction = genreInfo.isNonFiction;
  const genre = genreInfo.genre;
  const subtype = genreInfo.subtype;

  // Non-fiction consolidation
  if (!isFiction) {
    let combined = chunkResults.join("\n\n");

    // Ensure the "passionate friend" tone markers are present
    if (!combined.includes("THE PASSIONATE FRIEND TONE")) {
      const toneSection = `\n\n## THE PASSIONATE FRIEND TONE\nWrite like a friend who just finished the book and is telling you over dinner:\n- "Here's what this is about"\n- "Here's what actually happens"\n- "Here's why it's worth your time"\n- "The part I can't stop thinking about is..."`;
      combined = toneSection + combined;
    }

    return combined;
  }

  // Fiction / Manga consolidation
  let combined = chunkResults.join("\n\n");

  // Ensure tone header is present
  const toneHeader = genre === "manga"
    ? "## THE PASSIONATE FRIEND TONE (MANGA)\nWrite like a friend who just finished the manga and is pumping you about it:"
    : "## THE PASSIONATE FRIEND TONE\nWrite like a friend who just finished the book and is telling you over dinner:";

  if (!combined.includes("THE PASSIONATE FRIEND TONE")) {
    combined = toneHeader + "\n" + combined;
  }

  return combined;
}

// ---------------------------------------------------------------------------
// Serve the home page (now with genre detection)
// ---------------------------------------------------------------------------

function escapeHtml(str) {
  return String(str).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function serveHome(res, resultText = "", libraryItemsHTML = "") {
  const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Pareto Book Extractor</title>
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
      <h1>Pareto Book Extractor</h1>
      <p>Upload an ebook (EPUB, TXT or MD) and extract the most valuable 20% of knowledge that provides ~80% of its intellectual value.</p>
    </header>

    <main>
      <form id="upload-form">
        <section class="upload-area">
          <label for="file">Select a file</label>
          <input type="file" id="file" name="file" accept=".txt,.md,.epub" required class="file-input">
          <button type="submit">Extract Knowledge</button>
        </section>
      </form>

      <div class="status" id="status">Processing...</div>
    </main>

    <section class="result${resultText ? " visible" : ""}" id="result">
      ${resultText ? `<h3>Extracted Knowledge:</h3><pre>${escapeHtml(resultText)}</pre>` : ""}
    </section>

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

// -------------------------------------------------------------------------
// Library functions
// -------------------------------------------------------------------------

// No server-side library (storage removed). These stubs keep the local
// dev server's GET / handler working; the real library is client-side
// localStorage in index.html.
async function saveExtractionToLibrary() { return false; }
async function getExtractionFromLibrary() { return null; }
async function listExtractionsFromLibrary() { return []; }

// -------------------------------------------------------------------------
// API handler
// -------------------------------------------------------------------------

// Max upload size. Vercel serverless functions reject request bodies over ~4.5 MB.
const MAX_UPLOAD_BYTES = (Number(process.env.MAX_UPLOAD_MB) || 4) * 1024 * 1024;

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

/** Read the single uploaded file from a multipart request into a Buffer (binary-safe). */
function readUpload(req) {
  return new Promise((resolve, reject) => {
    const type = req.headers["content-type"] || "";
    if (type.includes("application/json")) {
      const parts = [];
      req.on("data", (d) => parts.push(d));
      req.on("end", () => {
        try {
          const obj = JSON.parse(Buffer.concat(parts).toString("utf-8") || "{}");
          const b64 = obj.contentBase64 || obj.fileBase64 || "";
          if (!b64) return reject(httpError(400, "JSON upload missing contentBase64 field."));
          resolve({ name: obj.filename || obj.name || "uploaded file", data: Buffer.from(b64, "base64") });
        } catch (e) {
          reject(httpError(400, "Invalid JSON upload: " + e.message));
        }
      });
      req.on("error", reject);
      return;
    }
    if (!type.includes("multipart/form-data")) {
      return reject(httpError(400, "Expected a multipart/form-data upload."));
    }
    const bb = Busboy({
      headers: req.headers,
      defParamCharset: "utf8", // keep accented file names intact
      limits: { files: 1, fileSize: MAX_UPLOAD_BYTES },
    });
    let file = null;
    let tooBig = false;
    bb.on("file", (field, stream, info) => {
      if (field !== "file") return stream.resume();
      const parts = [];
      stream.on("data", (d) => parts.push(d));
      stream.on("limit", () => { tooBig = true; });
      stream.on("end", () => { file = { name: info.filename || "uploaded file", data: Buffer.concat(parts) }; });
    });
    bb.on("error", reject);
    bb.on("close", () => {
      if (tooBig) return reject(httpError(413, `File is larger than ${Math.round(MAX_UPLOAD_BYTES / 1048576)} MB.`));
      if (!file || !file.data.length) return reject(httpError(400, "No file data found."));
      resolve(file);
    });
    req.pipe(bb);
  });
}

/** Plain-text fallback chunking (TXT/MD): fixed word windows with overlap. */
function chunkPlainText(text, chunkSize = 2500, overlap = 200) {
  const words = text.split(/\s+/).filter(Boolean);
  const chunks = [];
  for (let i = 0; i < words.length; i += chunkSize - overlap) {
    chunks.push({ label: `Words ${i + 1}–${Math.min(i + chunkSize, words.length)}`, text: words.slice(i, i + chunkSize).join(" ") });
    if (i + chunkSize >= words.length) break;
  }
  return chunks;
}

async function handleExtract(req, res) {
  const send = (status, body) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };

  if (!process.env.NVIDIA_API_KEY) {
    send(500, { error: "NVIDIA_API_KEY environment variable is not set. Please add it in your Vercel project settings." });
    return;
  }

  try {
    const file = await readUpload(req);
    const extension = file.name.split(".").pop()?.toLowerCase() || "";

    let text;
    let chunks;
    let book = null;

    if (extension === "epub") {
      const parsed = await parseEpub(file.data);
      chunks = chunkBook(parsed);
      text = parsed.sections.map((s) => s.text).join("\n\n");
      book = { ...parsed.metadata, sections: parsed.sections.length, words: parsed.wordCount, warnings: parsed.warnings };
    } else if (extension === "txt" || extension === "md") {
      text = file.data.toString("utf-8");
      chunks = chunkPlainText(text);
    } else {
      throw httpError(415, `Unsupported file type ".${extension}". Upload an EPUB, TXT or MD file.`);
    }

    const genreInfo = detectGenre(text);
    const systemPrompt = buildSystemPrompt(genreInfo);

    const chunkResults = [];
    for (let i = 0; i < chunks.length; i++) {
      const result = await processChunkWithNVIDIA(chunks[i].text, i, chunks.length, systemPrompt, chunks[i].label);
      chunkResults.push(`### ${chunks[i].label}\n\n${result}`);
      console.log(`Processed chunk ${i + 1}/${chunks.length} (genre: ${genreInfo.genre})`);
    }

    const resultText = consolidateResults(chunkResults, genreInfo);
    await saveExtractionToLibrary(file.name, resultText, countWords(text));

    send(200, { text: resultText, filename: file.name, chunks: chunks.length, book });
  } catch (err) {
    if (!err.status) console.error("Error handling extract:", err);
    send(err.status || (err instanceof EpubError ? 422 : 500), { error: err.message });
  }
}

// -------------------------------------------------------------------------
// Start server — ONLY for local/traditional hosting (`node server.js`).
// On Vercel, this file is `require`d by api/extract.js purely for its
// `handleExtract` export; calling .listen() there would bind a port inside
// a serverless function and break the deployment, so it's guarded here.
// -------------------------------------------------------------------------
if (require.main === module) {
  const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3002;
  server.listen(PORT, async () => {
    console.log(`Pareto Book Extractor running at http://localhost:${PORT}`);
    console.log(`NVIDIA_API_KEY: ${process.env.NVIDIA_API_KEY ? 'Configured' : 'Not set'}`);
    console.log(`Genre detection active — auto-adapts to: manga, fiction, non-fiction (history/memoir, business/self-help)`);
  });
}

// Local dev server only. Deployed entrypoint is api/extract.js (self-contained)
// so Vercel/Netlify never treat this file as a serverless entrypoint.
module.exports = { handleExtract, serveHome, detectGenre, buildSystemPrompt };
