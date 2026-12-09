#!/usr/bin/env bash
# AnonChat mailbox peer: remove it.   sudo /opt/anonchat-mailbox-peer/current/uninstall.sh [--purge] [--yes]
# Without --purge the store, the hidden-service key (the address) and /etc/anonchat-mailbox-peer stay, so a new install picks them up.
# --purge deletes them too, and the two users: the held messages and the address are gone for good.
set -euo pipefail
ETC=/etc/anonchat-mailbox-peer; VAR=/var/lib/anonchat-mailbox-peer; DATA=$VAR/data
PURGE=0; YES=0
for a in "$@"; do case "$a" in --purge) PURGE=1 ;; --yes|-y) YES=1 ;; -h|--help) awk 'NR>1 && /^#/{sub(/^# ?/,""); print; next} NR>1{exit}' "$0"; exit 0 ;; *) echo "unknown option $a" >&2; exit 2 ;; esac; done
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
MOUNT_UNIT=$(systemd-escape --path --suffix=mount "$DATA")
if [ $PURGE = 1 ] && [ $YES = 0 ]; then
  [ -t 0 ] || { echo "--purge deletes the held messages and the address; add --yes to confirm" >&2; exit 2; }
  read -r -p "Delete the store (held messages) and the hidden-service key (the address) for good? Type 'delete': " a; [ "$a" = delete ] || { echo "nothing changed"; exit 1; }
fi
systemctl disable --now anonchat-mailbox-anon anonchat-mailbox-peer >/dev/null 2>&1 || true
systemctl disable --now "$MOUNT_UNIT" >/dev/null 2>&1 || true
findmnt -n "$DATA" >/dev/null && umount "$DATA"
rm -f /etc/systemd/system/anonchat-mailbox-peer.service /etc/systemd/system/anonchat-mailbox-anon.service "/etc/systemd/system/$MOUNT_UNIT" /usr/local/bin/mailbox-peer
systemctl daemon-reload
L=/etc/apparmor.d/local/system_anon
if [ -f $L ] && grep -q '^# anonchat-mailbox-peer begin' $L; then
  sed -i '/^# anonchat-mailbox-peer begin/,/^# anonchat-mailbox-peer end/d' $L
  for p in /etc/apparmor.d/system_anon /etc/apparmor.d/*system_anon*; do [ -f "$p" ] && { apparmor_parser -r "$p" || true; break; }; done
fi
rm -rf /opt/anonchat-mailbox-peer
if [ $PURGE = 1 ]; then
  rm -rf "$VAR" "$ETC" /run/anonchat-mailbox-peer
  userdel anonchat-mbx-anon 2>/dev/null || true; userdel anonchat-mbx 2>/dev/null || true
  getent group anonchat-mbx >/dev/null && groupdel anonchat-mbx 2>/dev/null || true
  getent group anonchat-mbx-anon >/dev/null && groupdel anonchat-mbx-anon 2>/dev/null || true
  echo "Removed, with the store, the address and the settings."
else
  echo "Removed. Kept: $VAR (store$( [ -f $VAR/store.img ] && echo ' image') and hidden-service key) and $ETC. --purge deletes them."
fi
