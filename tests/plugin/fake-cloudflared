#!/bin/bash
# Stand-in for cloudflared in the wrapper harness. Logs its start (pid,
# the TUNNEL_TOKEN / TUNNEL_GRACE_PERIOD it got from the environment,
# argv) and its stop to $FAKE_CF_LOG; runs until TERM/INT. If the file
# $FAKE_CF_LOG.die exists it exits 3 on its own (tunnel-died path). If
# $FAKE_CF_LOG.stubborn exists at start it ignores TERM (SIGKILL path).
echo "start pid=$$ token=${TUNNEL_TOKEN:-} grace=${TUNNEL_GRACE_PERIOD:-} args=$*" >> "$FAKE_CF_LOG"
if [ -f "$FAKE_CF_LOG.stubborn" ]; then
  trap 'echo "ignored-term pid=$$" >> "$FAKE_CF_LOG"' TERM INT
else
  trap 'echo "stop pid=$$" >> "$FAKE_CF_LOG"; exit 0' TERM INT
fi
while :; do
  if [ -f "$FAKE_CF_LOG.die" ]; then
    echo "died pid=$$" >> "$FAKE_CF_LOG"
    exit 3
  fi
  sleep 0.2 &
  wait $! || true
done
