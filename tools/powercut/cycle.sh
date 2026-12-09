#!/usr/bin/env bash
# One power-cut cycle (run by mbx-pc-cycle.service at every boot). See setup.sh.
set -u
S=${MBXPC_STATE:-/var/lib/mbx-powercut}; O=${MBXPC_OPT:-/opt/mbx-powercut}; P=$O/mailbox-peer; C=${MBXPC_CONF:-/etc/mbx-powercut}; LOG=$S/results.log
RUN=${MBXPC_RUN:-/run/mbx-pc}
log() { echo "$(date -u '+%F %T') $*" >> $LOG; sync; }
[ -f $S/STOP ] && exit 0
N=$(cat $S/cycle); MAX=$(cat $S/max)
if [ "$N" -gt 0 ]; then                       # the machine just came back from cut number N: check first, with the peer stopped
  OUT=$(runuser -u mbxpc -- node $P/tools/powercut/check.mjs --conf $C/peer.conf --ledger $S/ledger.log --cycle "$N" 2>&1); RC=$?
  echo "$OUT" >> $LOG; sync
  if [ $RC -ne 0 ]; then touch $S/STOP; log "FAILED: stopped for inspection (the data is in $S/data, the ledger in $S/ledger.log)"; exit 0; fi
fi
if [ "$N" -ge "$MAX" ]; then touch $S/STOP $S/DONE; log "DONE: all $MAX cycles passed"; exit 0; fi
N=$((N + 1)); echo $N > $S/cycle; sync            # everything up to here is on disk; nothing is synced by hand after this
systemctl start mbx-pc-peer
for i in $(seq 1 120); do [ -S $RUN/peer.sock ] && break; sleep 0.5; done
if [ ! -S $RUN/peer.sock ]; then touch $S/STOP; log "FAILED: the peer did not start (journalctl -u mbx-pc-peer)"; exit 0; fi
systemd-run --quiet --unit=mbx-pc-load --uid=mbxpc --property=Restart=no $(command -v node) $P/tools/powercut/load.mjs --run --sock $RUN/peer.sock --state $S/load-state.json --ledger $S/ledger.log
sleep ${MBXPC_LOAD_S:-$((20 + RANDOM % 101))}
[ -f $S/STOP ] && { systemctl stop mbx-pc-load mbx-pc-peer; exit 0; }       # stop.sh was run during the load
if [ -n "${MBXPC_CUT:-}" ]; then eval "$MBXPC_CUT"; exit 0; fi                 # dry runs only
echo 1 > /proc/sys/kernel/sysrq; echo b > /proc/sysrq-trigger               # the power cut: reboot at once, write nothing back
