#!/usr/bin/env bash
# Daily encrypted backup of every Faatix database on this server (the central one + each business's own database).
# Install (as root):
#   cp /opt/faatix/deploy/backup-mysql.sh /usr/local/bin/faatix-backup && chmod 700 /usr/local/bin/faatix-backup
#   openssl rand -hex 32 > /root/.faatix-backup-key && chmod 600 /root/.faatix-backup-key   (keep a copy of this key elsewhere!)
#   crontab -e   →   30 2 * * * /usr/local/bin/faatix-backup >> /var/log/faatix-backup.log 2>&1
# Restore one file:
#   openssl enc -d -aes-256-cbc -pbkdf2 -pass file:/root/.faatix-backup-key -in FILE.sql.gz.enc | gunzip | mysql
# mysql / mysqldump log in as root through the server's socket (Ubuntu default), so no password is stored here.
set -euo pipefail

CENTRAL="${CENTRAL:-faatix}"                 # the central database (DB_NAME in server/.env)
DIR="${DIR:-/var/backups/faatix}"
KEEP_DAYS="${KEEP_DAYS:-14}"
KEYFILE="${KEYFILE:-/root/.faatix-backup-key}"

[ -s "$KEYFILE" ] || { echo "No key in $KEYFILE (see the install lines above)"; exit 1; }
mkdir -p "$DIR" && chmod 700 "$DIR"
STAMP="$(date +%Y%m%d-%H%M)"
OUT="$DIR/faatix-$STAMP.sql.gz.enc"

DBS="$(mysql -N -e "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = '$CENTRAL' OR SCHEMA_NAME LIKE 'faatix\_%\_db' ORDER BY SCHEMA_NAME")"
[ -n "$DBS" ] || { echo "$(date) no Faatix databases found"; exit 1; }

# --single-transaction: a consistent copy without stopping the shops; --routines/--triggers: procedures and the audit-log guard
mysqldump --single-transaction --routines --triggers --events --hex-blob --databases $DBS \
  | gzip -9 \
  | openssl enc -aes-256-cbc -pbkdf2 -salt -pass file:"$KEYFILE" -out "$OUT"
chmod 600 "$OUT"

find "$DIR" -name 'faatix-*.sql.gz.enc' -mtime +"$KEEP_DAYS" -delete
echo "$(date) backup ok: $OUT ($(du -h "$OUT" | cut -f1)) — databases: $(echo $DBS)"
