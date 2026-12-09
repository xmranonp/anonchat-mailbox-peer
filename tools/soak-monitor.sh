#!/usr/bin/env bash
# Note: written for the 0.1.x test installs (a .zip of the source, /opt/mailbox-peer, a hidden service in the system anon);
# adjust the paths for a packaged 0.2.x install.
# Peer-side numbers for a soak run: one CSV line a minute. On the VPS:  sudo systemd-run --unit=mbx-soak-monitor bash /opt/mailbox-peer/tools/soak-monitor.sh /var/log/mbx-soak.csv
# Stop it with:  sudo systemctl stop mbx-soak-monitor
# Locally: MBX_TOOL="node bin/mailbox-peer.mjs" MBX_PEER_PATTERN="bin/peer.mjs" MBX_DATA=/path/data bash tools/soak-monitor.sh out.csv 5
OUT=${1:-mbx-soak.csv}; EVERY=${2:-60}
TOOL=${MBX_TOOL:-mailbox-peer}; PAT=${MBX_PEER_PATTERN:-/opt/mailbox-peer/bin/peer.mjs}; DATA=${MBX_DATA:-/var/lib/anonchat-mailbox-peer/data}
[ -f "$OUT" ] || echo "time,peer_rss_kb,peer_fds,peer_threads,anon_rss_kb,data_bytes,data_files,mailboxes,held_drops,held_bytes,charged,free_bytes,requests,drops,rejected,errors,load1" > "$OUT"
while true; do
  PID=$(pgrep -f "$PAT" | head -1); APID=$(pgrep -x anon | head -1)
  RSS=$( [ -n "$PID" ] && awk '/VmRSS/{print $2}' /proc/$PID/status 2>/dev/null ); FDS=$( [ -n "$PID" ] && ls /proc/$PID/fd 2>/dev/null | wc -l ); THR=$( [ -n "$PID" ] && awk '/Threads/{print $2}' /proc/$PID/status 2>/dev/null )
  ARSS=$( [ -n "$APID" ] && awk '/VmRSS/{print $2}' /proc/$APID/status 2>/dev/null )
  DB=$(du -sb "$DATA" 2>/dev/null | cut -f1); DF=$(find "$DATA" -type f 2>/dev/null | wc -l)
  ST=$($TOOL status --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);console.log([j.mailboxes,j.heldDrops,j.heldBytes,j.charged,j.space&&j.space.freeBytes,j.requests,j.drops,j.rejected,j.errors].join(","))}catch{console.log(",,,,,,,,")}})')
  echo "$(date -u +%FT%TZ),${RSS:-},${FDS:-},${THR:-},${ARSS:-},${DB:-},${DF:-},${ST},$(cut -d' ' -f1 /proc/loadavg)" >> "$OUT"
  sleep "$EVERY"
done
