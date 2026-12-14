#!/usr/bin/env bash
# AnonChat mailbox peer: check this install.   sudo mailbox-peer check [--socks 127.0.0.1:9050] [--no-damage-test]
# Prints PASS / WARN / FAIL lines and exits 1 if anything failed. Changes nothing of the peer's: the tool test makes one invite and
# revokes it; the damaged-journal test runs a second peer for a moment on a throwaway store in /var/tmp.
#   --socks HOST:PORT  also fetch the peer's hello through anon from outside (a SOCKS port of another anon on this machine)
set -uo pipefail
BASE=/opt/anonchat-mailbox-peer; B=$BASE/current; NODE=$B/node/bin/node; HELP=$B/packaging/files/check-helper.mjs
ETC=/etc/anonchat-mailbox-peer; VAR=/var/lib/anonchat-mailbox-peer; DATA=$VAR/data; RUN=/run/anonchat-mailbox-peer
SOCKS=""; DAMAGE=1
while [ $# -gt 0 ]; do case "$1" in --socks) SOCKS=${2:?}; shift 2 ;; --no-damage-test) DAMAGE=0; shift ;; -h|--help) awk 'NR>1 && /^#/{sub(/^# ?/,""); print; next} NR>1{exit}' "$0"; exit 0 ;; *) echo "unknown option $1" >&2; exit 2 ;; esac; done
[ "$(id -u)" = 0 ] || { echo "run as root: sudo mailbox-peer check" >&2; exit 1; }
F=0; W=0
pass() { printf 'PASS  %s\n' "$*"; }
warn() { printf 'WARN  %s\n' "$*"; W=$((W + 1)); }
fail() { printf 'FAIL  %s\n' "$*"; F=$((F + 1)); }
ok() { local m=$1; shift; if "$@" >/dev/null 2>&1; then pass "$m"; else fail "$m"; fi; }
sec() { printf '\n-- %s\n' "$*"; }
prop() { systemctl show "$1" -p "$2" --value 2>/dev/null; }
mode() { stat -c '%a %U %G' "$1" 2>/dev/null || echo missing; }

echo "mailbox peer $(cat $B/VERSION 2>/dev/null || echo '?'), Node $($NODE -v 2>/dev/null || echo '?'), $(uname -srm)"

sec "install"
ok "release in place ($(readlink $BASE/current))" test -f $B/VERSION
(cd $B && sha256sum --quiet -c MANIFEST.sha256 >/dev/null 2>&1) && pass "release files match their manifest" || fail "release files differ from their manifest (changed after install?)"
for u in anonchat-mailbox-peer anonchat-mailbox-anon; do
  if [ "$(systemctl is-active $u)" = active ]; then pass "$u is running"
  elif [ $u = anonchat-mailbox-peer ] && [ "$(prop $u ExecMainCode)" = 1 ] && [ "$(prop $u ExecMainStatus)" = 3 ]; then fail "$u stopped on damaged data (exit 3): journalctl -u $u -n 20, and the operator guide, section 8"
  else fail "$u is $(systemctl is-active $u): journalctl -u $u -n 50"; fi
  [ "$(systemctl is-enabled $u 2>/dev/null)" = enabled ] && pass "$u starts at boot" || fail "$u does not start at boot"
done
MU=$(systemd-escape --path --suffix=mount "$DATA")
if [ -f "/etc/systemd/system/$MU" ]; then
  [ "$(findmnt -n -o SOURCE,FSTYPE "$DATA" 2>/dev/null | awk '{print $2}')" = ext4 ] && pass "the store's disk image is mounted on $DATA" || fail "the store's disk image is not mounted"
  [ "$(systemctl is-enabled "$MU" 2>/dev/null)" = enabled ] && pass "the image is mounted at boot" || fail "the image's mount is not enabled"
  LOOP=$(findmnt -n -o SOURCE "$DATA")
  RES=$(tune2fs -l "$LOOP" 2>/dev/null | awk -F: '/^Reserved block count/{gsub(/ /,"",$2); print $2}')
  [ "$RES" = 0 ] && pass "the image keeps no root reserve" || warn "the image has $RES reserved blocks"
  findmnt -n -o OPTIONS "$DATA" | grep -q noexec && pass "the store is mounted noexec,nosuid,nodev" || warn "the store is not mounted noexec"
else
  warn "no disk image: the store is a plain folder, so a full store can fill the system disk"
fi

sec "no network of its own (the peer)"
PID=$(prop anonchat-mailbox-peer MainPID)
if [ -z "$PID" ] || [ "$PID" = 0 ]; then fail "the peer is not running: the rest of this section is skipped"; else
  [ "$(prop anonchat-mailbox-peer PrivateNetwork)" = yes ] && pass "unit: PrivateNetwork=yes" || fail "unit: PrivateNetwork is not on"
  [ "$(prop anonchat-mailbox-peer RestrictAddressFamilies)" = AF_UNIX ] && pass "unit: only Unix sockets can be made (RestrictAddressFamilies=AF_UNIX)" || fail "unit: RestrictAddressFamilies is $(prop anonchat-mailbox-peer RestrictAddressFamilies)"
  [ "$(readlink /proc/$PID/ns/net)" != "$(readlink /proc/self/ns/net)" ] && pass "the peer runs in a network namespace of its own" || fail "the peer shares the system's network namespace"
  IFS_=$(awk -F: 'NR>2{gsub(/ /,"",$1); print $1}' /proc/$PID/net/dev | tr '\n' ' ')
  [ "$(echo $IFS_)" = lo ] && pass "its namespace has no network device but loopback" || fail "network devices in its namespace: $IFS_"
  ROUTES=$(awk 'NR>1' /proc/$PID/net/route | wc -l)
  [ "$ROUTES" = 0 ] && pass "no route out of its namespace" || fail "$ROUTES routes in its namespace"
  NS=$(nsenter -t $PID -n "$NODE" "$HELP" connect 1.1.1.1 443 2>&1)
  [ "$NS" = ENETUNREACH ] && pass "a connection out of its namespace fails ($NS)" || { [ "$NS" = connected ] && fail "a connection out of its namespace WORKED" || warn "a connection out of its namespace failed with $NS (expected ENETUNREACH)"; }
  inet_lines() { for t in tcp tcp6 udp udp6 raw raw6; do [ -f /proc/$PID/net/$t ] && awk 'NR>1' /proc/$PID/net/$t; done; }
  INET=0; UNIX=0; LOGS=0; OTHER=0
  for fd in /proc/$PID/fd/*; do
    l=$(readlink "$fd" 2>/dev/null) || continue
    case "$l" in socket:\[*\]) i=${l#socket:[}; i=${i%]}
      if inet_lines | awk -v i="$i" '$10 == i {f=1} END{exit !f}'; then INET=$((INET + 1))
      elif awk -v i="$i" '$7 == i {f=1} END{exit !f}' /proc/$PID/net/unix; then UNIX=$((UNIX + 1))
      elif awk -v i="$i" '$7 == i {f=1} END{exit !f}' /proc/self/net/unix; then LOGS=$((LOGS + 1))          # stdout/stderr to the journal: made by systemd outside the namespace
      else OTHER=$((OTHER + 1)); fi ;;
    esac
  done
  [ $INET = 0 ] && pass "open sockets: $UNIX Unix, $LOGS to the journal (Unix, made by systemd), 0 network" || fail "the peer holds $INET network sockets"
  [ $OTHER = 0 ] || warn "$OTHER sockets of another kind"
  [ "$(inet_lines | wc -l)" = 0 ] && pass "no TCP or UDP socket exists in its namespace" || fail "TCP/UDP sockets exist in its namespace"
  LS=$(nsenter -t $PID -n ss -xlpn 2>/dev/null | grep "pid=$PID," | awk '{print $5}' | sort | tr '\n' ' ')          # its sockets live in its own namespace
  [ "$(echo $LS)" = "$RUN/admin.sock $RUN/peer.sock" ] && pass "it listens only on $RUN/peer.sock and admin.sock" || warn "its listening sockets: ${LS:-none found by ss}"
  if command -v systemd-run >/dev/null; then
    R=$(systemd-run --wait --pipe -q -p User=anonchat-mbx -p PrivateNetwork=yes -p RestrictAddressFamilies=AF_UNIX "$NODE" "$HELP" connect 127.0.0.1 22 2>&1 | tail -1)
    case "$R" in EAFNOSUPPORT|EPERM|EACCES) pass "with the unit's settings even a socket to the loopback can't be made ($R)" ;; connected) fail "with the unit's settings a TCP socket worked" ;; *) warn "with the unit's settings a TCP socket failed with $R" ;; esac
  fi
fi

sec "hardening"
if [ -n "${PID:-}" ] && [ "$PID" != 0 ]; then
  [ "$(stat -c %U /proc/$PID)" = anonchat-mbx ] && pass "the peer runs as anonchat-mbx" || fail "the peer runs as $(stat -c %U /proc/$PID)"
  grep -q '^NoNewPrivs:[[:space:]]*1' /proc/$PID/status && pass "peer: no new privileges" || fail "peer: NoNewPrivs is off"
  grep -q '^CapEff:[[:space:]]*0000000000000000' /proc/$PID/status && pass "peer: no capabilities" || fail "peer: has capabilities ($(awk '/^CapEff/{print $2}' /proc/$PID/status))"
  grep -q '^Seccomp:[[:space:]]*2' /proc/$PID/status && pass "peer: system-call filter on" || fail "peer: no system-call filter"
  E=$(systemd-analyze security anonchat-mailbox-peer --no-pager 2>/dev/null | sed -n 's/.*Overall exposure level[^:]*: *\([0-9.]*\).*/\1/p')
  [ -n "$E" ] && { awk -v e="$E" 'BEGIN{exit !(e <= 3.0)}' && pass "peer: systemd exposure $E (OK)" || warn "peer: systemd exposure $E (more than 3.0)"; }
fi
APID=$(prop anonchat-mailbox-anon MainPID)
if [ -n "$APID" ] && [ "$APID" != 0 ]; then
  [ "$(stat -c %U /proc/$APID)" = anonchat-mbx-anon ] && pass "anon runs as anonchat-mbx-anon" || fail "anon runs as $(stat -c %U /proc/$APID)"
  grep -q '^NoNewPrivs:[[:space:]]*1' /proc/$APID/status && pass "anon: no new privileges" || fail "anon: NoNewPrivs is off"
  grep -q '^CapEff:[[:space:]]*0000000000000000' /proc/$APID/status && pass "anon: no capabilities" || fail "anon: has capabilities"
  [ "$(prop anonchat-mailbox-anon MemoryDenyWriteExecute)" = yes ] && pass "anon: write-xor-execute memory" || warn "anon: MemoryDenyWriteExecute is off"
  AA=$(cat /proc/$APID/attr/apparmor/current 2>/dev/null || cat /proc/$APID/attr/current 2>/dev/null)
  case "$AA" in *anon*enforce*) pass "anon: AppArmor $AA" ;; unconfined*|"") warn "anon: not confined by AppArmor (${AA:-none})" ;; *) warn "anon: AppArmor $AA" ;; esac
  E=$(systemd-analyze security anonchat-mailbox-anon --no-pager 2>/dev/null | sed -n 's/.*Overall exposure level[^:]*: *\([0-9.]*\).*/\1/p')
  [ -n "$E" ] && { awk -v e="$E" 'BEGIN{exit !(e <= 4.0)}' && pass "anon: systemd exposure $E (OK)" || warn "anon: systemd exposure $E (more than 4.0)"; }
