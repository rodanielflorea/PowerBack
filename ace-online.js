'use strict';
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const license = require('./license');

const PLATFORM = (process.env.ACE_PLATFORM || 'https://ace2me.com').replace(/\/+$/, '');
const GRACE_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 15000;

let dataDir = '';
let electron = null;
function init(userDataDir, electronModule) { dataDir = userDataDir; electron = electronModule; }

function testMac() { return electron && electron.app && !electron.app.isPackaged ? String(process.env.ACE_TEST_MAC || '') : ''; }
function primaryMac() { return testMac() || license.primaryMac() || ''; }
function formatMac(m) { return license.formatMac(m || ''); }

function deviceSecret() {
  const f = path.join(dataDir, 'device.json');
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (/^[0-9a-f]{64}$/.test(j.secret)) return j.secret;
  } catch {}
  const secret = crypto.randomBytes(32).toString('hex');
  try { fs.writeFileSync(f, JSON.stringify({ secret, created: new Date().toISOString() })); } catch {}
  return secret;
}

function saveSealed(name, o) {
  try {
    const text = JSON.stringify(o);
    const ss = electron && electron.safeStorage;
    const buf = ss && ss.isEncryptionAvailable() ? Buffer.concat([Buffer.from('E1'), ss.encryptString(text)]) : Buffer.concat([Buffer.from('P1'), Buffer.from(text)]);
    fs.writeFileSync(path.join(dataDir, name), buf);
  } catch {}
}
function loadSealed(name) {
  try {
    const buf = fs.readFileSync(path.join(dataDir, name));
    const tag = buf.subarray(0, 2).toString();
    const body = buf.subarray(2);
    const text = tag === 'E1' ? electron.safeStorage.decryptString(body) : body.toString('utf8');
    return JSON.parse(text);
  } catch { return null; }
}
function removeSealed(name) { try { fs.unlinkSync(path.join(dataDir, name)); } catch {} }
const saveCache = (o) => saveSealed('ace-online.bin', o);
const loadCache = () => loadSealed('ace-online.bin');
const clearCache = () => removeSealed('ace-online.bin');

const SUPPORT_FILE = 'ace-support.bin';
function savedSupportPassword() { const o = loadSealed(SUPPORT_FILE); return o && typeof o.password === 'string' ? o.password : ''; }
function saveSupportPassword(password) { saveSealed(SUPPORT_FILE, { password, at: Date.now() }); }
function forgetSupportPassword() { removeSealed(SUPPORT_FILE); }

async function post(pathname, body) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(PLATFORM + pathname, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    let data = null;
    try { data = await res.json(); } catch {}
    return { status: res.status, data: data || {} };
  } finally { clearTimeout(t); }
}
const auth = () => ({ mac: primaryMac(), secret: deviceSecret() });

let last = null;
async function hello(version) {
  const mac = primaryMac();
  try {
    const r = await post('/api/ace/hello', {
      ...auth(), macs: testMac() ? [testMac()] : license.machineMacs(), version,
      platform: process.platform, hostname: os.hostname(), osUser: (() => { try { return os.userInfo().username; } catch { return ''; } })(),
    });
    const d = r.data;
    if (r.status >= 500 || !d.status) throw new Error('ace2me.com answered ' + r.status);
    if (d.status === 'approved') {
      last = { ...d, at: Date.now() };
      saveCache(last);
      return last;
    }
    clearCache();
    last = null;
    return { ...d, mac: formatMac(d.mac || mac) };
  } catch (e) {
    const c = loadCache();
    if (c && c.status === 'approved' && Date.now() - c.at < GRACE_MS) {
      last = c;
      return { ...c, offline: true, error: String(e.message || e) };
    }
    return { status: 'offline', error: String(e.message || e), mac: formatMac(mac) };
  }
}
function current() { return last; }

async function call(pathname, extra) {
  let r;
  try { r = await post(pathname, { ...auth(), ...extra }); }
  catch (e) { return { ok: false, error: 'Cannot reach ace2me.com: ' + (e.message || e) }; }
  if (r.status >= 200 && r.status < 300) return { ok: true, ...r.data };
  return { ok: false, status: r.status, error: (r.data && r.data.detail) || ('error ' + r.status) };
}
const sessionStart = (label) => call('/api/ace/session', { action: 'start', label });
const sessionBeat = (sessionId) => call('/api/ace/session', { action: 'beat', sessionId });
const sessionEnd = (sessionId) => call('/api/ace/session', { action: 'end', sessionId });
const sessionList = () => call('/api/ace/sessions', {});
const join = (sessionId, password) => call('/api/ace/join', { sessionId, password });
const supportCheck = (password) => call('/api/ace/support-check', { password });

function relayUrl(base, role, ticket) {
  const b = String(base || (last && last.relayUrl) || '').replace(/\/+$/, '');
  return `${b}/${role}?t=${encodeURIComponent(ticket)}`;
}

module.exports = {
  PLATFORM, init, hello, current, primaryMac, formatMac,
  sessionStart, sessionBeat, sessionEnd, sessionList, join, relayUrl,
  supportCheck, savedSupportPassword, saveSupportPassword, forgetSupportPassword,
  updateFeedUrl: PLATFORM + '/api/ace/update/',
};
