#!/usr/bin/env bash
# Note: written for the 0.1.x test installs (a .zip of the source, /opt/mailbox-peer, a hidden service in the system anon);
# adjust the paths for a packaged 0.2.x install.
# Power-cut test for the mailbox peer, on a throwaway Linux machine (it will be rebooted without warning, dozens of times).
#   sudo bash setup.sh /path/to/mailbox-peer-0.1.2.zip [CYCLES]        (default 60 cycles, about 2 to 3 hours)
# Each cycle: at boot, check the peer's data against the ledger of everything it confirmed; start the peer and a load for 20 to 120 s;
# then cut the power (an immediate reboot that writes nothing back: sysrq 'b'). It stops by itself after the last cycle or at the first
# failure, and leaves the data for inspection. Watch it with status.sh; stop it any time with stop.sh.
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run as root: sudo bash $0 ..."; exit 1; }
ZIP=${1:?the mailbox-peer zip}; CYCLES=${2:-60}
command -v node >/dev/null && command -v unzip >/dev/null || { echo "need node (22+) and unzip"; exit 1; }
NV=$(node -p 'process.versions.node'); [ "${NV%%.*}" -ge 22 ] || { echo "node $NV is too old (22+)"; exit 1; }
FREE=$(df -Pk /var/lib | awk 'NR==2{print $4}'); [ "$FREE" -gt $((3*1024*1024)) ] || { echo "need 3 GB free in /var/lib"; exit 1; }
for s in anonchat-mailbox-peer mbx-soak; do if systemctl is-active --quiet $s 2>/dev/null; then echo "$s is running here: this machine is in use, use another one"; exit 1; fi; done
S=/var/lib/mbx-powercut; O=/opt/mbx-powercut; C=/etc/mbx-powercut
echo "== files"
rm -rf $O.new && mkdir -p $O.new && unzip -q -o "$ZIP" -d $O.new
SRC=$(dirname "$(dirname "$(find $O.new -path '*/bin/peer.mjs' | head -1)")")
rm -rf $O && mkdir -p $O && mv "$SRC" $O/mailbox-peer && rm -rf $O.new
cp $O/mailbox-peer/tools/powercut/cycle.sh $O/cycle.sh && chmod 755 $O/cycle.sh
id mbxpc >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin mbxpc
mkdir -p $S $C; chown mbxpc:mbxpc $S; chmod 750 $S
cat > $C/peer.conf <<CONF
mode=invite
data_dir=$S/data
socket=/run/mbx-pc/peer.sock
admin_socket=/run/mbx-pc/admin.sock
disk_budget=2GiB
max_mailboxes=2
mailbox_quota=512MiB
CONF
echo "== services"
cat > /etc/systemd/system/mbx-pc-peer.service <<U
[Unit]
Description=Mailbox peer under the power-cut test
[Service]
User=mbxpc
RuntimeDirectory=mbx-pc
RuntimeDirectoryPreserve=yes
ExecStart=$(command -v node) $O/mailbox-peer/bin/peer.mjs --conf $C/peer.conf
Restart=no
U
cat > /etc/systemd/system/mbx-pc-cycle.service <<U
[Unit]
Description=Power-cut test: check, load, cut
After=local-fs.target network.target
[Service]
Type=simple
ExecStart=$O/cycle.sh
TimeoutStartSec=infinity
[Install]
WantedBy=multi-user.target
U
echo 'kernel.sysrq = 1' > /etc/sysctl.d/90-mbx-powercut.conf; sysctl -q -w kernel.sysrq=1
systemctl daemon-reload
echo "== a mailbox for the load"
rm -rf $S/data $S/ledger.log $S/results.log $S/STOP $S/DONE $S/load-state.json
systemctl start mbx-pc-peer
for i in $(seq 1 60); do [ -S /run/mbx-pc/peer.sock ] && [ -S /run/mbx-pc/admin.sock ] && break; sleep 0.5; done
runuser -u mbxpc -- node $O/mailbox-peer/tools/powercut/load.mjs --init --sock /run/mbx-pc/peer.sock --admin /run/mbx-pc/admin.sock --state $S/load-state.json
systemctl stop mbx-pc-peer
echo 0 > $S/cycle; echo "$CYCLES" > $S/max; chown mbxpc:mbxpc $S/*; sync
systemctl enable mbx-pc-cycle >/dev/null
cat <<M

Ready: $CYCLES cycles. To start, run:   sudo systemctl start mbx-pc-cycle
(the first power cut comes 20 to 120 s later; then the machine reboots and goes on by itself)
Watch:  sudo bash $O/mailbox-peer/tools/powercut/status.sh
Stop:   sudo bash $O/mailbox-peer/tools/powercut/stop.sh
M
