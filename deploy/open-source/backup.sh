#!/usr/bin/env bash
set -euo pipefail
umask 077

: "${HARNESS_BACKUP_RECIPIENTS:?Path to the age public recipient list is required}"
: "${HARNESS_BACKUP_HOST:?Destination user@host is required}"
: "${HARNESS_BACKUP_REMOTE_DIR:?Destination directory is required}"
[[ $HARNESS_BACKUP_HOST =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.-]*@[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]]
[[ $HARNESS_BACKUP_REMOTE_DIR =~ ^/[a-zA-Z0-9_./-]+$ && /$HARNESS_BACKUP_REMOTE_DIR/ != */../* ]]
work=$(mktemp -d)
snapshot=
cleanup() {
  if [[ -n $snapshot ]]; then
    btrfs subvolume delete "$snapshot" || true
    rmdir "$(dirname "$snapshot")" || true
  fi
  rm -rf "$work"
}
trap cleanup EXIT
if [[ -n ${HARNESS_BACKUP_SNAPSHOT:-} ]]; then
  source=$(realpath "$HARNESS_BACKUP_SNAPSHOT")
  # Provided externally as a read-only filesystem snapshot.
  findmnt --target "$source" --noheadings --output OPTIONS | grep -Eq '(^|,)ro(,|$)'
else
  : "${HARNESS_BACKUP_DATA_DIR:?Live data directory is required}"
  : "${HARNESS_BACKUP_SNAPSHOT_DIR:?Snapshot staging directory is required}"
  data=$(realpath "$HARNESS_BACKUP_DATA_DIR")
  stage=$(realpath "$HARNESS_BACKUP_SNAPSHOT_DIR")
  [[ $stage != "$data" && $stage != "$data/"* ]]
  stage=$(mktemp -d "$stage/backup.XXXXXX")
  btrfs subvolume snapshot -r "$data" "$stage/data" >/dev/null || { rmdir "$stage"; exit 1; }
  snapshot="$stage/data"
  source="$snapshot"
fi
stamp=$(date -u +%Y%m%dT%H%M%SZ)
name="harness-$stamp.tar.age"
tar --format=posix --numeric-owner -C "$source" -cf - . |
  age --encrypt -R "$HARNESS_BACKUP_RECIPIENTS" -o "$work/$name"
ssh -o BatchMode=yes -o StrictHostKeyChecking=yes "$HARNESS_BACKUP_HOST" \
  "umask 077; cd '$HARNESS_BACKUP_REMOTE_DIR' && test ! -e '$name' && tmp=\$(mktemp '.harness.XXXXXX') &&
   trap 'rm -f \"\$tmp\"' EXIT && cat > \"\$tmp\" && ln \"\$tmp\" '$name'" <"$work/$name"
