#!/usr/bin/env bash
# Note: written for the 0.1.x test installs (a .zip of the source, /opt/mailbox-peer, a hidden service in the system anon);
# adjust the paths for a packaged 0.2.x install.
# Start the soak over on the PEER VPS: keeps the old run's data and numbers aside, starts the peer with an empty store and a new
# key, restarts the monitor with a fresh CSV, and prints a new invite for the client VPS. Run as root:  sudo bash soak-peer-reset.sh
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run as root (sudo bash $0)"; exit 1; }
STAMP=$(date -u +%Y%m%d-%H%M%S); STATE=/var/lib/anonchat-mailbox-peer; CSV=/var/log/mbx-soak.csv
echo "== stop the monitor and the peer"
systemctl stop mbx-soak-monitor 2>/dev/null || true
systemctl reset-failed mbx-soak-monitor 2>/dev/null || true
systemctl stop anonchat-mailbox-peer
echo "== keep the old run aside"
[ -d $STATE/data ] && mv $STATE/data $STATE/data-run1-$STAMP && echo "old data: $STATE/data-run1-$STAMP"
[ -f $CSV ] && mv $CSV $CSV.run1-$STAMP && echo "old CSV:  $CSV.run1-$STAMP"
echo "== start the peer (empty store, new key)"
systemctl start anonchat-mailbox-peer
for i in $(seq 1 20); do mailbox-peer status >/dev/null 2>&1 && break; sleep 1; done
mailbox-peer status | head -12
echo "== monitor"
systemd-run --unit=mbx-soak-monitor bash /opt/mailbox-peer/tools/soak-monitor.sh $CSV
echo "== hidden service address (the client needs it) and a new invite"
cat /var/lib/anon/mailbox/hostname
mailbox-peer invite create --label soak2 --days 7
echo "Restart of anon or the peer during the run is part of the test only if you do it on purpose: note the time."
