#!/usr/bin/env bash
# Where the power-cut test is.
S=/var/lib/mbx-powercut
echo "cycle $(cat $S/cycle 2>/dev/null || echo ?) of $(cat $S/max 2>/dev/null || echo ?); $( [ -f $S/DONE ] && echo 'finished' || ([ -f $S/STOP ] && echo 'stopped' || echo 'running') )"
P=$(grep -c ': PASS ' $S/results.log 2>/dev/null || true); F=$(grep -c ': FAIL ' $S/results.log 2>/dev/null || true)
echo "passed: ${P:-0}   failed: ${F:-0}"
echo "--- last results"; tail -n 5 $S/results.log 2>/dev/null | cut -c1-240
LS=$(grep -c '^S ' $S/ledger.log 2>/dev/null || true); LA=$(grep -c '^A ' $S/ledger.log 2>/dev/null || true)
echo "--- ledger: ${LS:-0} confirmed drops, ${LA:-0} acks; data $(du -sh $S/data 2>/dev/null | cut -f1)"
