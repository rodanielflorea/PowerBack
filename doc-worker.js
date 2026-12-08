// Reads the text out of an uploaded document (PDF, Word, PowerPoint, Excel,
// OpenDocument) on a thread of its own, so a slow or stuck document never
// stops the app's main process. One document per message:
//   in:  { id, data }            data is the file's bytes
//   out: { id, text, ms } or { id, error, ms }
//   in:  { warm: true }          loads the PDF reader ahead of the first upload
// ms = { load, parse }: how long loading the reader and reading the document took.
const { parentPort } = require('worker_threads');
const t0 = Date.now();
let officeParser = null;
let loadError = '';
try { officeParser = require('officeparser'); } catch (e) { loadError = (e && e.message) || String(e); }
const loadMs = Date.now() - t0;
let current = null, startedAt = 0;
const done = (id, out) => {
  if (current !== id) return;
  current = null;
  parentPort.postMessage({ id, ...out, ms: { load: loadMs, parse: Date.now() - startedAt } });
};
// officeparser lets a failed PDF load escape as an unhandled rejection and
// never settles its own promise: answer for the document being read.
process.on('unhandledRejection', (e) => { if (current !== null) done(current, { error: (e && e.message) || String(e) }); });
parentPort.on('message', async (m) => {
  if (m && m.warm) {
    // Not a real PDF: the reader loads all its files to find that out, which
    // is the slow part when they have not been read for hours.
    const t = Date.now();
    try { if (officeParser) await officeParser.parseOfficeAsync(Buffer.from('%PDF-1.4\n%warm\n')); } catch {}
    parentPort.postMessage({ warmed: Date.now() - t, load: loadMs });
    return;
  }
  const { id, data } = m;
  current = id; startedAt = Date.now();
  try {
    if (!officeParser) throw new Error('Document parser unavailable' + (loadError ? ' (' + loadError + ')' : ''));
    done(id, { text: String(await officeParser.parseOfficeAsync(Buffer.from(data))).trim() });
  } catch (e) { done(id, { error: (e && e.message) || String(e) }); }
});
