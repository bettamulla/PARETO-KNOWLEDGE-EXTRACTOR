// Brief evaluation harness.
//
// Runs a fixed set of real questions through the deployed Brief endpoint
// and writes a report you score by hand. Works against the local dev
// server or a deployment.
//
// Usage:
//   node test/brief-eval.js [library-export.json]
//
// Env:
//   BASE_URL      app URL (default http://localhost:3000)
//   BRIEF_MODELS  comma-separated model ids to test, e.g.
//                 "openai/gpt-oss-120b,meta/llama-3.3-70b-instruct"
//                 (omit to let the server pick)
//   OUT           report path (default brief-eval-report.md)
//
// library-export.json is the file produced by the app's Library -> Export
// (or {"items":[...]}); without it, the questions run against an empty
// library (still useful for general book knowledge).

const fs = require('fs');

const BASE_URL = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const OUT = process.env.OUT || 'brief-eval-report.md';
const MODELS = (process.env.BRIEF_MODELS || '').split(',').map((s) => s.trim()).filter(Boolean);

const QUESTIONS = [
  'What should I read next?',
  'What should I finish first?',
  'Give me a comic recommendation based on cosmic horror.',
  'Recommend a sci-fi book similar to what is on my shelf.',
  'Which of my books is the most practical?',
  'What did I read this week?',
  'Plan my next week from what is half-read.',
  'Compare my two most recent books: which is more actionable?',
  'What do my books say about pricing?',
  'Find the book about habit formation.',
  'Rank my library by practicality.',
  'Something like my most recent book, but shorter.',
  'What should I extract next?',
  'Summarise what I have learned this month.',
  'Recommend a book outside my library about negotiation.'
];

function booksFromExport(file) {
  if (!file) return [];
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    console.error('Could not read ' + file + ': ' + e.message);
    process.exit(1);
  }
  const items = Array.isArray(data) ? data : (Array.isArray(data.items) ? data.items : []);
  return items.map((i) => ({
    title: String(i.filename || i.title || '').replace(/\.[a-z0-9]{2,5}$/i, ''),
    genre: [i.genre, i.subtype].filter(Boolean).join(' / '),
    read: Number(i.readPosition) || 0,
    sections: Number(i.chunks) || 0,
    lastReadAt: Number(i.lastReadAt) || 0,
    excerpt: String(i.text || '').replace(/^###.*$/gm, '').replace(/\s+/g, ' ').trim().slice(0, 120),
    bookmarks: Array.isArray(i.bookmarks) ? i.bookmarks.length : 0
  })).slice(0, 40);
}

async function ask(model, message, books) {
  const started = Date.now();
  const resp = await fetch(BASE_URL + '/api/extract', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      brief: true,
      message,
      history: [],
      context: { books, prefs: [], attached: [], candidates: [], passages: [] },
      ...(model ? { model } : {})
    })
  });
  const data = await resp.json().catch(() => ({}));
  return { ms: Date.now() - started, status: resp.status, ...data };
}

(async () => {
  const books = booksFromExport(process.argv[2]);
  console.log('Brief eval · ' + BASE_URL + ' · ' + books.length + ' books · ' + QUESTIONS.length + ' questions'
    + (MODELS.length ? ' · models: ' + MODELS.join(', ') : ' · server default model'));

  const lines = ['# Brief eval report', '', '- Endpoint: ' + BASE_URL, '- Books in context: ' + books.length, '- Date: ' + new Date().toISOString(), ''];
  const runs = MODELS.length ? MODELS : [''];
  for (const model of runs) {
    lines.push('## Model: ' + (model || 'server default'), '');
    for (let q = 0; q < QUESTIONS.length; q++) {
      const question = QUESTIONS[q];
      process.stdout.write((q + 1) + '/' + QUESTIONS.length + ' … ');
      try {
        const r = await ask(model, question, books);
        console.log((r.model || model || '?') + ' · ' + r.ms + 'ms');
        lines.push('### Q' + (q + 1) + '. ' + question);
        lines.push('');
        lines.push('- Answered by: ' + (r.model || model || '(unknown)') + ' in ' + r.ms + 'ms');
        if (r.action) lines.push('- Action: ' + JSON.stringify(r.action));
        lines.push('- Score: __/5  (accuracy · usefulness · concision)');
        lines.push('');
        lines.push('> ' + String(r.reply || r.error || '(no reply)').replace(/\n/g, '\n> '));
        lines.push('');
      } catch (e) {
        console.log('failed: ' + e.message);
        lines.push('### Q' + (q + 1) + '. ' + question, '', '- FAILED: ' + e.message, '');
      }
    }
  }
  fs.writeFileSync(OUT, lines.join('\n'));
  console.log('\nReport written to ' + OUT + ' — score each answer __/5, then compare models.');
})();
