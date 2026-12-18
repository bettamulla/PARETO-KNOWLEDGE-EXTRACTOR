"use strict";
// Run with: npm test   (node --test, no extra dependencies)
const test = require("node:test");
const assert = require("node:assert");
const JSZip = require("jszip");
const { parseEpub, parseBookBuffer, chunkBook, EpubError } = require("../epub-parser");

const words = (n, w = "palabra") => Array(n).fill(w).join(" ");
const xhtml = (body) =>
  `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title></head><body>${body}</body></html>`;

async function makeEpub({ files, spine, toc = null, extraManifest = "", opfExtra = "", encryption = null }) {
  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip");
  zip.file("META-INF/container.xml",
    `<container><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);
  if (encryption) zip.file("META-INF/encryption.xml", encryption);
  const manifest = Object.keys(files).map((f, i) => `<item id="f${i}" href="${f}" media-type="application/xhtml+xml"/>`).join("");
  const spineXml = spine.map((f) => `<itemref idref="f${Object.keys(files).indexOf(f)}"/>`).join("");
  zip.file("OEBPS/content.opf",
    `<package xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
       <dc:title>Libro de prueba</dc:title><dc:creator>Autora</dc:creator><dc:language>es</dc:language></metadata>
     <manifest>${manifest}${extraManifest}</manifest><spine ${opfExtra}>${spineXml}</spine></package>`);
  for (const [f, body] of Object.entries(files)) zip.file(`OEBPS/${f}`, xhtml(body));
  if (toc) zip.file(`OEBPS/${toc.name}`, toc.content);
  return zip.generateAsync({ type: "nodebuffer" });
}

test("EPUB3 nav: splits one file at fragment anchors and reads UTF-8 titles", async () => {
  const buf = await makeEpub({
    files: {
      "book.xhtml": `<h1 id="a">Capítulo uno</h1><p>${words(100)}</p><h1 id="b">Capítulo dos</h1><p>${words(80)}</p>`,
      "nav.xhtml": `<nav xmlns:epub="http://www.idpf.org/2007/opf" epub:type="toc"><ol>
          <li><a href="book.xhtml#a">Capitulo uno</a></li><li><a href="book.xhtml#b">Capítulo dos</a></li></ol></nav>`,
    },
    spine: ["book.xhtml"],
    extraManifest: `<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`,
  });
  const book = await parseEpub(buf);
  assert.deepStrictEqual(book.sections.map((s) => s.title), ["Capítulo uno", "Capítulo dos"]); // page text wins over label
  assert.deepStrictEqual(book.sections.map((s) => s.wordCount), [100, 80]);
  assert.strictEqual(book.metadata.language, "es");
  assert.strictEqual(book.metadata.author, "Autora");
});

test("NCX with accent-stripped labels still gets proper titles", async () => {
  const ncx = `<ncx><navMap>
    <navPoint><navLabel><text>Qu ocurre</text></navLabel><content src="b.xhtml#x"/></navPoint>
    <navPoint><navLabel><text>Ingenuidad</text></navLabel><content src="b.xhtml#y"/></navPoint></navMap></ncx>`;
  const buf = await makeEpub({
    files: { "b.xhtml": `<div id="x"><span>Qué ocurre</span></div><p>${words(70)}</p><div id="y">Ingenuidad</div><p>${words(70)}</p>` },
    spine: ["b.xhtml"],
    toc: { name: "toc.ncx", content: ncx },
    extraManifest: `<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>`,
    opfExtra: `toc="ncx"`,
  });
  const book = await parseEpub(buf);
  assert.deepStrictEqual(book.sections.map((s) => s.title), ["Qué ocurre", "Ingenuidad"]);
});

test("contents pages are dropped, real chapters kept", async () => {
  const lines = Array.from({ length: 8 }, (_, i) => `<p>Capítulo ${i + 1} ........ ${i * 10 + 5}</p>`).join("");
  const buf = await makeEpub({
    files: { "idx.xhtml": lines, "c1.xhtml": `<h1>Uno</h1><p>${words(120)}</p>` },
    spine: ["idx.xhtml", "c1.xhtml"],
  });
  const book = await parseEpub(buf);
  assert.deepStrictEqual(book.skipped.map((s) => s.file), ["OEBPS/idx.xhtml"]);
  assert.strictEqual(book.sections.length, 1);
  assert.strictEqual(book.sections[0].title, "Uno");
});

test("no TOC: falls back to one section per spine file, in spine order", async () => {
  const buf = await makeEpub({
    files: { "z.xhtml": `<h1>Primero</h1><p>${words(60)}</p>`, "a.xhtml": `<h1>Segundo</h1><p>${words(60)}</p>` },
    spine: ["z.xhtml", "a.xhtml"],
  });
  const book = await parseEpub(buf);
  assert.deepStrictEqual(book.sections.map((s) => s.title), ["Primero", "Segundo"]);
});

test("chunkBook splits oversized sections and keeps headings in the text", async () => {
  const paras = Array.from({ length: 40 }, () => `<p>${words(300)}</p>`).join(""); // 12,000 words
  const buf = await makeEpub({ files: { "big.xhtml": `<h1>Largo</h1>${paras}` }, spine: ["big.xhtml"] });
  const chunks = chunkBook(await parseEpub(buf));
  assert.ok(chunks.length >= 4 && chunks.every((c) => c.wordCount <= 3500));
  assert.match(chunks[0].text, /^## Largo \(part 1\//);
});

test("errors are specific: not a zip, DRM, image-only", async () => {
  await assert.rejects(parseEpub(Buffer.from("hola")), (e) => e instanceof EpubError && e.code === "NOT_ZIP");
  const drm = await makeEpub({
    files: { "c.xhtml": `<p>${words(80)}</p>` }, spine: ["c.xhtml"],
    encryption: `<encryption><EncryptedData><EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/></EncryptedData></encryption>`,
  });
  await assert.rejects(parseEpub(drm), (e) => e.code === "DRM");
  const fontsOnly = await makeEpub({
    files: { "c.xhtml": `<p>${words(80)}</p>` }, spine: ["c.xhtml"],
    encryption: `<encryption><EncryptedData><EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/></EncryptedData></encryption>`,
  });
  assert.strictEqual((await parseEpub(fontsOnly)).wordCount, 80); // obfuscated fonts are not DRM
  const images = await makeEpub({ files: { "c.xhtml": `<img src="p1.jpg"/>` }, spine: ["c.xhtml"] });
  await assert.rejects(parseEpub(images), (e) => e.code === "NO_CONTENT");
});

test("HTML: sections split by headings", async () => {
  const html = `<html><head><title>Doc</title></head><body><h1>Alpha</h1><p>${words(60)}</p><h2>Beta</h2><p>${words(40)}</p></body></html>`;
  const book = await parseBookBuffer(Buffer.from(html), "doc.html");
  assert.deepStrictEqual(book.sections.map((s) => s.title), ["Alpha", "Beta"]);
  assert.strictEqual(book.wordCount, 100);
});

test("RTF: control words stripped, paragraphs kept", async () => {
  const B = String.fromCharCode(92);
  const rtf = `{${B}rtf1 ${B}ansi Hello ${B}b bold${B}b0${B} world this is rtf text.${B}par Second paragraph follows here now.}`;
  const book = await parseBookBuffer(Buffer.from(rtf, "latin1"), "doc.rtf");
  assert.match(book.sections.map((s) => s.text).join("\n"), /Hello bold world/);
  assert.match(book.sections.map((s) => s.text).join("\n"), /Second paragraph/);
});

test("DOCX: paragraph text extracted via zip", async () => {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file("word/document.xml", `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello docx world this is a test paragraph with enough words to count properly today now please read</w:t></w:r></w:p></w:body></w:document>`);
  const buf = await zip.generateAsync({ type: "nodebuffer" });
  const book = await parseBookBuffer(buf, "doc.docx");
  assert.match(book.sections.map((s) => s.text).join("\n"), /Hello docx world/);
});

test("FB2: sections parsed", async () => {
  const fb2 = `<FictionBook><BookTitle>FB2 Test</BookTitle><body><section><title><p>Chapter One</p></title><p>${words(50)}</p></section><section><title><p>Chapter Two</p></title><p>${words(30)}</p></section></body></FictionBook>`;
  const book = await parseBookBuffer(Buffer.from(fb2), "book.fb2");
  assert.strictEqual(book.sections.length, 2);
  assert.strictEqual(book.wordCount, 80);
});

test("real MOBI/PDF files when TEST_MOBI/TEST_PDF env set", async (t) => {
  const fs = require("fs");
  if (process.env.TEST_MOBI && fs.existsSync(process.env.TEST_MOBI)) {
    const book = await parseBookBuffer(fs.readFileSync(process.env.TEST_MOBI), process.env.TEST_MOBI);
    assert.ok(book.wordCount > 1000, "mobi wordCount " + book.wordCount);
  }
  if (process.env.TEST_PDF && fs.existsSync(process.env.TEST_PDF)) {
    const book = await parseBookBuffer(fs.readFileSync(process.env.TEST_PDF), process.env.TEST_PDF);
    assert.ok(book.wordCount > 0, "pdf wordCount " + book.wordCount);
  }
});