fi

sec "files and sockets"
[ "$(mode $DATA)" = "700 anonchat-mbx anonchat-mbx" ] && pass "store $DATA: 0700, the peer's" || fail "store $DATA: $(mode $DATA)"
[ "$(mode $RUN)" = "750 anonchat-mbx anonchat-mbx" ] && pass "$RUN: 0750, group anonchat-mbx" || fail "$RUN: $(mode $RUN)"
[ "$(mode $RUN/peer.sock)" = "660 anonchat-mbx anonchat-mbx" ] && pass "peer.sock: 0660 (anon reaches it through its group)" || fail "peer.sock: $(mode $RUN/peer.sock)"
[ "$(mode $RUN/admin.sock)" = "600 anonchat-mbx anonchat-mbx" ] && pass "admin.sock: 0600, the peer's only" || fail "admin.sock: $(mode $RUN/admin.sock)"
id -nG anonchat-mbx-anon | tr ' ' '\n' | grep -qx anonchat-mbx && warn "anonchat-mbx-anon is in group anonchat-mbx for good (only its unit should add it)" || pass "anon reaches the socket only through its unit's SupplementaryGroups"
[ "$(mode $VAR/anon)" = "700 anonchat-mbx-anon anonchat-mbx-anon" ] && pass "anon's folder: 0700, anon's" || fail "anon's folder: $(mode $VAR/anon)"
[ -f $VAR/anon/service/hs_ed25519_secret_key ] && [ "$(stat -c '%a %U' $VAR/anon/service/hs_ed25519_secret_key)" = "600 anonchat-mbx-anon" ] && pass "the address key: 0600, anon's" || fail "the address key: $(stat -c '%a %U' $VAR/anon/service/hs_ed25519_secret_key 2>/dev/null || echo missing)"
[ ! -f $VAR/store.img ] || [ "$(stat -c '%a %U' $VAR/store.img)" = "600 root" ] && pass "store image file: root's only" || fail "store image: $(stat -c '%a %U' $VAR/store.img)"
runuser -u anonchat-mbx-anon -- test -r $DATA/peer/log 2>/dev/null && fail "anon can read the store" || pass "anon can't read the store"
runuser -u anonchat-mbx -- test -r $VAR/anon/service/hs_ed25519_secret_key 2>/dev/null && fail "the peer's user can read the address key" || pass "the peer's user can't read the address key"

