"use strict";
/**
 * EPUB parser: Buffer in, structured book out. No filesystem, no native deps,
 * so it runs the same locally and in a Vercel function.
 *
 *   const { parseEpub, chunkBook } = require("./epub-parser");
 *   const book   = await parseEpub(buffer);   // { metadata, sections, wordCount, skipped, warnings }
 *   const chunks = chunkBook(book);           // [{ index, label, text, wordCount, sections }]
 *
 * CLI:  node epub-parser.js book.epub
 *
 * Design notes (all learned from real files, e.g. Calibre conversions):
 *  - Reading order comes from the OPF spine, never from file names.
 *  - TOC entries often point at #fragments INSIDE a few huge files, so the
 *    book is flattened into one paragraph stream and cut at the TOC anchors.
 *  - TOC labels are sometimes damaged (accents stripped); where the anchor's
 *    own text matches the label, that text is used as the title instead.
 *  - Inline contents pages ("Índice ..... 157") are detected and dropped.
 */

const JSZip = require("jszip");
const { parseDocument } = require("htmlparser2");
const posix = require("path").posix;

class EpubError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "EpubError";
    this.code = code; // NOT_ZIP | DRM | NO_CONTAINER | NO_OPF | NO_CONTENT
  }
}

// ---------------------------------------------------------------- utilities

const BLOCK_TAGS = new Set([
  "p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "li", "ul", "ol", "dl", "dt", "dd",
  "blockquote", "section", "article", "aside", "header", "footer", "figure",
  "figcaption", "table", "tr", "pre", "hr", "body", "nav", "main", "details", "summary",
]);
const SKIP_TAGS = new Set(["head", "script", "style", "svg", "noscript"]);
const FONT_ENCRYPTION = new Set([
  "http://www.idpf.org/2008/embedding", // IDPF font obfuscation
  "http://ns.adobe.com/pdf/enc#RC",     // Adobe font obfuscation
]);

const local = (name) => (name || "").replace(/^.*:/, "").toLowerCase();
const attr = (node, name) => {
  if (!node || !node.attribs) return "";
  if (name in node.attribs) return node.attribs[name];
  const k = Object.keys(node.attribs).find((a) => a.toLowerCase() === name);
  return k ? node.attribs[k] : "";
};
const isTag = (n, name) => n.type === "tag" && (name ? local(n.name) === name : true);
const kids = (n) => n.children || [];

function walkTree(node, fn) {
  fn(node);
  for (const c of kids(node)) walkTree(c, fn);
}
function findAll(root, name) {
  const out = [];
  walkTree(root, (n) => { if (isTag(n, name)) out.push(n); });
  return out;
}
function textOf(node) {
  let s = "";
  walkTree(node, (n) => { if (n.type === "text") s += n.data; });
  return s.replace(/\s+/g, " ").trim();
}

