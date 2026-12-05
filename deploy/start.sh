#!/usr/bin/env bash
set -eu

# One public listener. Express is reachable only by the web process in this container.
web_port=${PORT:-8080}
api_port=3100
if [ "$web_port" = "$api_port" ]; then api_port=3101; fi
export BACKEND_URL="http://127.0.0.1:$api_port"
PORT="$api_port" HOST=127.0.0.1 node backend/dist/server.js &
api_pid=$!
web_pid=
stop() {
  kill -TERM "$api_pid" ${web_pid:+"$web_pid"} 2>/dev/null || true
  wait || true
}
trap stop EXIT
trap 'exit 0' TERM INT

# An initial schema or connection failure must fail startup before the host routes traffic.
node --input-type=module -e '
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      if ((await fetch(process.env.BACKEND_URL + "/api/ready", {signal: AbortSignal.timeout(1000)})).ok) { ready = true; break; }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  if (!ready) process.exit(1);
'
/opt/web/bin/gunicorn --bind "0.0.0.0:$web_port" --workers 1 --threads 4 --timeout 150 app:app &
web_pid=$!
wait -n "$api_pid" "$web_pid"
exit 1
