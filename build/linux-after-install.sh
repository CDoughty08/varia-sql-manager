#!/bin/bash
set -e

BIN_PATH='/opt/${sanitizedProductName}/${executable}'
SANDBOX_PATH='/opt/${sanitizedProductName}/chrome-sandbox'
LINK_PATH='/usr/bin/${executable}'
APPARMOR_PROFILE_TARGET='/etc/apparmor.d/${executable}'

if type update-alternatives >/dev/null 2>&1; then
  if [ -L "$LINK_PATH" ] && [ -e "$LINK_PATH" ] && [ "$(readlink "$LINK_PATH")" != '/etc/alternatives/${executable}' ]; then
    rm -f "$LINK_PATH"
  fi
  update-alternatives --install "$LINK_PATH" '${executable}' "$BIN_PATH" 100 || ln -sf "$BIN_PATH" "$LINK_PATH"
else
  ln -sf "$BIN_PATH" "$LINK_PATH"
fi

# Never install chrome-sandbox setuid root; Ubuntu 23.10+/24.04+ uses the AppArmor userns profile below.
if [ -e "$SANDBOX_PATH" ]; then
  chmod 0755 "$SANDBOX_PATH" || true
fi

if command -v update-mime-database >/dev/null 2>&1; then
  update-mime-database /usr/share/mime || true
fi

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database /usr/share/applications || true
fi

# Install an AppArmor profile granting unprivileged user namespaces (Ubuntu 23.10+/24.04+ standard pattern).
# Validate with --skip-kernel-load first so older distributions without abi/4.0 skip cleanly.
if [ -d /etc/apparmor.d ] && command -v apparmor_parser >/dev/null 2>&1 && { [ -d /sys/kernel/security/apparmor ] || apparmor_status --enabled >/dev/null 2>&1; }; then
  PROFILE_TMP="$(mktemp)"
  trap 'rm -f "$PROFILE_TMP"' EXIT
  cat > "$PROFILE_TMP" <<'EOF'
abi <abi/4.0>,
include <tunables/global>

profile "${executable}" "/opt/${sanitizedProductName}/${executable}" flags=(unconfined) {
  userns,

  # Site-specific additions and overrides. See local/README for details.
  include if exists <local/${executable}>
}
EOF
  if apparmor_parser --skip-kernel-load --debug "$PROFILE_TMP" >/dev/null 2>&1; then
    install -m 0644 "$PROFILE_TMP" "$APPARMOR_PROFILE_TARGET"
    if ! { [ -x /usr/bin/ischroot ] && /usr/bin/ischroot; }; then
      apparmor_parser --replace --write-cache --skip-read-cache "$APPARMOR_PROFILE_TARGET" || true
    fi
  fi
  rm -f "$PROFILE_TMP"
  trap - EXIT
fi