function decodeBytes(buf) {
  let enc = "utf-8";
  if (buf[0] === 0xff && buf[1] === 0xfe) enc = "utf-16le";
  else if (buf[0] === 0xfe && buf[1] === 0xff) enc = "utf-16be";
  else {
    const head = buf.subarray(0, 300).toString("latin1");
    const m = head.match(/<\?xml[^>]*encoding=["']([\w.-]+)["']/i) ||
              head.match(/<meta[^>]*charset=["']?([\w.-]+)/i);
    if (m) enc = m[1];
  }
  try { return new TextDecoder(enc).decode(buf); }
  catch { return new TextDecoder("utf-8").decode(buf); }
}

function tidy(s) {
  return s
    .replace(/[­​﻿]/g, "") // soft hyphen, zero-width space, BOM
    .replace(/[ \t\r\f\v  -   　]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

const CJK = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}";
const WORD_RE = new RegExp(`[${CJK}]|[^\\s${CJK}]+`, "gu");
function countWords(text) {
  return (text.match(WORD_RE) || []).length;
}

/** Lowercase, strip diacritics and everything but letters/digits. */
function norm(s) {
  return s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}
function isSubsequence(small, big) {
  let i = 0;
  for (let j = 0; j < big.length && i < small.length; j++) if (small[i] === big[j]) i++;
  return i === small.length;
}

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}
function resolveHref(baseFile, href) {
  const [p, frag] = href.split("#");
  const file = p ? posix.normalize(posix.join(posix.dirname(baseFile), safeDecode(p))) : baseFile;
  return { file, fragment: frag ? safeDecode(frag) : "" };
}

// ------------------------------------------------------------ container/OPF

async function readText(zip, filePath) {
  const direct = zip.file(filePath);
  const entry = direct || zip.file(new RegExp(`^${filePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"))[0];
  if (!entry) return null;
  return decodeBytes(await entry.async("nodebuffer"));
}

function parseXml(str) {
  return parseDocument(str, { xmlMode: true });
}

async function readPackage(zip) {
  const containerXml = await readText(zip, "META-INF/container.xml");
  if (!containerXml) throw new EpubError("NO_CONTAINER", "Not a valid EPUB: META-INF/container.xml is missing.");
  const root = findAll(parseXml(containerXml), "rootfile")[0];
  const opfPath = root && attr(root, "full-path");
  if (!opfPath) throw new EpubError("NO_OPF", "Not a valid EPUB: no package (OPF) file declared.");
  const opfXml = await readText(zip, safeDecode(opfPath));
  if (!opfXml) throw new EpubError("NO_OPF", `Not a valid EPUB: package file "${opfPath}" is missing.`);

  const doc = parseXml(opfXml);
  const metaEl = findAll(doc, "metadata")[0];
  const meta = (name) => (metaEl ? findAll(metaEl, name).map(textOf).filter(Boolean) : []);

  const manifest = new Map();
  for (const item of findAll(doc, "item")) {
    manifest.set(attr(item, "id"), {
      id: attr(item, "id"),
      file: resolveHref(opfPath, attr(item, "href")).file,
      type: attr(item, "media-type"),
      properties: attr(item, "properties"),
    });
  }
  const spineEl = findAll(doc, "spine")[0];
  const spine = spineEl
    ? findAll(spineEl, "itemref").map((r) => ({ idref: attr(r, "idref"), linear: attr(r, "linear") }))
    : [];

  return {
    opfPath,
    manifest,
    spine,
    tocId: spineEl ? attr(spineEl, "toc") : "",
    metadata: {
      title: meta("title")[0] || "",
      author: meta("creator").join(", "),
      language: (meta("language")[0] || "").toLowerCase(),
      description: meta("description")[0] || "",
      identifier: meta("identifier")[0] || "",
    },
  };
}

async function checkDrm(zip) {
  const xml = await readText(zip, "META-INF/encryption.xml");
  if (!xml) return;
  const algos = findAll(parseXml(xml), "encryptionmethod").map((n) => attr(n, "algorithm"));
  if (algos.some((a) => a && !FONT_ENCRYPTION.has(a))) {
    throw new EpubError("DRM", "This EPUB is DRM-protected, so its text cannot be read. Use a DRM-free copy.");
  }
}

// --------------------------------------------------------------------- TOC

function parseNcx(xml, ncxFile) {
  const out = [];
  const visit = (navPoint, depth) => {
    const label = kids(navPoint).find((n) => isTag(n, "navlabel"));
    const content = kids(navPoint).find((n) => isTag(n, "content"));
    if (content && attr(content, "src")) {
      const { file, fragment } = resolveHref(ncxFile, attr(content, "src"));
      out.push({ title: label ? textOf(label) : "", file, fragment, depth });
    }
    for (const c of kids(navPoint)) if (isTag(c, "navpoint")) visit(c, depth + 1);
  };
  const map = findAll(parseXml(xml), "navmap")[0];
  if (map) for (const c of kids(map)) if (isTag(c, "navpoint")) visit(c, 1);
  return out;
}

function parseNav(xml, navFile) {
  const out = [];
  const doc = parseXml(xml);
  const navs = findAll(doc, "nav");
  const nav = navs.find((n) => /\btoc\b/.test(attr(n, "epub:type"))) || navs[0];
  if (!nav) return out;
  const visitList = (list, depth) => {
    for (const li of kids(list)) {
      if (!isTag(li, "li")) continue;
      const head = kids(li).find((n) => isTag(n, "a") || isTag(n, "span"));
      if (head && isTag(head, "a") && attr(head, "href")) {
        const { file, fragment } = resolveHref(navFile, attr(head, "href"));
        out.push({ title: textOf(head), file, fragment, depth });
      }
      for (const sub of kids(li)) if (isTag(sub, "ol") || isTag(sub, "ul")) visitList(sub, depth + 1);
    }
  };
  const top = kids(nav).find((n) => isTag(n, "ol") || isTag(n, "ul"));
  if (top) visitList(top, 1);
  return out;
}

async function readToc(zip, pkg) {
  const items = [...pkg.manifest.values()];
  const navItem = items.find((i) => /\bnav\b/.test(i.properties));
  if (navItem) {
    const xml = await readText(zip, navItem.file);
    const toc = xml ? parseNav(xml, navItem.file) : [];
    if (toc.length) return toc;
  }
  const ncxItem = pkg.manifest.get(pkg.tocId) || items.find((i) => i.type === "application/x-dtbncx+xml");
  if (ncxItem) {
    const xml = await readText(zip, ncxItem.file);
    if (xml) return parseNcx(xml, ncxItem.file);
  }
  return [];
}

// ------------------------------------------------------------ content docs

/** Flatten one XHTML/HTML document into paragraph blocks + anchor positions. */
function extractBlocks(html) {
  const dom = parseDocument(html, { recognizeSelfClosing: true });
  const blocks = [];
  const anchors = new Map(); // id -> index of the block that starts at/after it
  let buf = "";
  let linkChars = 0;
  let totalChars = 0;
  let inLink = 0;

  const flush = () => {
    const t = tidy(buf);
    buf = "";
    if (t) blocks.push(t);
  };

  const visit = (node) => {
    if (node.type === "text") {
      buf += node.data;
      const n = node.data.replace(/\s+/g, "").length;
      totalChars += n;
      if (inLink) linkChars += n;
      return;
    }
    if (node.type !== "tag") return;
    const name = local(node.name);
    if (SKIP_TAGS.has(name)) return;

    const isBlock = BLOCK_TAGS.has(name);
    if (isBlock) flush();
    const id = attr(node, "id") || (name === "a" ? attr(node, "name") : "");
    if (id && !anchors.has(id)) anchors.set(id, blocks.length);

    if (name === "br") { buf += "\n"; return; }
    if (name === "img") return;
    const isLink = name === "a" && attr(node, "href");
    if (isLink) inLink++;
    for (const c of kids(node)) visit(c);
    if (isLink) inLink--;
    if (isBlock) flush();
    else if (name === "td" || name === "th") buf += " ";
  };

  for (const c of kids(dom)) visit(c);
  flush();
  return { blocks, anchors, linkChars, totalChars };
}

/** Returns a reason string if this document is a table of contents, else "". */
function contentsReason(doc) {
  const n = doc.blocks.length;
  if (n < 3) return "";
  const avgLen = doc.blocks.reduce((s, b) => s + b.length, 0) / n;
  if (avgLen < 80 && doc.totalChars && doc.linkChars / doc.totalChars > 0.6) return "contents page (links)";
  if (n >= 5) {
    const tocLike = doc.blocks.filter(
      (b) => b.length < 140 && (/(\.{3,}|…+|·{3,})\s*\d+\s*$/.test(b) || /\s\d{1,4}\s*$/.test(b))
    ).length;
    if (tocLike / n >= 0.6) return "contents page (page numbers)";
  }
  return "";
}

// ----------------------------------------------------------------- parseEpub

/**
 * @param {Buffer|Uint8Array|ArrayBuffer} data
 * @returns {Promise<{metadata:object, sections:Array, wordCount:number, skipped:Array, warnings:string[]}>}
 */
async function parseEpub(data) {
  let zip;
  try {
    zip = await JSZip.loadAsync(data);
  } catch {
    throw new EpubError("NOT_ZIP", "This file is not a valid EPUB (it could not be opened as a zip archive).");
  }
  await checkDrm(zip);
  const pkg = await readPackage(zip);
  const warnings = [];
  const skipped = [];

  // 1. Read every spine document, in reading order.
  const docs = [];
  for (const ref of pkg.spine) {
    const item = pkg.manifest.get(ref.idref);
    if (!item) continue;
    if (!/html|xml/.test(item.type) || item.type === "application/x-dtbncx+xml") continue;
    if (ref.linear === "no") { skipped.push({ file: item.file, reason: "non-linear spine item" }); continue; }
    const html = await readText(zip, item.file);
    if (html == null) { warnings.push(`Spine item missing from archive: ${item.file}`); continue; }
    const parsed = extractBlocks(html);
    const reason = contentsReason(parsed);
    if (reason) { skipped.push({ file: item.file, reason }); continue; }
    docs.push({ file: item.file, ...parsed });
  }

  // 2. Flatten into one paragraph stream, remembering where anchors landed.
  const stream = [];
  const docStart = new Map();
  const anchorPos = new Map();
  for (const d of docs) {
    const offset = stream.length;
    docStart.set(d.file, offset);
    for (const [id, rel] of d.anchors) anchorPos.set(`${d.file}#${id}`, offset + rel);
    for (const b of d.blocks) stream.push({ text: b, file: d.file });
  }
  if (!stream.length) {
    throw new EpubError(
      "NO_CONTENT",
      "No readable text found. This EPUB may be image-only (e.g. manga or a fixed-layout scan); text extraction needs a text-based EPUB."
    );
  }

  // 3. Cut the stream at TOC anchors.
  const toc = await readToc(zip, pkg);
  let entries = [];
  let unresolved = 0;
  for (const e of toc) {
    const pos = e.fragment
      ? anchorPos.get(`${e.file}#${e.fragment}`) ?? docStart.get(e.file)
      : docStart.get(e.file);
    if (pos == null || pos >= stream.length) { unresolved++; continue; }
    entries.push({ ...e, pos });
  }
  entries.sort((a, b) => a.pos - b.pos); // stable
  entries = entries.filter((e, i) => i === 0 || e.pos !== entries[i - 1].pos);
  if (unresolved) warnings.push(`${unresolved} table-of-contents entries pointed at skipped or missing content.`);

  let sections;
  if (entries.length >= 2) {
    if (entries[0].pos > 0) entries.unshift({ title: "Front matter", depth: 1, pos: 0, synthetic: true });
    sections = entries.map((e, i) => {
      const end = i + 1 < entries.length ? entries[i + 1].pos : stream.length;
      let paragraphs = stream.slice(e.pos, end).map((b) => b.text);
      let title = (e.title || "").trim();
      const first = paragraphs[0] || "";
      if (!e.synthetic && first && first.length <= 120) {
        const a = norm(title), b = norm(first);
        // TOC labels can have lost characters; accept the on-page text when it contains the label.
        if (!a || a === b || (a.length >= b.length * 0.7 && isSubsequence(a, b))) {
          title = first.replace(/\s*\n\s*/g, " ");
          paragraphs = paragraphs.slice(1); // the heading is the title, not body text
        }
      }
      return { title: title || `Section ${i + 1}`, depth: e.depth, paragraphs, source: "toc" };
    });
  } else {
    if (toc.length) warnings.push("Table of contents could not be mapped to the text; split by file instead.");
    sections = docs.map((d, i) => {
      let paragraphs = d.blocks.slice();
      let title = "";
      if (paragraphs[0] && paragraphs[0].length <= 100) title = paragraphs.shift();
      return { title: title || `Part ${i + 1}`, depth: 1, paragraphs, source: "spine" };
    });
  }

  sections = sections.map((s, i) => {
    const text = s.paragraphs.join("\n\n");
    return { index: i, title: s.title, depth: s.depth, source: s.source, paragraphs: s.paragraphs, text, wordCount: countWords(text) };
  });

  return {
    metadata: pkg.metadata,
    sections,
    wordCount: sections.reduce((n, s) => n + s.wordCount, 0),
    skipped,
    warnings,
  };
}

// ------------------------------------------------------------------ chunking

function splitLongParagraph(p, maxWords) {
  if (countWords(p) <= maxWords) return [p];
  const sentences = p.split(/(?<=[.!?。！？])\s+/);
  const out = [];
  let cur = [];
  let n = 0;
  for (const s of sentences) {
    const w = countWords(s);
    if (n + w > maxWords && cur.length) { out.push(cur.join(" ")); cur = []; n = 0; }
    cur.push(s);
    n += w;
  }
  if (cur.length) out.push(cur.join(" "));
  return out;
}

/**
 * Pack sections into LLM-sized chunks that respect chapter boundaries:
 * small sections are merged together, oversized ones are split at paragraph breaks.
 * Each chunk's text carries "## Title" headings so the model can cite chapters.
 */
function chunkBook(book, { targetWords = 2500, maxWords = 3500, minSectionWords = 60 } = {}) {
  // Units: a whole section, or one part of an oversized section.
  const units = [];
  for (const s of book.sections) {
    if (s.wordCount <= maxWords) {
      units.push({ title: s.title, words: s.wordCount, body: s.text });
      continue;
    }
    const paras = s.paragraphs.flatMap((p) => splitLongParagraph(p, maxWords));
    const parts = Math.ceil(s.wordCount / targetWords);
    const goal = s.wordCount / parts;
    let cur = [];
    let n = 0;
    let part = 1;
    const emit = () => {
      units.push({ title: `${s.title} (part ${part++}/${parts})`, words: n, body: cur.join("\n\n") });
      cur = []; n = 0;
    };
    for (const p of paras) {
      const w = countWords(p);
      if (n >= goal && part < parts) emit();
      cur.push(p);
      n += w;
    }
    if (cur.length) emit();
  }

  // Greedy packing.
  const groups = [];
  let g = null;
  for (const u of units) {
    if (g && g.words + u.words <= targetWords * 1.2) { g.units.push(u); g.words += u.words; }
    else { g = { units: [u], words: u.words }; groups.push(g); }
  }

  return groups.map((grp, i) => {
    const main = grp.units.filter((u) => u.words >= minSectionWords);
    const named = (main.length ? main : grp.units).map((u) => u.title);
    return {
      index: i,
      label: named.length > 3 ? `${named[0]} … ${named[named.length - 1]}` : named.join(" / "),
      sections: grp.units.map((u) => u.title),
      text: grp.units.map((u) => `## ${u.title}\n\n${u.body}`.trim()).join("\n\n"),
      wordCount: grp.words,
    };
  });
}

// ------------------------------------------------------- other formats
// MOBI / AZW3 (PalmDOC), PDF (unpdf), DOCX (mammoth), HTML, RTF, FB2.
// All return the same shape as parseEpub: { metadata, sections, wordCount,
// skipped, warnings } with sections [{index,title,depth,source,paragraphs,
// text,wordCount}], so chunkBook and callers work unchanged.

function finalizeBook(metadata, rawSections, warnings = []) {
  const sections = rawSections
    .map((s, i) => {
      const text = tidy(String(s.text || ""));
      return text ? {
        index: i, title: tidy(String(s.title || `Section ${i + 1}`)) || `Section ${i + 1}`,
        depth: s.depth || 1, source: s.source || "file",
        paragraphs: text.split("\n\n").filter(Boolean), text, wordCount: countWords(text),
      } : null;
    })
    .filter(Boolean)
    .map((s, i) => ({ ...s, index: i }));
  const wordCount = sections.reduce((n, s) => n + s.wordCount, 0);
  if (!sections.length || wordCount === 0) {
    throw new EpubError("NO_CONTENT", "No extractable text found in this file. PDFs that are scanned images need a text layer (OCR) first.");
  }
  return { metadata: metadata || {}, sections, wordCount, skipped: [], warnings };
}

function decodeBasicEntities(s) {
  return String(s)
    .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">").replace(/&quot;/gi, '"').replace(/&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n) || 0))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16) || 0));
}
const stripTags = (frag) => decodeBasicEntities(String(frag).replace(/<[^>]+>/g, " "));

