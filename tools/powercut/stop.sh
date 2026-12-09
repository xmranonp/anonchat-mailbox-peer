#!/usr/bin/env bash
# Stop the power-cut test now (no more cuts) and keep its data. With --remove, also remove the services and the files.
S=/var/lib/mbx-powercut
touch $S/STOP; sync
systemctl stop mbx-pc-cycle mbx-pc-load mbx-pc-peer 2>/dev/null; systemctl disable mbx-pc-cycle 2>/dev/null
echo "stopped; results in $S/results.log"
if [ "${1:-}" = "--remove" ]; then
  rm -f /etc/systemd/system/mbx-pc-peer.service /etc/systemd/system/mbx-pc-cycle.service /etc/sysctl.d/90-mbx-powercut.conf; systemctl daemon-reload
  rm -rf /opt/mbx-powercut /etc/mbx-powercut $S; userdel mbxpc 2>/dev/null; echo "removed"
fi
