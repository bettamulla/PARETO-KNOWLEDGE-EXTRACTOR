// Next.js App Router API route for /api/extract
// Handles multipart file upload, genre detection, and NVIDIA LLM extraction

import { detectGenre, buildSystemPrompt, processChunkWithNVIDIA, consolidateResults, extractTextFromEPUB } from "../../../server.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req) {
  try {
    const contentType = req.headers.get("content-type") || "";
    if (!contentType.includes("multipart/form-data")) {
      return Response.json({ error: "Missing multipart/form-data header" }, { status: 400 });
    }

    const formData = await req.formData();
    const file = formData.get("file");

    if (!file || !(file instanceof File)) {
      return Response.json({ error: "No file data found" }, { status: 400 });
    }

    const fileName = file.name || "uploaded file";
    const extension = fileName.split(".").pop()?.toLowerCase() || "";
    const arrayBuffer = await file.arrayBuffer();
    const fileDataBuf = Buffer.from(arrayBuffer);

    let text;
    if (extension === "pdf") {
      text = `(PDF text extraction placeholder. Please upload .txt or .md files, or convert PDF to text first.)`;
    } else if (extension === "epub") {
      text = await extractTextFromEPUB(fileDataBuf);
    } else {
      text = fileDataBuf.toString("utf-8");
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

    return Response.json({
      text: resultText,
      wordCount,
      genre: genreInfo.genre,
      fileName,
    });
  } catch (err) {
    console.error("Error handling extract:", err);
    return Response.json({ error: err.message || "Internal server error" }, { status: 500 });
  }
}
