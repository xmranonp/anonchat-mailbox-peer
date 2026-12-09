#!/usr/bin/env bash
# AnonChat mailbox peer: install from this release folder. Run as root from the unpacked release:
#   sudo ./install.sh [--budget 5GiB] [--mailboxes N] [--quota 160MiB] [--mode private|invite] [--no-image] [--no-apparmor]
#                     [--migrate-test-setup] [--yes]
# Safe to run again (an existing peer.conf, anonrc, disk image and hidden-service key are kept).
#
# What it sets up:
#   /opt/anonchat-mailbox-peer/releases/<version>, /opt/anonchat-mailbox-peer/current -> that release (Node is bundled)
#   users anonchat-mbx (the peer, no network at all) and anonchat-mbx-anon (its own anon, a hidden service only)
#   /etc/anonchat-mailbox-peer/{peer.conf,anonrc,allowed_signers}
#   /var/lib/anonchat-mailbox-peer/store.img (the budget + 1 GiB, ext4 -m 0 -i 8192) mounted on .../data; .../anon for anon
#   systemd units anonchat-mailbox-peer, anonchat-mailbox-anon and the image's mount unit; an AppArmor rule for anon
#   /usr/local/bin/mailbox-peer (the operator's tool; "sudo mailbox-peer update FILE.tar.gz" updates)
set -euo pipefail
umask 022
HERE=$(cd "$(dirname "$0")" && pwd)
VERSION=$(cat "$HERE/VERSION")
BASE=/opt/anonchat-mailbox-peer; ETC=/etc/anonchat-mailbox-peer; VAR=/var/lib/anonchat-mailbox-peer
DATA=$VAR/data; IMG=$VAR/store.img; SOCK=/run/anonchat-mailbox-peer/peer.sock
MOUNT_UNIT=$(systemd-escape --path --suffix=mount "$DATA")
BUDGET=""; MAILBOXES=""; QUOTA=""; MODE=""; IMAGE=1; APPARMOR=1; MIGRATE=0; YES=0

say() { printf '== %s\n' "$*"; }
die() { printf 'install: %s\n' "$*" >&2; exit 1; }
while [ $# -gt 0 ]; do
  case "$1" in
    --budget) BUDGET=${2:?}; shift 2 ;; --mailboxes) MAILBOXES=${2:?}; shift 2 ;; --quota) QUOTA=${2:?}; shift 2 ;;
    --mode) MODE=${2:?}; shift 2 ;; --no-image) IMAGE=0; shift ;; --no-apparmor) APPARMOR=0; shift ;;
    --migrate-test-setup) MIGRATE=1; shift ;; --yes|-y) YES=1; shift ;;
    -h|--help) awk 'NR>1 && /^#/{sub(/^# ?/,""); print; next} NR>1{exit}' "$0"; exit 0 ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
done

# ---- checks before anything changes ------------------------------------------------------------------------------------------------
[ "$(id -u)" = 0 ] || die "run as root (sudo ./install.sh)"
[ -d /run/systemd/system ] || die "systemd is not running here"
OS_ID=$(. /etc/os-release 2>/dev/null; echo "${ID:-}"); OS_NAME=$(. /etc/os-release 2>/dev/null; echo "${PRETTY_NAME:-unknown}")
[ "$OS_ID" = ubuntu ] || echo "note: made for Ubuntu LTS; this is $OS_NAME. Going on."
NODE_SRC="$HERE/node/bin/node"
[ -x "$NODE_SRC" ] || die "the bundled Node is missing ($NODE_SRC)"
"$NODE_SRC" -e 0 2>/dev/null || die "the bundled Node does not run on this machine (wrong architecture? this is $(uname -m))"
[ -x /usr/bin/anon ] || die "anon is not installed: install Anyone's 'anon' package first (https://docs.anyone.io)"
command -v ssh-keygen >/dev/null || die "ssh-keygen is missing (apt install openssh-client): updates are checked with it"
for c in mkfs.ext4 fallocate findmnt runuser; do command -v $c >/dev/null || die "$c is missing"; done
[ -z "$MODE" ] || [ "$MODE" = private ] || [ "$MODE" = invite ] || die "--mode must be private or invite"