function sectionsFromHtml(html) {
  const docs = String(html).split(/(?=<\?xml[\s\S]*?<html)/i).filter((d) => /<html[\s>]/i.test(d));
  const sourceDocs = docs.length ? docs : [String(html)];
  const sections = [];
  for (const doc of sourceDocs) {
    const tm = doc.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const docTitle = tm ? tidy(stripTags(tm[1])) : "";
    let curTitle = docTitle || "Document";
    let last = 0;
    const push = (title, chunk) => {
      const text = extractBlocks(chunk).blocks.join("\n\n");
      if (text) sections.push({ title: title || docTitle || "Document", text });
    };
    const re = /<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/gi;
    let m;
    while ((m = re.exec(doc))) {
      push(curTitle, doc.slice(last, m.index));
      curTitle = tidy(stripTags(m[1])) || curTitle;
      last = re.lastIndex;
    }
    push(curTitle, doc.slice(last));
  }
  return sections;
}

// --- MOBI / AZW3 -----------------------------------------------------------
const u16be = (b, o) => b.readUInt16BE(o);
const u32be = (b, o) => b.readUInt32BE(o);

function decompressPalmDoc(data) {
  const out = [];
  for (let i = 0; i < data.length; i++) {
    const byte = data[i];
    if (byte === 0) out.push(0);
    else if (byte <= 8) {
      const end = i + byte;
      for (let j = i + 1; j <= end && j < data.length; j++) out.push(data[j]);
      i = end;
    } else if (byte <= 0x7f) out.push(byte);
    else if (byte <= 0xbf) {
      if (i + 1 >= data.length) break;
      const v = (byte << 8) | data[i + 1];
      i++;
      const distance = (v & 0x3fff) >>> 3;
      const length = (v & 7) + 3;
      for (let j = 0; j < length; j++) {
        const idx = out.length - distance;
        out.push(idx >= 0 ? out[idx] : 32);
      }
    } else out.push(32, byte ^ 0x80);
  }
  return Buffer.from(out);
}

