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
process.on('unhandledRejection', (e) => { if (current !== null) done(current, { error: (e && e.message) || String(e) }); });
parentPort.on('message', async (m) => {
  if (m && m.warm) {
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
