const { execSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const LOCAL_IDENTITY = 'Ace Local Signing';
function hasLocalIdentity() {
  try { execSync(`security find-certificate -c "${LOCAL_IDENTITY}"`, { stdio: 'ignore' }); return true; } catch { return false; }
}

module.exports = async function afterSign(context) {
  if (context.electronPlatformName !== 'darwin') return;
  if (process.env.CSC_LINK || process.env.CSC_NAME) return;
  const appName = `${context.packager.appInfo.productFilename}.app`;
  const appPath = path.join(context.appOutDir, appName);
  if (!fs.existsSync(appPath)) return;
  const entitlements = path.join(__dirname, '..', 'build', 'entitlements.mac.plist');
  const ent = fs.existsSync(entitlements) ? ` --entitlements "${entitlements}"` : '';
  const identity = hasLocalIdentity() ? LOCAL_IDENTITY : '-';
  console.log(identity === '-'
    ? `  • ad-hoc signing ${appName} (no certificate configured)`
    : `  • signing ${appName} with "${LOCAL_IDENTITY}" (permissions survive rebuilds)`);
  for (const name of ['system-audio', 'remote-input']) {
    const helper = path.join(appPath, 'Contents', 'Resources', 'mac-audio', name);
    if (fs.existsSync(helper)) execSync(`codesign --force --sign "${identity}" --timestamp=none "${helper}"`, { stdio: 'inherit' });
  }
  execSync(`codesign --force --deep --sign "${identity}"${ent} --timestamp=none "${appPath}"`, { stdio: 'inherit' });
  execSync(`codesign --verify --deep --strict "${appPath}"`, { stdio: 'inherit' });
};