function parseMobi(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (buf.length < 84) throw new EpubError("NOT_MOBI", "This file is too small to be a MOBI/AZW3 ebook.");
  const numRecords = u16be(buf, 76);
  if (!numRecords || 78 + numRecords * 8 > buf.length) {
    throw new EpubError("NOT_MOBI", "This file is not a valid MOBI/AZW3 ebook (bad PalmDB header).");
  }
  const offsets = [];
  for (let i = 0; i < numRecords; i++) offsets.push(u32be(buf, 78 + i * 8));
  const r0 = offsets[0];
  if (!r0 || r0 >= buf.length) throw new EpubError("NOT_MOBI", "This MOBI/AZW3 file has a corrupt record table.");
  const compression = u16be(buf, r0);
  const textLength = u32be(buf, r0 + 4);
  const numTextRecords = u16be(buf, r0 + 8);
  const recordSize = u16be(buf, r0 + 10);
  const encryption = u16be(buf, r0 + 12);
  if (encryption !== 0) {
    throw new EpubError("DRM", "This MOBI/AZW3 file is DRM-encrypted. Encrypted Kindle books cannot be parsed — use a DRM-free copy.");
  }
  if (buf.toString("latin1", r0 + 16, r0 + 20) !== "MOBI") {
    throw new EpubError("NOT_MOBI", "This file is not a valid MOBI/AZW3 ebook (missing MOBI header).");
  }
  const encoding = u32be(buf, r0 + 28);
  const recEnd = (i) => (i + 1 < offsets.length ? offsets[i + 1] : buf.length);
  const chunks = [];
  if (compression === 1) {
    for (let i = 1; i <= numTextRecords && i < offsets.length; i++) chunks.push(buf.subarray(offsets[i], recEnd(i)));
  } else if (compression === 2) {
    for (let i = 1; i <= numTextRecords && i < offsets.length; i++) {
      const dec = decompressPalmDoc(buf.subarray(offsets[i], recEnd(i)));
      chunks.push(recordSize ? dec.subarray(0, recordSize) : dec);
    }
  } else if (compression === 17480) {
    throw new EpubError("UNSUPPORTED", "This MOBI/AZW3 file uses Huffman (CDIC) compression, which is not supported. Try converting it to EPUB first.");
  } else {
    throw new EpubError("UNSUPPORTED", "Unknown MOBI compression type " + compression + ".");
  }
  let bytes = Buffer.concat(chunks);
  if (textLength > 0 && bytes.length > textLength) bytes = bytes.subarray(0, textLength);
  const decoder = new TextDecoder(encoding === 1252 ? "windows-1252" : "utf-8");
  const html = decoder.decode(bytes);
  const title = buf.toString("utf8", 0, 32).split("\0")[0].replace(/_/g, " ").trim();
  return finalizeBook({ title: title || "MOBI ebook", format: "mobi" }, sectionsFromHtml(html));
}