# The 0.1.x test setup: a hidden service inside the system anon that points at the same socket. Two addresses for one
# peer would be confusing and both would serve it, so it is either moved over (--migrate-test-setup: same address, same data) or we stop.
OLD_RC=/etc/anon/anonrc; OLD_HS=/var/lib/anon/mailbox
TEST_SETUP=0
if [ -f $OLD_RC ] && grep -qF "HiddenServiceDir $OLD_HS/" $OLD_RC; then TEST_SETUP=1; fi
if [ $TEST_SETUP = 1 ] && [ $MIGRATE = 0 ]; then
  die "found the test setup (a 'HiddenServiceDir $OLD_HS/' block in $OLD_RC).
  Run again with --migrate-test-setup to move it into this package: the same .anyone address and the same mailboxes; the block is
  taken out of $OLD_RC (a copy is kept) and the system anon is reloaded. Your relay or other services in that file are not touched."
fi

# ---- sizes: the budget decides the image; mailboxes x quota must fit in 80 % of it (the peer refuses to start otherwise) -------------
CONF_JS="$HERE/lib/config.mjs"
conf_value() { "$NODE_SRC" --input-type=module -e "import('$CONF_JS').then((m) => { const c = m.loadConf(process.argv[1]); m.checkStartup(c); console.log(c[process.argv[2]]); }).catch((e) => { console.error(e.message); process.exit(1); })" "$@"; }
bytes() { "$NODE_SRC" --input-type=module -e "import('$CONF_JS').then((m) => console.log(m.parseSize(process.argv[1]))).catch((e) => { console.error(e.message); process.exit(1); })" "$1"; }
NEWCONF=""
if [ -f $ETC/peer.conf ]; then
  [ -z "$BUDGET$MAILBOXES$QUOTA$MODE" ] || echo "note: $ETC/peer.conf exists and is kept; --budget/--mailboxes/--quota/--mode are ignored (edit the file instead)"
  BUDGET_B=$(conf_value $ETC/peer.conf diskBudget) || die "$ETC/peer.conf is not valid (above)"
else
  BUDGET=${BUDGET:-5GiB}; QUOTA=${QUOTA:-160MiB}; MODE=${MODE:-private}
  BUDGET_B=$(bytes "$BUDGET") || die "--budget: bad size (like 5GiB)"; QUOTA_B=$(bytes "$QUOTA") || die "--quota: bad size (like 160MiB)"
  # as many as fit in 80 % of the budget, at most 5 per GiB of budget (25 at 5 GiB, 50 at 10 GiB)
  if [ -z "$MAILBOXES" ]; then MAILBOXES=$(( BUDGET_B * 8 / 10 / QUOTA_B )); CAP=$(( BUDGET_B * 5 / 1073741824 )); [ $CAP -ge 1 ] || CAP=1; [ $MAILBOXES -le $CAP ] || MAILBOXES=$CAP; fi
  [ "$MAILBOXES" -ge 1 ] 2>/dev/null || die "a $BUDGET budget has no room for one mailbox of $QUOTA (80 % of the budget is for messages)"
  NEWCONF=$(mktemp)
  cat > "$NEWCONF" <<C
# AnonChat mailbox peer. Restart after a change: systemctl restart anonchat-mailbox-peer
# The disk image is made from disk_budget at install time; a bigger budget later needs a bigger image (see the operator guide).
mode=$MODE
disk_budget=$BUDGET
max_mailboxes=$MAILBOXES
mailbox_quota=$QUOTA
max_keep=7d
idle_delete=90d
token_cap=50%
data_dir=$DATA
socket=$SOCK
admin_socket=/run/anonchat-mailbox-peer/admin.sock
C
  conf_value "$NEWCONF" diskBudget >/dev/null || { rm -f "$NEWCONF"; die "these sizes don't fit (above): more budget, a smaller --quota or fewer --mailboxes"; }
