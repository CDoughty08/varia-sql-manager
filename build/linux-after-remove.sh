#!/bin/bash
set -e

ACTION="$1"
case "$ACTION" in
  remove|purge|'')
    ;;
  *)
    exit 0
    ;;
esac

BIN_PATH='/opt/${sanitizedProductName}/${executable}'
LINK_PATH='/usr/bin/${executable}'
APPARMOR_PROFILE_TARGET='/etc/apparmor.d/${executable}'

if type update-alternatives >/dev/null 2>&1; then
  update-alternatives --remove '${executable}' "$BIN_PATH" || true
fi
if [ -L "$LINK_PATH" ] && [ "$(readlink "$LINK_PATH")" = "$BIN_PATH" ]; then
  rm -f "$LINK_PATH"
fi

if [ -f "$APPARMOR_PROFILE_TARGET" ]; then
  if command -v apparmor_parser >/dev/null 2>&1 && { [ -d /sys/kernel/security/apparmor ] || apparmor_status --enabled >/dev/null 2>&1; }; then
    if ! { [ -x /usr/bin/ischroot ] && /usr/bin/ischroot; }; then
      apparmor_parser --remove "$APPARMOR_PROFILE_TARGET" || true
    fi
  fi
  rm -f "$APPARMOR_PROFILE_TARGET"
fi

if command -v update-mime-database >/dev/null 2>&1; then
  update-mime-database /usr/share/mime || true
fi

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database /usr/share/applications || true
fi
