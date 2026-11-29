#!/bin/bash
# The .deb's post-install script (package.json build.deb.afterInstall). electron-builder fills in
# its two names (the executable and the install folder under /opt) before fpm packs it; every
# other shell variable here is written without braces, which electron-builder would take for one
# of its own. Its first part is electron-builder's own after-install.tpl (25.1.8, read in this
# repository): the /usr/bin link, the setuid sandbox helper when user namespaces do not work, and
# the desktop and MIME databases.
#
# Added (final review F2 I4): Ubuntu 23.10 and later restrict unprivileged user namespaces with
# AppArmor (kernel.apparmor_restrict_unprivileged_userns=1). `unshare --user` still works for root,
# who runs this script, so the template's test would keep Chromium's helper without setuid, and
# the app would not start for a normal user. Where that restriction exists, an AppArmor profile
# that allows the app user namespaces is installed (what Chrome and VS Code ship), and if it
# cannot be loaded the helper is made setuid instead, as on systems without user namespaces.
# None of this has run on a real Linux machine yet (README, HANDOFF §10).

APP_DIR='/opt/${sanitizedProductName}'
APP_EXE='${executable}'
PROFILE=/etc/apparmor.d/scalemax-ide

if type update-alternatives 2>/dev/null >&1; then
    # Remove previous link if it doesn't use update-alternatives
    if [ -L "/usr/bin/$APP_EXE" -a -e "/usr/bin/$APP_EXE" -a "`readlink "/usr/bin/$APP_EXE"`" != "/etc/alternatives/$APP_EXE" ]; then
        rm -f "/usr/bin/$APP_EXE"
    fi
    update-alternatives --install "/usr/bin/$APP_EXE" "$APP_EXE" "$APP_DIR/$APP_EXE" 100 || ln -sf "$APP_DIR/$APP_EXE" "/usr/bin/$APP_EXE"
else
    ln -sf "$APP_DIR/$APP_EXE" "/usr/bin/$APP_EXE"
fi

# AppArmor's restriction of user namespaces (Ubuntu 23.10 and later): a profile for the app.
SANDBOX_SETUID=
if [ -e /proc/sys/kernel/apparmor_restrict_unprivileged_userns ] && [ "`cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null`" != 0 ]; then
    if [ -d /etc/apparmor.d ] && [ -e /etc/apparmor.d/abi/4.0 ] && command -v apparmor_parser >/dev/null 2>&1; then
        cat > "$PROFILE" <<SCALEMAX_PROFILE_EOF
# Written by the ScaleMax IDE package: lets its Chromium create the user namespaces its sandbox
# needs, as AppArmor otherwise refuses them on this system. Removed with the package.
abi <abi/4.0>,
include <tunables/global>

profile scalemax-ide "$APP_DIR/$APP_EXE" flags=(unconfined) {
  userns,

  include if exists <local/scalemax-ide>
}
SCALEMAX_PROFILE_EOF
        apparmor_parser -r -T -W "$PROFILE" >/dev/null 2>&1 || { rm -f "$PROFILE"; SANDBOX_SETUID=1; }
    else
        SANDBOX_SETUID=1
    fi
fi

# Check if user namespaces are supported by the kernel and working with a quick test:
if [ -n "$SANDBOX_SETUID" ] || ! { [[ -L /proc/self/ns/user ]] && unshare --user true; }; then
    # Use SUID chrome-sandbox only on systems without (usable) user namespaces:
    chmod 4755 "$APP_DIR/chrome-sandbox" || true
else
    chmod 0755 "$APP_DIR/chrome-sandbox" || true
fi

if hash update-mime-database 2>/dev/null; then
    update-mime-database /usr/share/mime || true
fi

if hash update-desktop-database 2>/dev/null; then
    update-desktop-database /usr/share/applications || true
fi