fi
GIB=$((1024 * 1024 * 1024))
IMG_GIB=$(( (BUDGET_B + GIB - 1) / GIB + 1 ))
if [ $IMAGE = 1 ] && [ ! -f $IMG ]; then
  mkdir -p $VAR
  FREE_B=$(( $(df --output=avail -B1 $VAR | tail -1) ))
  [ $FREE_B -ge $(( (IMG_GIB + 2) * GIB )) ] || die "the disk image needs ${IMG_GIB} GiB and 2 GiB must stay free for the system; $((FREE_B / GIB)) GiB free under $VAR.
  Use a smaller --budget, or --no-image to keep the store in a plain folder (then a full store can fill the system disk)."
fi

echo "AnonChat mailbox peer $VERSION"
[ $IMAGE = 1 ] && echo "  store: disk image of ${IMG_GIB} GiB at $IMG" || echo "  store: plain folder $DATA (no disk image)"
[ -n "$NEWCONF" ] && echo "  new peer.conf: mode=$MODE disk_budget=$BUDGET max_mailboxes=$MAILBOXES mailbox_quota=$QUOTA" || echo "  peer.conf: kept"
[ $TEST_SETUP = 1 ] && echo "  moving the test setup over (same address, same data)"
if [ $YES = 0 ] && [ -t 0 ]; then read -r -p "Go ahead? [y/N] " a; [ "$a" = y ] || [ "$a" = Y ] || { rm -f "$NEWCONF"; echo "nothing changed"; exit 1; }; fi

# ---- files ----------------------------------------------------------------------------------------------------------------------
say "files"
REL=$BASE/releases/$VERSION
mkdir -p $BASE/releases
if [ "$HERE" != "$REL" ]; then rm -rf "$REL.new"; cp -a "$HERE" "$REL.new"; rm -rf "$REL"; mv "$REL.new" "$REL"; fi
chown -R root:root $BASE; chmod -R go-w $BASE
ln -sfn "releases/$VERSION" $BASE/current.new && mv -T $BASE/current.new $BASE/current
NODE=$BASE/current/node/bin/node

say "users"
getent group anonchat-mbx >/dev/null || groupadd --system anonchat-mbx
id anonchat-mbx >/dev/null 2>&1 || useradd --system --gid anonchat-mbx --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin anonchat-mbx
[ "$(id -gn anonchat-mbx)" = anonchat-mbx ] || usermod -g anonchat-mbx anonchat-mbx          # the test setup's user had debian-anon as its group
id anonchat-mbx-anon >/dev/null 2>&1 || useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin anonchat-mbx-anon

say "config"
install -d -m 0755 $ETC
if [ -n "$NEWCONF" ]; then install -m 0644 "$NEWCONF" $ETC/peer.conf; rm -f "$NEWCONF"; fi
[ -f $ETC/anonrc ] || install -m 0644 "$HERE/packaging/files/anonrc" $ETC/anonrc
install -m 0644 "$HERE/allowed_signers" $ETC/allowed_signers          # the release key: update.sh accepts only releases it signed

