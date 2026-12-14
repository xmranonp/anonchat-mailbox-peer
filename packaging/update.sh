#!/usr/bin/env bash
# AnonChat mailbox peer: update to a signed release.   sudo mailbox-peer update anonchat-mailbox-peer-<version>-linux-<arch>.tar.gz
#   [--sig FILE] (default: the tarball's name + .sig)   [--force] (install the same version again)
# Only a release signed with the key in /etc/anonchat-mailbox-peer/allowed_signers is accepted. Its self-tests run before anything
# switches; then the peer restarts on the new release, and if it doesn't start and answer, the old release comes back.
# anon is restarted only when its unit changed (a restart makes the address unreachable for many clients for up to an hour).
set -euo pipefail
umask 022
BASE=/opt/anonchat-mailbox-peer; ETC=/etc/anonchat-mailbox-peer; SOCK=/run/anonchat-mailbox-peer/peer.sock
NS=anonchat-mailbox-peer
die() { printf 'update: %s\n' "$*" >&2; exit 1; }
TAR=""; SIG=""; FORCE=0
while [ $# -gt 0 ]; do
  case "$1" in --sig) SIG=${2:?}; shift 2 ;; --force) FORCE=1; shift ;; -h|--help) awk 'NR>1 && /^#/{sub(/^# ?/,""); print; next} NR>1{exit}' "$0"; exit 0 ;; -*) die "unknown option $1" ;; *) TAR=$1; shift ;; esac
done
[ "$(id -u)" = 0 ] || die "run as root (sudo mailbox-peer update FILE)"
[ -n "$TAR" ] && [ -f "$TAR" ] || die "usage: sudo mailbox-peer update anonchat-mailbox-peer-<version>-linux-<arch>.tar.gz"
SIG=${SIG:-$TAR.sig}; [ -f "$SIG" ] || die "no signature: $SIG"
[ -f $ETC/allowed_signers ] || die "$ETC/allowed_signers is missing: was this installed with install.sh?"

echo "== signature"
ssh-keygen -Y verify -f $ETC/allowed_signers -I $NS -n $NS -s "$SIG" < "$TAR" || die "the signature does not match the release key: not installed"

echo "== unpacking"
STAGE=$(mktemp -d $BASE/.stage.XXXXXX); trap 'rm -rf "$STAGE"' EXIT
tar -xzf "$TAR" -C "$STAGE" --no-same-owner --no-same-permissions
[ "$(ls -A "$STAGE" | wc -l)" = 1 ] || die "unexpected tarball layout"
NEW=$STAGE/$(ls -A "$STAGE"); VERSION=$(cat "$NEW/VERSION")
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?$ ]] || die "bad version in the release"
(cd "$NEW" && sha256sum --quiet -c MANIFEST.sha256) || die "files in the release don't match its manifest"
"$NEW/node/bin/node" -e 0 2>/dev/null || die "the release's Node does not run here (another architecture?)"
CUR=$(readlink -f $BASE/current); CUR_VERSION=$(cat "$CUR/VERSION")
CUR_FORMAT=$(cat "$CUR/DATA_FORMAT" 2>/dev/null || echo 1); NEW_FORMAT=$(cat "$NEW/DATA_FORMAT")
[ "$NEW_FORMAT" -ge "$CUR_FORMAT" ] || die "$VERSION keeps its data in an older format ($NEW_FORMAT) than $CUR_VERSION ($CUR_FORMAT): it can't read this store"
if [ "$VERSION" = "$CUR_VERSION" ] && [ $FORCE = 0 ]; then echo "$VERSION is already installed (--force installs it again)"; exit 0; fi
echo "  $CUR_VERSION -> $VERSION"

echo "== self-tests of $VERSION"
(cd "$NEW" && timeout 300 node/bin/node --test --test-reporter=tap --test-force-exit test/hpke.test.mjs test/config.test.mjs test/vectors.test.mjs test/tool.test.mjs test/nonetwork.test.mjs >"$STAGE/selftest.log" 2>&1) \
  || { grep -E '^not ok|^# (pass|fail)' "$STAGE/selftest.log" | head -20; die "the self-tests of $VERSION failed: nothing changed"; }
grep -E '^# (pass|fail)' "$STAGE/selftest.log"
"$NEW/node/bin/node" --input-type=module -e "import('$NEW/lib/config.mjs').then((m) => m.checkStartup(m.loadConf('$ETC/peer.conf'))).catch((e) => { console.error(e.message); process.exit(1); })" \
  || die "$VERSION does not accept $ETC/peer.conf (above): nothing changed"

