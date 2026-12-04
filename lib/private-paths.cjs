'use strict';
// The private places under a home folder that no command the model runs may read: keys and
// tokens, shell histories (commands typed with passwords in them), other AI tools' sign-ins,
// browsers (cookies and saved sessions), keyrings, mail and messages, password managers. One list
// for every layer that keeps commands away from them, so they cannot drift apart:
//   - the macOS sandbox (lib/sandbox.cjs profile(): HOME_SECRETS);
//   - the Linux sandbox (lib/sandbox.cjs linuxPlan(): LINUX_HOME_SECRETS);
//   - the Cowork virtual machine (lib/vm/common.cjs privateInside()), which masks every one of
//     them, and ScaleMax's own data folder, wherever they fall inside a task folder it shares,
//     or does not take that folder at all.
// Paths are relative to the home folder, with '/' between their parts, on every system.

const HOME_SECRETS = Object.freeze([
  '.ssh', '.aws', '.gnupg', '.netrc', '.git-credentials', '.config/git/credentials', '.config/gh', '.config/gcloud',
  '.azure', '.kube', '.pypirc', '.vault-token', '.password-store', '.terraform.d/credentials.tfrc.json', 'Library/Keychains',
  '.docker/config.json', '.pgpass', '.boto', '.s3cfg', '.config/op', '.config/github-copilot', '.config/hub',
  '.cargo/credentials', '.cargo/credentials.toml',
  '.zsh_history', '.bash_history', '.zhistory', '.python_history', '.node_repl_history', '.psql_history', '.mysql_history', '.sqlite_history',
  '.codex', '.claude', '.claude.json', '.gemini',
  'Library/Application Support/Google/Chrome', 'Library/Application Support/Firefox', 'Library/Application Support/BraveSoftware',
  'Library/Application Support/Microsoft Edge', 'Library/Application Support/Arc', 'Library/Safari', 'Library/Cookies',
  'Library/Mail', 'Library/Messages', 'Library/Group Containers/2BUA8C4S2C.com.1password',
]);

// macOS's list without its Library folders, plus where Linux keeps keyrings, browser profiles
// (also snap and Flatpak browsers: Ubuntu's Firefox and Chromium are snaps), mail, the X server's
// cookie and container registry sign-ins.
const LINUX_HOME_SECRETS = Object.freeze([
  ...HOME_SECRETS.filter((relative) => !relative.startsWith('Library/')),
  '.local/share/keyrings', '.local/share/kwalletd', '.kde/share/apps/kwallet', '.kde4/share/apps/kwallet', '.pki',
  '.Xauthority', '.ICEauthority', '.config/containers/auth.json', '.local/share/containers/auth.json',
  '.config/google-chrome', '.config/google-chrome-beta', '.config/chromium', '.config/BraveSoftware', '.config/microsoft-edge',
  '.config/vivaldi', '.config/opera', '.mozilla', '.thunderbird',
  'snap/firefox', 'snap/chromium', 'snap/brave', 'snap/opera', 'snap/vivaldi', 'snap/thunderbird', 'snap/microsoft-edge',
  '.var/app', '.config/1Password', '.config/Bitwarden',
  '.config/keybase', '.local/share/fish/fish_history', '.local/share/recently-used.xbel',
  '.config/Claude', '.config/Cursor/User/globalStorage', '.config/Code/User/globalStorage',
]);

// Windows has no sandbox for commands (they ask first), but the virtual machine shares folders
// there too: the same dot-folders tools keep in the user profile, plus where Windows keeps
// credentials, its data-protection keys, PowerShell's history and the browsers' profiles.
const WINDOWS_HOME_SECRETS = Object.freeze([
  ...HOME_SECRETS.filter((relative) => !relative.startsWith('Library/')),
  'AppData/Roaming/Microsoft/Credentials', 'AppData/Local/Microsoft/Credentials', 'AppData/Roaming/Microsoft/Protect',
  'AppData/Roaming/Microsoft/Crypto', 'AppData/Roaming/Microsoft/Windows/PowerShell/PSReadLine', 'AppData/Roaming/GitHub CLI',
  'AppData/Roaming/gcloud', 'AppData/Local/Google/Chrome', 'AppData/Local/Microsoft/Edge', 'AppData/Local/BraveSoftware',
  'AppData/Roaming/Mozilla', 'AppData/Roaming/Thunderbird', 'AppData/Roaming/Opera Software', 'AppData/Local/Vivaldi',
  'AppData/Roaming/1Password', 'AppData/Local/1Password', 'AppData/Roaming/Bitwarden', 'AppData/Roaming/Claude',
  'AppData/Roaming/Code/User/globalStorage', 'AppData/Roaming/Cursor/User/globalStorage',
]);

/** The list for the home folder of `platform` ('darwin', 'linux', 'win32'; others: Linux's). */
function homeSecrets(platform = process.platform) {
  if (platform === 'darwin') return HOME_SECRETS;
  if (platform === 'win32') return WINDOWS_HOME_SECRETS;
  return LINUX_HOME_SECRETS;
}

module.exports = { HOME_SECRETS, LINUX_HOME_SECRETS, WINDOWS_HOME_SECRETS, homeSecrets };
