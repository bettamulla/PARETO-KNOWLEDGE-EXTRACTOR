const { createServer } = require("http");
const { parse } = require("url");
const { readFile, writeFile } = require("fs").promises;
const path = require("path");
const os = require("os");

// Simple genre detection for the frontend (client-side)
// This runs in the browser to give users a preview of what genre was detected

function detectGenrePreview(textSnippet) {
  const lower = (textSnippet || "").toLowerCase();
  
  // Quick heuristics
  const dialogueRatio = (lower.match(/"/g) || []).length / Math.max(textSnippet.split(/\s+/).length, 1);
  const fictionScore = (textSnippet.match(/[A-Z][a-z]+ [A-Z][a-z]+/g) || []).length;
  const hasBulleted = /^\s*[-*•]\s/.test(textSnippet.substring(0, 2000));
  const historyKeywords = lower.match(/\b(century|era|ancient|war)\b/g);
  
  let isFiction = dialogueRatio > 0.08 && fictionScore > 5;
  let genre = "non-fiction";
  let subtype = "business|self-help";
  
  if (!isFiction && hasBulleted) {
    genre = "non-fiction";
    subtype = "business|self-help";
    if (historyKeywords && historyKeywords.length > 0) {
      subtype = "history|memoir";
    }
  } else if (isFiction) {
    genre = "fiction";
    subtype = "novel";
    if (lower.includes("magic") || lower.includes("kingdom") || lower.includes("empire")) {
      subtype = "fantasy|sci-fi";
    }
  }
  
  return { genre, subtype, isFiction };
}

// Build a genre-aware system prompt preview (for display purposes only)
function buildSystemPromptPreview(genreInfo) {
  const { genre, subtype, isFiction } = genreInfo;
  
  if (!isFiction) {
    if (subtype === "history|memoir") {
      return "NON-FICTION (HISTORY/MEMOIR): Focus on narrative, key figures, turning points, themes, and memorable takeaways. Write like a passionate friend sharing over dinner.";
    }
    if (subtype === "business|self-help") {
      return "NON-FICTION (BUSINESS/SELF-HELP): Focus on core thesis, vital 20%, actionable insights, frameworks, and practical takeaways.";
    }
    return "NON-FICTION: Generic business/self-help extraction prompt.";
  }
  
  if (isFiction) {
    if (subtype && subtype.includes("fantasy|sci-fi")) {
      return "FICTION (FANTASY/SCI-FI): Focus on core narrative, character arcs, world-building essentials, themes, and what stays with you.";
    }
    return "FICTION (NOVEL/STORY): Focus on core narrative, plot beats, character development, themes, and reader's guide.";
  }
  
  if (genre === "manga") {
    return "MANGA/COMICS: Focus on story arcs, key moments, power system, character growth, thematic core, and reader's guide.";
  }
  
  return "EXTRACTION: Genre-aware extraction active.";
}

// When the page loads, we can show a preview, but the full detection happens on the server
module.exports = { detectGenrePreview, buildSystemPromptPreview };