echo "== switching"
REL=$BASE/releases/$VERSION
[ "$REL" = "$CUR" ] && { rm -rf "$REL.old"; mv "$REL" "$REL.old"; CUR=$REL.old; ln -sfn "releases/$VERSION.old" $BASE/current.new && mv -T $BASE/current.new $BASE/current; }
rm -rf "$REL"; mv "$NEW" "$REL"; chown -R root:root "$REL"; chmod -R go-w "$REL"
U=/etc/systemd/system; SAVE=$STAGE/units; mkdir -p "$SAVE"
cp -a $U/anonchat-mailbox-peer.service $U/anonchat-mailbox-anon.service /usr/local/bin/mailbox-peer $ETC/allowed_signers "$SAVE/"
ANON_CHANGED=0
cmp -s "$REL/packaging/files/anonchat-mailbox-anon.service" <(sed 's/^#AppArmorProfile=/AppArmorProfile=/' $U/anonchat-mailbox-anon.service) || ANON_CHANGED=1
install -m 0644 "$REL/packaging/files/anonchat-mailbox-peer.service" $U/
if [ $ANON_CHANGED = 1 ]; then
  install -m 0644 "$REL/packaging/files/anonchat-mailbox-anon.service" $U/
  grep -q '^#AppArmorProfile=' "$SAVE/anonchat-mailbox-anon.service" && sed -i 's/^AppArmorProfile=/#AppArmorProfile=/' $U/anonchat-mailbox-anon.service
fi
install -m 0755 "$REL/packaging/files/mailbox-peer" /usr/local/bin/mailbox-peer
install -m 0644 "$REL/allowed_signers" $ETC/allowed_signers          # signed with the key before it, so a new key can only come from the old one
ln -sfn "releases/$VERSION" $BASE/current.new && mv -T $BASE/current.new $BASE/current
systemctl daemon-reload

healthy() {
  for i in $(seq 1 30); do
    if systemctl is-active --quiet anonchat-mailbox-peer && [ -S $SOCK ] && \
       $BASE/current/node/bin/node -e "require('http').get({ socketPath: '$SOCK', path: '/swarm/v1/hello' }, (r) => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))" 2>/dev/null && \
       /usr/local/bin/mailbox-peer status >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  return 1
}
systemctl reset-failed anonchat-mailbox-peer 2>/dev/null || true          # a peer that had stopped, even after many tries to start it
systemctl restart anonchat-mailbox-peer
if ! healthy; then
  journalctl -u anonchat-mailbox-peer -n 20 --no-pager
  if [ "$NEW_FORMAT" != "$CUR_FORMAT" ]; then systemctl stop anonchat-mailbox-peer; die "$VERSION did not start, and it changes the data format, so the old release can't simply come back. The store is untouched apart from what $VERSION did; see section 9 of OPERATOR-GUIDE.md."; fi
  echo "== $VERSION did not start (above): going back to $CUR_VERSION"
  cp -a "$SAVE/anonchat-mailbox-peer.service" "$SAVE/anonchat-mailbox-anon.service" $U/; cp -a "$SAVE/mailbox-peer" /usr/local/bin/; cp -a "$SAVE/allowed_signers" $ETC/
  ln -sfn "${CUR#$BASE/}" $BASE/current.new && mv -T $BASE/current.new $BASE/current
  rm -rf "$REL"
  systemctl daemon-reload; systemctl restart anonchat-mailbox-peer
  healthy && die "back on $CUR_VERSION, which runs; $VERSION was not kept as current" || die "back on $CUR_VERSION, but it doesn't answer either: journalctl -u anonchat-mailbox-peer"
fi
echo "  the peer runs $VERSION"
if [ $ANON_CHANGED = 1 ]; then
  echo "  anon's unit changed: restarting anon (clients may not reach this peer for up to an hour; their messages wait in their apps)"
  systemctl restart anonchat-mailbox-anon
  sleep 5; systemctl is-active --quiet anonchat-mailbox-anon || { journalctl -u anonchat-mailbox-anon -n 20 --no-pager; die "anon did not start after its unit changed (above)"; }
fi
[ -d "$REL.old" ] && rm -rf "$REL.old"
ls -1dt $BASE/releases/*/ 2>/dev/null | tail -n +4 | while read -r d; do [ "$(readlink -f $BASE/current)" = "$(readlink -f "$d")" ] || rm -rf "$d"; done
echo "Updated to $VERSION."
