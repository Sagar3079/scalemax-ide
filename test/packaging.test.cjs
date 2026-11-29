'use strict';
// What the installers carry (final review F2 I4, and the Windows notification identity).
// Nothing here installs a package: CI installs the .deb on Ubuntu 24.04 (ci.yml).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
// The names electron-builder fills into a deb script (FpmTarget createScripts: these, plus the
// linux options); any other ${name} would stop the build.
const MACROS = new Set(['executable', 'sanitizedProductName', 'productFilename', ...Object.keys(pkg.build.linux)]);

test('F2 I4: the .deb sets up Chromium\'s sandbox under AppArmor\'s user-namespace restriction, and cleans up after itself', () => {
  const install = fs.readFileSync(path.join(ROOT, pkg.build.deb.afterInstall), 'utf8');
  const remove = fs.readFileSync(path.join(ROOT, pkg.build.deb.afterRemove), 'utf8');
  for (const script of [install, remove]) {
    for (const [, name] of script.matchAll(/\$\{([a-zA-Z]+)\}/g)) assert.ok(MACROS.has(name), `\${${name}} is not one of electron-builder's names`);
  }
  assert.match(install, /APP_DIR='\/opt\/\$\{sanitizedProductName\}'/);
  assert.match(install, /APP_EXE='\$\{executable\}'/);
  // electron-builder's own steps are kept.
  assert.match(install, /update-alternatives --install "\/usr\/bin\/\$APP_EXE"/);
  assert.match(install, /update-desktop-database/);
  // The restriction on: a profile allowing user namespaces for the app, loaded; else setuid.
  assert.match(install, /apparmor_restrict_unprivileged_userns/);
  assert.match(install, /profile scalemax-ide "\$APP_DIR\/\$APP_EXE" flags=\(unconfined\) \{\n {2}userns,/);
  assert.match(install, /apparmor_parser -r -T -W "\$PROFILE" >\/dev\/null 2>&1 \|\| \{ rm -f "\$PROFILE"; SANDBOX_SETUID=1; \}/);
  assert.match(install, /if \[ -n "\$SANDBOX_SETUID" \] \|\| ! \{ \[\[ -L \/proc\/self\/ns\/user \]\] && unshare --user true; \}; then\n\s+# [^\n]*\n\s+chmod 4755 "\$APP_DIR\/chrome-sandbox"/);
  assert.match(remove, /if \[ "\$1" = remove \] \|\| \[ "\$1" = purge \]; then[\s\S]*rm -f \/etc\/apparmor\.d\/scalemax-ide/);
  for (const file of [pkg.build.deb.afterInstall, pkg.build.deb.afterRemove]) {
    if (fs.existsSync('/bin/bash')) assert.equal(spawnSync('/bin/bash', ['-n', path.join(ROOT, file)]).status, 0, file);
  }
  const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(workflow, /sudo sysctl -w kernel\.apparmor_restrict_unprivileged_userns=1\n\s+fi\n\s+sudo apt-get install -y "\.\/dist\/ScaleMax-IDE-\$version-amd64\.deb"/);
  assert.match(workflow, /xvfb-run -a node build\/ci-launch\.cjs \/usr\/bin\/scalemax-ide/);
});

test('Windows: notifications carry the app\'s identity (the installer\'s shortcut uses build.appId)', () => {
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  assert.ok(main.includes(`if (process.platform === 'win32') app.setAppUserModelId('${pkg.build.appId}');`));
  assert.ok(main.indexOf('setAppUserModelId') < main.indexOf('app.whenReady()'), 'before the app is ready');
});