// --- PDF -------------------------------------------------------------------
async function parsePdf(data) {
  let mod;
  try {
    mod = await import("unpdf");
  } catch (e) {
    throw new EpubError("UNSUPPORTED", "PDF parser unavailable: " + e.message);
  }
  let result;
  try {
    result = await mod.extractText(new Uint8Array(Buffer.from(data)));
  } catch (e) {
    throw new EpubError("BAD_PDF", "Could not parse this PDF: " + e.message);
  }
  const pages = Array.isArray(result.text) ? result.text : [result.text];
  return finalizeBook(
    { title: "PDF document", format: "pdf", pages: result.totalPages },
    pages.map((t, i) => ({ title: `Page ${i + 1}`, text: String(t || "") }))
  );
}

// --- DOCX ------------------------------------------------------------------
async function parseDocx(data) {
  let mammoth;
  try {
    mammoth = require("mammoth");
  } catch (e) {
    throw new EpubError("UNSUPPORTED", "DOCX parser unavailable: " + e.message);
  }
  let value;
  try {
    value = (await mammoth.extractRawText({ buffer: Buffer.from(data) })).value;
  } catch (e) {
    throw new EpubError("BAD_DOCX", "Could not parse this DOCX file: " + e.message);
  }
  return finalizeBook({ title: "Word document", format: "docx" }, [{ title: "Document", text: value }]);
}

