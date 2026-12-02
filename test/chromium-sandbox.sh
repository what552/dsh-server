#!/usr/bin/env bash
set -euo pipefail

profile=${1:?Usage: bash test/chromium-sandbox.sh <profile.json> [image]}
image=${2:-harness-runtime:0.2.2-rc.5-tools}
owner="$(id -u):$(id -g)"
if [[ $(id -u) == 0 ]]; then owner=1000:1000; fi

docker run --rm -i --network none --user "$owner" --security-opt "seccomp=$profile" \
  --security-opt no-new-privileges=true "$image" bash -se <<'CONTAINER'
set -euo pipefail
cd "$(mktemp -d)"
export XDG_CONFIG_HOME="$PWD/config"
export XDG_CACHE_HOME="$PWD/cache"
mkdir -p "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME"
cat > fixture.html <<'HTML'
<!doctype html>
<meta charset="utf-8">
<h1 id="heading"></h1>
<script>document.querySelector('#heading').textContent = '沙箱内渲染通过';</script>
HTML

flags=(--headless --disable-gpu --disable-dev-shm-usage --disable-background-networking --no-first-run)
timeout 15 chromium "${flags[@]}" --user-data-dir="$PWD/print-profile" --no-pdf-header-footer \
  --print-to-pdf="$PWD/fixture.pdf" "file://$PWD/fixture.html" 2>print.log || { tail -20 print.log; exit 1; }
pdftotext fixture.pdf - | rg -F '沙箱内渲染通过'

chromium "${flags[@]}" --remote-debugging-port=0 --user-data-dir="$PWD/verify-profile" "file://$PWD/fixture.html" 2>verify.log &
browser=$!
trap 'kill "$browser" 2>/dev/null || true' EXIT
python3 - "$browser" <<'PYTHON'
from pathlib import Path
import sys
import time

def status(path):
    return dict(line.split(':', 1) for line in path.read_text().splitlines() if ':' in line)

browser = Path('/proc') / sys.argv[1]
deadline = time.monotonic() + 8
while time.monotonic() < deadline:
    for process in Path('/proc').glob('[0-9]*'):
        try:
            arguments = (process / 'cmdline').read_bytes().split(b'\0')
            if not any(b'--type=renderer' in argument for argument in arguments):
                continue
            parent = status(browser / 'status')
            renderer = status(process / 'status')
        except OSError:
            continue
        if (len(renderer['NSpid'].split()) > len(parent['NSpid'].split())
                and renderer['NoNewPrivs'].strip() == '1'
                and renderer['Seccomp'].strip() == '2'
                and int(renderer['Seccomp_filters']) > int(parent['Seccomp_filters'])):
            print('Chromium renderer has a nested PID namespace and its own seccomp filter')
            raise SystemExit(0)
    time.sleep(0.15)
raise SystemExit('Chromium renderer sandbox verification failed')
PYTHON
CONTAINER