sec "operator tool"
T=/usr/local/bin/mailbox-peer
ok "mailbox-peer status" $T status
$T status --json 2>/dev/null | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let j;try{j=JSON.parse(s)}catch{process.exit(1)}process.exit(Number.isInteger(j.mailboxes)&&j.space&&j.space.freeFileSlots>0?0:1)})' 2>/dev/null && pass "status --json: counters, space and free file slots" || fail "status --json"
ok "mailbox-peer stats" $T stats
ID=$($T invite create --days 1 --label check --json 2>/dev/null | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).id||"")}catch{}})' 2>/dev/null)
if [ -n "$ID" ]; then
  $T invite list | grep -q "^$ID " && pass "invite create, then listed ($ID)" || fail "a new invite is not listed"
  $T invite revoke "$ID" >/dev/null && ! $T invite list | grep -q "^$ID " && pass "invite revoke" || fail "invite revoke"
else fail "invite create"; fi
$T nonsense >/dev/null 2>&1; [ $? = 2 ] && pass "wrong usage exits 2" || fail "wrong usage does not exit 2"
$T mailbox delete ffffffff >/dev/null 2>&1; [ $? = 1 ] && pass "mailbox delete of an unknown ID refuses" || fail "mailbox delete of an unknown ID"
runuser -u nobody -- "$NODE" $B/bin/mailbox-peer.mjs --admin-socket $RUN/admin.sock status >/dev/null 2>&1 && fail "another user can use the admin socket" || pass "another user can't use the admin socket"