// --- RTF -------------------------------------------------------------------
function parseRtf(data) {
  let s = Buffer.from(data).toString("latin1");
  s = s.replace(/\\'([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  s = s.replace(/\\par\b/g, "\n\n").replace(/\\line\b/g, "\n").replace(/\\tab\b/g, "\t");
  // Drop destination groups (font/color tables, headers, pictures...).
  let prev;
  do {
    prev = s;
    s = s.replace(/\{\\[*]?\s*\\(?:fonttbl|colortbl|stylesheet|info|header|footer|pict|object|themedata|datastore)[^{}]*\}/gi, "");
  } while (s !== prev);
  s = s.replace(/\\[a-zA-Z]+-?\d*\s?/g, "");
  s = s.replace(/[{}\\]/g, "");
  s = decodeBasicEntities(s).replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n");
  return finalizeBook({ title: "RTF document", format: "rtf" }, [{ title: "Document", text: s }]);
}

// --- FB2 -------------------------------------------------------------------
async function parseFb2(data) {
  const buf = Buffer.from(data);
  let xml;
  if (buf[0] === 0x50 && buf[1] === 0x4b) {
    const zip = await JSZip.loadAsync(buf);
    let entry = null;
    zip.forEach((name, f) => { if (!entry && /\.fb2$/i.test(name)) entry = f; });
    if (!entry) zip.forEach((name, f) => { if (!entry && /\.xml$/i.test(name)) entry = f; });
    if (!entry) throw new EpubError("BAD_FB2", "No FB2/XML document found inside this zip.");
    xml = await entry.async("text");
  } else {
    xml = decodeBytes(buf);
  }
  const chunks = xml.split(/<section\b[^>]*>/i).slice(1);
  const sections = chunks.length
    ? chunks.map((c) => {
        const body = c.replace(/<\/section>[\s\S]*$/, "");
        const tm = body.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
        const withoutTitle = body.replace(/<title[^>]*>[\s\S]*?<\/title>/i, "");
        return { title: tm ? tidy(stripTags(tm[1])) : "Section", text: extractBlocks(withoutTitle).blocks.join("\n\n") };
      })
    : [{ title: "Book", text: extractBlocks(xml).blocks.join("\n\n") }];
  return finalizeBook({ title: "FB2 ebook", format: "fb2" }, sections);
}

// --- unified entry point -----------------------------------------------------
const SUPPORTED_EXT = new Set([
  "epub", "pdf", "mobi", "azw3", "azw", "prc", "docx", "html", "htm", "xhtml", "rtf", "fb2", "txt", "md",
]);

async function parseBookBuffer(data, filename = "") {
  const ext = String(filename).split(".").pop()?.toLowerCase() || "";
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  switch (ext) {
    case "epub": return parseEpub(buf);
    case "pdf": return parsePdf(buf);
    case "mobi": case "azw3": case "azw": case "prc": return parseMobi(buf);
    case "docx": return parseDocx(buf);
    case "fb2": return parseFb2(buf);
    case "rtf": return parseRtf(buf);
    case "html": case "htm": case "xhtml":
      return finalizeBook({ title: "HTML document", format: "html" }, sectionsFromHtml(decodeBytes(buf)));
    case "txt": case "md": {
      const text = decodeBytes(buf);
      return finalizeBook({ title: filename || "Text document", format: ext }, [{ title: "Document", text }]);
    }
    default:
      throw new EpubError("UNSUPPORTED", "Unsupported file type: ." + ext + ". Supported: EPUB, PDF, MOBI, AZW3, DOCX, HTML, RTF, FB2, TXT, MD.");
  }
}

module.exports = { parseEpub, parseBookBuffer, parseMobi, parsePdf, parseDocx, chunkBook, countWords, EpubError };

// --------------------------------------------------------------------- CLI

if (require.main === module) {
  const file = process.argv[2];
  if (!file) { console.error("usage: node epub-parser.js book.(epub|pdf|mobi|azw3|docx|html|rtf|fb2|txt)"); process.exit(1); }
  (async () => {
    const book = await parseBookBuffer(require("fs").readFileSync(file), file);
    const m = book.metadata;
    console.log(`${m.title} — ${m.author} [${m.language || "?"}]`);
    console.log(`${book.sections.length} sections, ${book.wordCount.toLocaleString()} words\n`);
    for (const s of book.sections) {
      console.log(`${String(s.index + 1).padStart(3)}. ${"  ".repeat(s.depth - 1)}${s.title.slice(0, 60).padEnd(60)} ${String(s.wordCount).padStart(7)}w`);
    }
    if (book.skipped.length) console.log("\nSkipped:", book.skipped.map((s) => `${s.file} (${s.reason})`).join("; "));
    if (book.warnings.length) console.log("Warnings:", book.warnings.join("; "));
    const chunks = chunkBook(book);
    console.log(`\n${chunks.length} chunks:`);
    for (const c of chunks) console.log(`${String(c.index + 1).padStart(3)}. ${String(c.wordCount).padStart(5)}w  ${c.label.slice(0, 90)}`);
  })().catch((e) => { console.error(`${e.code || "ERROR"}: ${e.message}`); process.exit(1); });
}
