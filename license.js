const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PUBLIC_KEY = crypto.createPublicKey(
  fs.readFileSync(path.join(__dirname, 'license-public.key'))
);

const DAY_MS = 24 * 60 * 60 * 1000;

function normalizeMac(mac) {
  return String(mac || '').toUpperCase().replace(/[^0-9A-F]/g, '');
}

function formatMac(mac) {
  return normalizeMac(mac).replace(/(..)(?=.)/g, '$1:');
}

function run(cmd, args) {
  try { return require('child_process').execFileSync(cmd, args, { encoding: 'utf8', timeout: 6000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }); } catch { return ''; }
}

let _macCache = null;
function machineMacs() {
  if (_macCache) return _macCache;
  const macs = [];
  const add = (v) => { const n = normalizeMac(v); if (n.length === 12 && n !== '000000000000' && !macs.includes(n)) macs.push(n); };
  if (process.platform === 'darwin') {
    const out = run('networksetup', ['-listallhardwareports']);
    const ports = [];
    for (const m of out.matchAll(/Hardware Port:\s*([^\n]+)\n\s*Device:\s*([^\n]+)\n\s*Ethernet Address:\s*([0-9a-fA-F:]{17})/g)) {
      ports.push({ port: m[1].trim(), device: m[2].trim(), mac: m[3] });
    }
    const rank = (p) => (/^wi-?fi$|^ethernet$|^usb.*ethernet/i.test(p.port) ? 0 : /thunderbolt|bluetooth|bridge/i.test(p.port) ? 2 : 1);
    ports.sort((a, b) => rank(a) - rank(b) || a.device.localeCompare(b.device));
    for (const p of ports) add(p.mac);
  } else if (process.platform === 'win32') {
    const out = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-NetAdapter -Physical | Sort-Object -Property @{Expression={if($_.Status -eq "Up"){0}else{1}}},ifIndex | Select-Object -ExpandProperty MacAddress']);
    for (const line of out.split(/\r?\n/)) add(line.trim());
  } else if (process.platform === 'linux') {
    const fs = require('fs');
    const phys = [];
    try {
      for (const name of fs.readdirSync('/sys/class/net')) {
        try {
          if (fs.readFileSync(`/sys/class/net/${name}/addr_assign_type`, 'utf8').trim() !== '0') continue;
          const mac = fs.readFileSync(`/sys/class/net/${name}/address`, 'utf8').trim();
          const wired = /^(en|eth)/.test(name);
          phys.push({ name, mac, rank: wired ? 0 : /^wl/.test(name) ? 1 : 2 });
        } catch {}
      }
    } catch {}
    phys.sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name));
    for (const p of phys) add(p.mac);
  }
  const skip = /^(awdl|llw|utun|ap\d|bridge|vmnet|vboxnet|docker|veth|tun|tap|anpi|gif|stf|lo)/i;
  for (const [name, ifaces] of Object.entries(os.networkInterfaces())) {
    if (skip.test(name)) continue;
    for (const i of ifaces || []) if (!i.internal) add(i.mac);
  }
  _macCache = macs;
  return macs;
}

function primaryMac() {
  return machineMacs()[0] || null;
}

const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32_ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}
function b32decode(str) {
  let bits = 0, value = 0;
  const out = [];
  for (const ch of str.toUpperCase()) {
    const idx = B32_ALPHABET.indexOf(ch);
    if (idx === -1) return null;
    value = (value << 5) | idx; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

function parseLicense(code) {
  const clean = String(code || '').replace(/[-\s]/g, '');
  const buf = b32decode(clean);
  if (!buf || buf.length !== 4 + 64) return null;
  return { expiryDay: buf.readUInt32LE(0), signature: buf.subarray(4) };
}

function verifyLicense(code, macs, nowMs) {
  const parsed = parseLicense(code);
  if (!parsed) return { ok: false, reason: 'invalid' };
  const { expiryDay, signature } = parsed;
  for (const mac of macs) {
    const msg = Buffer.from(`${normalizeMac(mac)}|${expiryDay}`);
    let good = false;
    try { good = crypto.verify(null, msg, PUBLIC_KEY, signature); } catch {}
    if (good) {
      if (Math.floor(nowMs / DAY_MS) > expiryDay) return { ok: false, reason: 'expired' };
      return { ok: true, mac, expiryDay, expiresAt: (expiryDay + 1) * DAY_MS };
    }
  }
  return { ok: false, reason: 'invalid' };
}

function licenseFile(userDataDir) {
  return path.join(userDataDir, 'license.json');
}

function loadStoredLicense(userDataDir) {
  try { return JSON.parse(fs.readFileSync(licenseFile(userDataDir), 'utf8')); } catch { return null; }
}

function saveStoredLicense(userDataDir, code, lastSeen) {
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(licenseFile(userDataDir), JSON.stringify({ code, lastSeen }));
}

function checkStoredLicense(userDataDir) {
  const stored = loadStoredLicense(userDataDir);
  if (!stored || !stored.code) return { ok: false, reason: 'missing' };
  const now = Math.max(Date.now(), Number(stored.lastSeen) || 0);
  saveStoredLicense(userDataDir, stored.code, now);
  return verifyLicense(stored.code, machineMacs(), now);
}

function touchStoredLicense(userDataDir) {
  const stored = loadStoredLicense(userDataDir);
  if (!stored || !stored.code) return;
  const now = Math.max(Date.now(), Number(stored.lastSeen) || 0);
  saveStoredLicense(userDataDir, stored.code, now);
}

module.exports = {
  DAY_MS,
  normalizeMac,
  formatMac,
  machineMacs,
  primaryMac,
  verifyLicense,
  checkStoredLicense,
  touchStoredLicense,
  saveStoredLicense,
};
