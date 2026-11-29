#!/bin/bash
# The .deb's post-remove script (package.json build.deb.afterRemove): electron-builder's own
# after-remove.tpl (25.1.8), plus the AppArmor profile build/linux/after-install.sh may have
# installed, which goes only when the package is removed (an upgrade's new post-install script
# writes it again). The same brace rule as there: electron-builder fills in ${executable}.

APP_EXE='${executable}'

# Delete the link to the binary
if type update-alternatives >/dev/null 2>&1; then
    update-alternatives --remove "$APP_EXE" "/usr/bin/$APP_EXE"
else
    rm -f "/usr/bin/$APP_EXE"
fi

if [ "$1" = remove ] || [ "$1" = purge ]; then
    if [ -e /etc/apparmor.d/scalemax-ide ]; then
        command -v apparmor_parser >/dev/null 2>&1 && apparmor_parser -R /etc/apparmor.d/scalemax-ide >/dev/null 2>&1
        rm -f /etc/apparmor.d/scalemax-ide
    fi
fi
true
