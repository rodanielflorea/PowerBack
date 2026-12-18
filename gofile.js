const fs = require('fs');
const path = require('path');

const MOCK = process.defaultApp ? String(process.env.ACE_GOFILE_MOCK || '').replace(/\/+$/, '') : '';
const API = MOCK || 'https://api.gofile.io';
const LIST_TIMEOUT_MS = 15000;
const UPLOAD_TIMEOUT_MS = 20 * 60 * 1000;

function withTimeout(ms) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  return { signal: c.signal, done: () => clearTimeout(t) };
}

async function listServers() {
  const t = withTimeout(LIST_TIMEOUT_MS);
  try {
    const res = await fetch(API + '/servers', { signal: t.signal });
    const j = await res.json();
    const names = ((j && j.data && j.data.servers) || []).map((s) => s.name).filter(Boolean);
    if (names.length) return names;
  } catch {} finally { t.done(); }
  return ['store1'];
}

async function fileBlob(file) {
  try { return await fs.openAsBlob(file); } catch (e) {
    const size = (await fs.promises.stat(file)).size;
    if (size <= 64 * 1024 * 1024) return new Blob([await fs.promises.readFile(file)]);
    await new Promise((r) => setTimeout(r, 500));
    return fs.openAsBlob(file);
  }
}

async function uploadOne(server, file, { token, folderId } = {}) {
  const form = new FormData();
  form.append('file', await fileBlob(file), path.basename(file));
  if (folderId) form.append('folderId', folderId);
  const headers = token ? { Authorization: 'Bearer ' + token } : undefined;
  const t = withTimeout(UPLOAD_TIMEOUT_MS);
  try {
    const res = await fetch(MOCK ? `${MOCK}/contents/uploadfile` : `https://${server}.gofile.io/contents/uploadfile`, {
      method: 'POST', body: form, headers, signal: t.signal, duplex: 'half',
    });
    const j = await res.json().catch(() => null);
    if (!res.ok || !j || j.status !== 'ok') {
      throw new Error((j && (j.status || j.message)) || ('HTTP ' + res.status));
    }
    return j.data || {};
  } finally { t.done(); }
}

async function uploadWithFallback(servers, file, opts) {
  let lastErr;
  for (const s of servers) {
    try { return await uploadOne(s, file, opts); }
    catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('no upload server');
}

async function uploadFolder(folder, onProgress) {
  if (!folder || !fs.existsSync(folder)) return { ok: false, error: 'session folder not found' };
  const names = (await fs.promises.readdir(folder, { withFileTypes: true }))
    .filter((d) => d.isFile() && !d.name.startsWith('.'))
    .map((d) => d.name)
    .sort();
  if (!names.length) return { ok: false, error: 'nothing to upload' };

  const servers = await listServers();
  const uploaded = [], failed = [];
  let link = '', token = '', folderId = '';

  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    try { if (onProgress) onProgress({ index: i + 1, total: names.length, name }); } catch {}
    try {
      const d = await uploadWithFallback(servers, path.join(folder, name), { token, folderId });
      if (!link) {
        link = d.downloadPage || (d.parentFolderCode ? 'https://gofile.io/d/' + d.parentFolderCode : '');
        token = d.guestToken || '';
        folderId = d.parentFolder || '';
      }
      uploaded.push(name);
    } catch (e) {
      failed.push({ name, error: e.message });
    }
  }

  if (!link) return { ok: false, error: (failed[0] && failed[0].error) || 'upload failed', failed };
  return { ok: true, link, uploaded, failed };
}

module.exports = { uploadFolder };