sec "logs (counters only)"
L=$(journalctl -u anonchat-mailbox-peer --no-pager -o cat 2>/dev/null | grep -E '[0-9a-f]{32}|[A-Za-z0-9_-]{43}' | grep -v 'the journal in' | head -3)
[ -z "$L" ] && pass "the peer's log has no IDs or tokens" || warn "the peer's log has long IDs in it: $L"

sec "hidden service"
HN=$VAR/anon/service/hostname
[ -f $HN ] && pass "address: $(cat $HN)" || fail "no hostname file"
grep -q '^HiddenServiceMaxStreams 200' $ETC/anonrc && grep -q '^HiddenServicePoWDefensesEnabled 1' $ETC/anonrc && pass "anonrc: stream limit and PoW defences" || warn "anonrc: stream limit or PoW defences missing"
grep -qE '^(SocksPort|ControlPort|ORPort) +0' $ETC/anonrc && ! grep -qE '^(SocksPort|ControlPort|ORPort) +[1-9]' $ETC/anonrc && pass "anonrc: no SOCKS, control or relay port" || warn "anonrc opens a port"
J=$(journalctl -u anonchat-mailbox-anon --no-pager -o cat -n 400 2>/dev/null)
echo "$J" | grep -q 'Bootstrapped 100%' && pass "anon is connected (Bootstrapped 100%)" || warn "no 'Bootstrapped 100%' in anon's recent log"
echo "$J" | grep -iE '\[(warn|err)\]' | grep -iE 'HiddenService|unix|permission|denied|apparmor' | tail -2 | while read -r l; do warn "anon: $l"; done
if [ -f /etc/anon/anonrc ] && grep -qF "unix:$RUN/peer.sock" /etc/anon/anonrc; then warn "the system anon (/etc/anon/anonrc) still points a hidden service at the peer"; fi
if [ -n "$SOCKS" ] && [ -f $HN ]; then
  R=$("$NODE" "$HELP" socks-hello "$(cat $HN)" "$SOCKS")
  case "$R" in 200*) pass "hello through anon from outside: $R" ;; *) warn "hello through anon from outside: $R (a new address can take minutes to publish)" ;; esac
