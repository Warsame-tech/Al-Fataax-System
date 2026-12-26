#!/usr/bin/env bash
# Daily encrypted backup of every Faatix database on this server (the central one + each business's own database),
# kept here for KEEP_DAYS days and, when an offsite place is set up, also copied there (kept OFFSITE_DAYS days).
# Install (as root):
#   cp /opt/faatix/deploy/backup-mysql.sh /usr/local/bin/faatix-backup && chmod 700 /usr/local/bin/faatix-backup
#   openssl rand -hex 32 > /root/.faatix-backup-key && chmod 600 /root/.faatix-backup-key   (keep a copy of this key elsewhere!)
#   crontab -e   →   30 2 * * * /usr/local/bin/faatix-backup >> /var/log/faatix-backup.log 2>&1
# Offsite copy (optional): install rclone, add a remote (e.g. Google Drive: `rclone config`, name "gdrive", scope drive.file),
# then put in /root/.faatix-backup.conf:   OFFSITE="gdrive:Faatix-backups"   (and optionally OFFSITE_DAYS=30)
#   Each night a NEW file is uploaded (faatix-YYYYMMDD-HHMM.sql.gz.enc) and files older than OFFSITE_DAYS are deleted
#   for good (not to the Drive trash), so the space used stays about the same.
# Restore one file:
#   openssl enc -d -aes-256-cbc -pbkdf2 -pass file:/root/.faatix-backup-key -in FILE.sql.gz.enc | gunzip | mysql
#   (it recreates the databases under their own names: restore into a separate server, or see docs/DEPLOY-CONTABO.md "Test restore")
# mysql / mysqldump log in as root through the server's socket (Ubuntu default), so no password is stored here.
set -euo pipefail

CONF="${CONF:-/root/.faatix-backup.conf}"
[ -f "$CONF" ] && . "$CONF"
CENTRAL="${CENTRAL:-faatix}"                 # the central database (DB_NAME in server/.env)
DIR="${DIR:-/var/backups/faatix}"
KEEP_DAYS="${KEEP_DAYS:-14}"
KEYFILE="${KEYFILE:-/root/.faatix-backup-key}"
OFFSITE="${OFFSITE:-}"
OFFSITE_DAYS="${OFFSITE_DAYS:-30}"

[ -s "$KEYFILE" ] || { echo "$(date) BACKUP FAILED: no key in $KEYFILE (see the install lines above)"; exit 1; }
mkdir -p "$DIR" && chmod 700 "$DIR"
STAMP="$(date +%Y%m%d-%H%M)"
OUT="$DIR/faatix-$STAMP.sql.gz.enc"
LOCAL_OK=""
# on any error: a half-written local file is removed; if only the offsite copy failed, the local backup stays
trap 'rc=$?; if [ $rc -ne 0 ]; then if [ -z "$LOCAL_OK" ]; then rm -f "$OUT"; echo "$(date) BACKUP FAILED (exit $rc)"; else echo "$(date) OFFSITE COPY FAILED (exit $rc) — the local backup is fine"; fi; fi' EXIT

DBS="$(mysql -N -e "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = '$CENTRAL' OR SCHEMA_NAME LIKE 'faatix\_%\_db' ORDER BY SCHEMA_NAME")"
[ -n "$DBS" ] || { echo "$(date) no Faatix databases found"; exit 1; }

# --single-transaction: a consistent copy without stopping the shops; --routines/--triggers: procedures and the audit-log guard
mysqldump --single-transaction --routines --triggers --events --hex-blob --databases $DBS \
  | gzip -9 \
  | openssl enc -aes-256-cbc -pbkdf2 -salt -pass file:"$KEYFILE" -out "$OUT"
chmod 600 "$OUT"
LOCAL_OK=1

find "$DIR" -name 'faatix-*.sql.gz.enc' -mtime +"$KEEP_DAYS" -delete
echo "$(date) backup ok: $OUT ($(du -h "$OUT" | cut -f1)) — databases: $(echo $DBS)"

if [ -n "$OFFSITE" ]; then
  # the file is already encrypted, so the offsite copy can't be read without the key
  rclone copy "$OUT" "$OFFSITE" --drive-use-trash=false
  rclone delete "$OFFSITE" --min-age "${OFFSITE_DAYS}d" --include 'faatix-*.sql.gz.enc' --drive-use-trash=false
  echo "$(date) offsite ok: $OFFSITE ($(rclone lsf "$OFFSITE" --include 'faatix-*.sql.gz.enc' | wc -l) files kept)"
fi