# ---- stop what runs, and the test setup's hidden service --------------------------------------------------------------------------
systemctl stop anonchat-mailbox-anon 2>/dev/null || true
systemctl stop anonchat-mailbox-peer 2>/dev/null || true
install -d $VAR; chown root:root $VAR; chmod 0755 $VAR          # was the test setup's state folder (0700, the peer's); now only a parent
install -d -m 0700 -o anonchat-mbx-anon -g anonchat-mbx-anon $VAR/anon
if [ $TEST_SETUP = 1 ]; then
  say "moving the test setup's hidden service"
  if [ ! -f $VAR/anon/service/hs_ed25519_secret_key ]; then
    install -d -m 0700 -o anonchat-mbx-anon -g anonchat-mbx-anon $VAR/anon/service
    for f in hs_ed25519_secret_key hs_ed25519_public_key hostname; do install -m 0600 -o anonchat-mbx-anon -g anonchat-mbx-anon $OLD_HS/$f $VAR/anon/service/$f; done
  fi
  cp -a $OLD_RC $OLD_RC.bak.mailbox-package
  # take out the block from "# mailbox peer" (or its HiddenServiceDir line) up to the next blank line or other HiddenServiceDir
  awk -v d="HiddenServiceDir $OLD_HS/" '
    $0 == "# mailbox peer" { skip = 1; next }
    $0 == d { skip = 1; next }
    skip && (/^[ \t]*$/ || (/^HiddenServiceDir / && $0 != d)) { skip = 0 }
    skip && /^(HiddenService|#)/ { next }
    { skip = 0; print }' $OLD_RC.bak.mailbox-package > $OLD_RC.new
  if grep -qF "$OLD_HS" $OLD_RC.new || grep -qF "$SOCK" $OLD_RC.new; then rm -f $OLD_RC.new; die "couldn't take the mailbox block out of $OLD_RC cleanly; nothing there was changed"; fi
  chmod --reference=$OLD_RC $OLD_RC.new; mv $OLD_RC.new $OLD_RC
  systemctl reload anon@default 2>/dev/null || systemctl restart anon@default || true
  sleep 3; systemctl is-active --quiet anon@default || { cp -a $OLD_RC.bak.mailbox-package $OLD_RC; systemctl restart anon@default || true; die "the system anon stopped after taking the block out; the old $OLD_RC is back"; }
  echo "  the system anon no longer serves the peer (its old copy: $OLD_RC.bak.mailbox-package)"
  [ ! -d /opt/mailbox-peer ] || { rm -rf /opt/mailbox-peer; echo "  removed the test setup's /opt/mailbox-peer"; }
fi

# ---- the store's disk image -----------------------------------------------------------------------------------------------------
if [ $IMAGE = 1 ]; then
  say "store disk image"
  if [ ! -f $IMG ]; then
    # real blocks, not a sparse file: the space is the store's
    fallocate -l ${IMG_GIB}G $IMG.new 2>/dev/null || dd if=/dev/zero of=$IMG.new bs=1M count=$((IMG_GIB * 1024)) status=none
    chmod 0600 $IMG.new
    mkfs.ext4 -q -F -m 0 -i 8192 -L mbxstore $IMG.new
    mv $IMG.new $IMG
  fi
  install -m 0644 "$HERE/packaging/files/data.mount" "/etc/systemd/system/$MOUNT_UNIT"
  systemctl daemon-reload
  if ! findmnt -n "$DATA" >/dev/null && [ -d "$DATA" ] && [ -n "$(ls -A "$DATA" 2>/dev/null)" ]; then
    # a store in a plain folder already (the test setup): copy it into the image, check the copy, keep the old folder aside
    say "copying the existing store into the image"
    T=$(mktemp -d); mount -o loop $IMG "$T"
    if [ -n "$(ls -A "$T" | grep -v '^lost+found$')" ]; then umount "$T"; rmdir "$T"; die "the image is not empty and $DATA has data too: sort this out by hand"; fi
    cp -a "$DATA/." "$T/"; sync
    diff -r --no-dereference "$DATA" "$T" -x lost+found >/dev/null || { umount "$T"; rmdir "$T"; die "the copy into the image differs from $DATA; nothing switched"; }
    umount "$T"; rmdir "$T"
    OLD="$VAR/data.before-image-$(date +%Y%m%d-%H%M%S)"; mv "$DATA" "$OLD"; chmod 0700 "$OLD"
    echo "  the old folder is kept at $OLD (delete it once the peer runs well)"
  fi
  mkdir -p "$DATA"
  systemctl enable --now "$MOUNT_UNIT" >/dev/null 2>&1 || true
  findmnt -n "$DATA" >/dev/null || die "the image did not mount on $DATA (journalctl -u $MOUNT_UNIT)"
else
  rm -f "/etc/systemd/system/$MOUNT_UNIT"
fi

# ---- AppArmor: Anyone's profile for anon, with this instance's paths -----------------------------------------------------------------
AA_PROFILE=""
for p in /etc/apparmor.d/system_anon /etc/apparmor.d/*system_anon*; do [ -f "$p" ] && { AA_PROFILE=$p; break; }; done
if [ $APPARMOR = 1 ] && [ -n "$AA_PROFILE" ] && command -v apparmor_parser >/dev/null; then
  say "AppArmor rule for anon"
  L=/etc/apparmor.d/local/system_anon; mkdir -p /etc/apparmor.d/local; touch $L
  sed -i '/^# anonchat-mailbox-peer begin/,/^# anonchat-mailbox-peer end/d' $L
  cat "$HERE/packaging/files/apparmor-local" >> $L
  apparmor_parser -r "$AA_PROFILE" || die "AppArmor did not take the rule (above); --no-apparmor runs this anon without the profile"
fi

# ---- units ------------------------------------------------------------------------------------------------------------------------
say "services"
install -m 0644 "$HERE/packaging/files/anonchat-mailbox-peer.service" /etc/systemd/system/
install -m 0644 "$HERE/packaging/files/anonchat-mailbox-anon.service" /etc/systemd/system/
if [ $APPARMOR = 0 ] || [ -z "$AA_PROFILE" ]; then sed -i 's/^AppArmorProfile=/#AppArmorProfile=/' /etc/systemd/system/anonchat-mailbox-anon.service; fi
install -m 0755 "$HERE/packaging/files/mailbox-peer" /usr/local/bin/mailbox-peer
systemctl daemon-reload
systemctl enable anonchat-mailbox-peer anonchat-mailbox-anon >/dev/null 2>&1
systemctl restart anonchat-mailbox-peer
for i in $(seq 1 20); do [ -S $SOCK ] && break; sleep 0.5; done
if ! systemctl is-active --quiet anonchat-mailbox-peer || [ ! -S $SOCK ]; then
  journalctl -u anonchat-mailbox-peer -n 20 --no-pager; die "the peer did not start (above)"
fi
"$NODE" -e "require('http').get({ socketPath: '$SOCK', path: '/swarm/v1/hello' }, (r) => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))" \
  || die "the peer runs but does not answer on $SOCK"
echo "  peer: running, answers on its socket"
systemctl restart anonchat-mailbox-anon
HN=$VAR/anon/service/hostname
for i in $(seq 1 60); do [ -f $HN ] && systemctl is-active --quiet anonchat-mailbox-anon && break; sleep 1; done
if ! systemctl is-active --quiet anonchat-mailbox-anon || [ ! -f $HN ]; then
  journalctl -u anonchat-mailbox-anon -n 20 --no-pager
  journalctl -k --since -5min --no-pager 2>/dev/null | grep -i 'apparmor.*denied.*anon' | tail -5 || true
  die "anon did not start its hidden service (above)"
fi
echo "  anon: running"

say "self-tests with the bundled Node"
ST_LOG=$(mktemp)
if (cd $BASE/current && timeout 300 "$NODE" --test --test-reporter=tap --test-force-exit test/hpke.test.mjs test/config.test.mjs test/vectors.test.mjs test/tool.test.mjs test/nonetwork.test.mjs >"$ST_LOG" 2>&1); then
  grep -E '^# (pass|skipped)' "$ST_LOG" | tr '\n' ' '; echo
else
  grep -E '^not ok|^# (pass|fail)' "$ST_LOG" | head -12
  echo "WARNING: some self-tests failed (above; the full log: $ST_LOG). The peer runs, but please report this."
fi

# keep the three newest releases
ls -1dt $BASE/releases/*/ 2>/dev/null | tail -n +4 | while read -r d; do [ "$(readlink -f $BASE/current)" = "$(readlink -f "$d")" ] || rm -rf "$d"; done

echo
echo "The mailbox peer $VERSION is running."
echo "Address: $(cat $HN)"
echo "  sudo mailbox-peer status            space, mailboxes, counters"
echo "  sudo mailbox-peer invite create     an invite for one person"
echo "  sudo mailbox-peer check             checks this install (no network of its own, hardening, the hidden service)"
if [ $TEST_SETUP = 1 ]; then
  echo "The address is the test setup's, now published by the peer's own anon. Clients that knew it may not reach it for up to an hour"
  echo "(the same as after an anon restart); 'SIGNAL NEWNYM' on a client's anon ends that at once."
else
  echo "A new address takes a few minutes to be reachable."
fi