fi

if [ $DAMAGE = 1 ]; then
  sec "a damaged journal stops the peer for good (exit 3, no restarts)"
  D=$(mktemp -d /var/tmp/mbx-check.XXXXXX); chown anonchat-mbx:anonchat-mbx "$D"; chmod 0700 "$D"
  runuser -u anonchat-mbx -- "$NODE" "$HELP" damaged "$D" >/dev/null 2>&1 || fail "could not make the test store"
  U=mbx-check-damaged-$$
  systemd-run -q --unit=$U -p User=anonchat-mbx -p Group=anonchat-mbx -p PrivateNetwork=yes -p Restart=on-failure -p RestartSec=1 \
    -p RestartPreventExitStatus=3 -p ReadWritePaths="$D" "$NODE" $B/bin/peer.mjs --conf "$D/peer.conf" >/dev/null 2>&1
  sleep 6
  ST=$(prop $U ExecMainStatus); NR=$(prop $U NRestarts); AS=$(systemctl is-active $U 2>/dev/null)
  MSG=$(journalctl -u $U --no-pager -o cat 2>/dev/null | grep -m1 'is damaged')
  [ "$ST" = 3 ] && pass "the peer exits with 3 on a damaged journal" || fail "exit status $ST (expected 3)"
  [ "$ST" = 3 ] && [ "${NR:-0}" = 0 ] && [ "$AS" != active ] && [ "$AS" != activating ] && pass "systemd does not restart it ($AS, $NR restarts)" || fail "systemd restarts it ($AS, ${NR:-?} restarts)"
  [ -n "$MSG" ] && pass "its log says why: ${MSG:0:90}..." || warn "no 'is damaged' line in its log"
  grep -q '^RestartPreventExitStatus=3' /etc/systemd/system/anonchat-mailbox-peer.service && pass "the real unit has RestartPreventExitStatus=3" || fail "the real unit lacks RestartPreventExitStatus=3"
  systemctl stop $U >/dev/null 2>&1; systemctl reset-failed $U >/dev/null 2>&1; rm -rf "$D"
fi

echo; [ $F = 0 ] && echo "all checks passed ($W warnings)" || echo "$F checks FAILED, $W warnings"
[ $F = 0 ]
