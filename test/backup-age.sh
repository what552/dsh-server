#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/source" "$tmp/keys" "$tmp/public" "$tmp/archive" "$tmp/helper"
chmod 700 "$tmp/"*
printf '%s\n' 'synthetic backup data' >"$tmp/source/example"
img=${BACKUP_TEST_IMAGE:-harness-backup-test:local}
docker build -q -t "$img" test/backup >/dev/null
docker run --rm -v "$tmp/keys:/keys" "$img" age-keygen -o /keys/identity 2>/dev/null
docker run --rm -v "$tmp/keys:/keys:ro" "$img" age-keygen -y /keys/identity >"$tmp/public/recipients"
cat >"$tmp/helper/ssh" <<'SSH'
#!/bin/sh
set -eu
[ "$1" = -o ] && [ "$2" = BatchMode=yes ] && [ "$3" = -o ] && [ "$4" = StrictHostKeyChecking=yes ]
[ "$5" = backup@fixture ]
exec sh -c "$6"
SSH
chmod +x "$tmp/helper/ssh"
docker run --rm -v "$tmp/source:/source:ro" -v "$tmp/public:/public:ro" -v "$tmp/archive:/archive" \
  -v "$tmp/helper:/helper:ro" -v "$PWD/deploy/open-source/backup.sh:/backup:ro" "$img" \
  env PATH=/helper:/usr/bin:/bin HARNESS_BACKUP_SNAPSHOT=/source HARNESS_BACKUP_RECIPIENTS=/public/recipients \
  HARNESS_BACKUP_HOST=backup@fixture HARNESS_BACKUP_REMOTE_DIR=/archive /backup
docker run --rm -v "$tmp/archive:/archive:ro" -v "$tmp/keys:/keys:ro" "$img" sh -ec \
  'age -d -i /keys/identity /archive/*.age | tar -xOf - ./example' | grep -Fx 'synthetic backup data'
