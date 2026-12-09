#!/usr/bin/env bash
# Note: written for the 0.1.x test installs (a .zip of the source, /opt/mailbox-peer, a hidden service in the system anon);
# adjust the paths for a packaged 0.2.x install.
# Run the soak CLIENT (sender + owner) on a second Linux VPS, as a service that survives logouts, reboots and crashes (it resumes from
# its state file). anon must already be installed there (the same Anyone package as on the peer VPS) and listening for SOCKS.
#   sudo bash soak-client-setup.sh /root/mailbox-peer-0.1.0-core.zip PEERADDRESS.anyone INVITEHEX [HOURS]
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run as root (sudo bash $0 ...)"; exit 1; }
ZIP=${1:?zip}; HOST=${2:?peer address (…anyone)}; INVITE=${3:?invite}; HOURS=${4:-72}; SOCKS=${SOCKS:-127.0.0.1:9050}
[[ "$HOST" == *.anyone ]] || { echo "the peer address must end in .anyone"; exit 1; }
command -v node >/dev/null && command -v npm >/dev/null && command -v unzip >/dev/null || { echo "need node (22+), npm and unzip: apt install nodejs npm unzip"; exit 1; }
NODE=$(command -v node); NV=$(node -p 'process.versions.node'); [ "${NV%%.*}" -ge 18 ] || { echo "node $NV is too old"; exit 1; }
command -v anon >/dev/null || { echo "anon is not installed here: install it the way you did on the peer VPS, then run this again"; exit 1; }
systemctl is-active --quiet anon@default 2>/dev/null || systemctl is-active --quiet anon || echo "WARNING: could not confirm that the anon service is running"
(ss -ltn | grep -q ":${SOCKS##*:} ") || { echo "nothing listens on SOCKS $SOCKS (try SOCKS=127.0.0.1:9150 ... or check 'ss -ltnp | grep anon')"; exit 1; }
echo "== files"
rm -rf /opt/mailbox-peer.new && mkdir -p /opt/mailbox-peer.new && unzip -q -o "$ZIP" -d /opt/mailbox-peer.new
SRC=/opt/mailbox-peer.new; [ -f $SRC/package.json ] || SRC=$(dirname "$(find /opt/mailbox-peer.new -name package.json | head -1)")
rm -rf /opt/mailbox-peer && mv "$SRC" /opt/mailbox-peer && rm -rf /opt/mailbox-peer.new
(cd /opt/mailbox-peer && npm install --no-audit --no-fund --omit=dev socks-proxy-agent >/dev/null 2>&1) || { echo "npm install socks-proxy-agent failed"; exit 1; }
id mbxsoak >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin mbxsoak
chown -R root:root /opt/mailbox-peer
echo "== service"
cat > /etc/systemd/system/mbx-soak.service <<U
[Unit]
Description=Mailbox peer soak client
After=network-online.target anon@default.service

[Service]
User=mbxsoak
StateDirectory=mbx-soak
WorkingDirectory=/var/lib/mbx-soak
ExecStart=$NODE /opt/mailbox-peer/tools/soak.mjs --host $HOST --socks $SOCKS --invite $INVITE --lib /opt/mailbox-peer/lib --hours $HOURS --state /var/lib/mbx-soak/soak-state.json --log /var/lib/mbx-soak/soak.log
Restart=on-failure
RestartSec=30
# exit 1 = the run finished and reported problems: a result, not a crash (restarting would only repeat the report every 30 s)
RestartPreventExitStatus=1
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=/var/lib/mbx-soak
ProtectHome=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
U
systemctl daemon-reload && systemctl enable --now mbx-soak
sleep 15; echo "== first lines of the log"; tail -5 /var/lib/mbx-soak/soak.log 2>/dev/null || journalctl -u mbx-soak -n 15 --no-pager
cat <<M

Watch it:   tail -f /var/lib/mbx-soak/soak.log        Status: systemctl status mbx-soak
Stop (saves state, run again with: systemctl start mbx-soak):   systemctl stop mbx-soak
Send me /var/lib/mbx-soak/soak.log and, from the peer VPS, /var/log/mbx-soak.csv when it is done.
M
