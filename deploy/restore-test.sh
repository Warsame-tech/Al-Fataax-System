#!/usr/bin/env bash
# Monthly restore test: proves the newest backup can really be restored, without touching the live databases.
#   sudo bash /opt/faatix/deploy/restore-test.sh            (as root, on the server)
# How it stays safe:
#   * every database name in the backup is renamed to rt_<name> before loading (the file itself is not changed);
#   * it refuses to load if any live database name is still in the renamed copy;
#   * the load runs as a temporary MySQL account that has rights ONLY on rt_* databases, so even a mistake can't
#     reach the live data. At the end the rt_* databases, the account and the temporary files are removed.
set -euo pipefail

DIR="${DIR:-/var/backups/faatix}"
KEYFILE="${KEYFILE:-/root/.faatix-backup-key}"
FILE="${1:-$(ls -1t "$DIR"/faatix-*.sql.gz.enc | head -1)}"
WORK="$(mktemp -d /root/restore-test.XXXXXX)"; chmod 700 "$WORK"
TUSER="faatix_restoretest"
TPASS="$(openssl rand -hex 24)"
RT_DBS=""
TRUST_BEFORE="$(mysql -N -e 'SELECT @@GLOBAL.log_bin_trust_function_creators')"

cleanup() {
  mysql -e "SET GLOBAL log_bin_trust_function_creators=$TRUST_BEFORE" || true
  for d in $RT_DBS; do case "$d" in rt_faatix*) mysql -e "DROP DATABASE IF EXISTS \`$d\`";; esac; done
  mysql -e "DROP USER IF EXISTS '$TUSER'@'localhost'" || true
  rm -rf "$WORK"
}
trap cleanup EXIT

echo "Backup: $FILE ($(du -h "$FILE" | cut -f1))"
openssl enc -d -aes-256-cbc -pbkdf2 -pass file:"$KEYFILE" -in "$FILE" | gunzip > "$WORK/dump.sql"
LIVE_DBS="$(grep -oP '^USE `\K[^`]+' "$WORK/dump.sql" | sort -u)"   # each database has two USE lines (tables, then views)
[ -n "$LIVE_DBS" ] || { echo "No databases found in the backup"; exit 1; }

SED=""
for d in $LIVE_DBS; do
  case "$d" in faatix|faatix_*_db) ;; *) echo "Unexpected database name in the backup: $d"; exit 1;; esac
  SED="$SED -e s/\`$d\`/\`rt_$d\`/g"; RT_DBS="$RT_DBS rt_$d"
done
# rename the databases; drop DEFINER clauses (the test account may not create objects for root)
sed $SED -E -e 's/DEFINER=`[^`]+`@`[^`]+`//g' "$WORK/dump.sql" > "$WORK/renamed.sql"
rm -f "$WORK/dump.sql"
for d in $LIVE_DBS; do
  if grep -q "\`$d\`" "$WORK/renamed.sql"; then echo "Safety stop: the live name $d is still in the copy"; exit 1; fi
done

mysql -e "CREATE USER '$TUSER'@'localhost' IDENTIFIED BY '$TPASS'; GRANT ALL ON \`rt\\_%\`.* TO '$TUSER'@'localhost'; GRANT SESSION_VARIABLES_ADMIN ON *.* TO '$TUSER'@'localhost';"
printf '[client]\nuser=%s\npassword=%s\n' "$TUSER" "$TPASS" > "$WORK/my.cnf"; chmod 600 "$WORK/my.cnf"
# with binary logging on, MySQL lets only SUPER create triggers; allowed for the few seconds of the load, then set back (cleanup)
mysql -e "SET GLOBAL log_bin_trust_function_creators=1"
START=$(date +%s)
{ echo "SET SESSION sql_log_bin=0;"; cat "$WORK/renamed.sql"; } | mysql --defaults-extra-file="$WORK/my.cnf"
echo "Loaded in $(( $(date +%s) - START )) s"

# compare: tables, procedures, and rows of every table (live rows may be a little higher: sales made after the backup)
printf '\n%-28s %8s %8s %12s %12s\n' "Database" "Tables" "Procs" "Rows backup" "Rows live"
FAIL=0
for d in $LIVE_DBS; do
  t_rt=$(mysql -N -e "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='rt_$d'")
  t_live=$(mysql -N -e "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='$d'")
  p_rt=$(mysql -N -e "SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA='rt_$d'")
  p_live=$(mysql -N -e "SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA='$d'")
  r_rt=0; r_live=0
  for t in $(mysql -N -e "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA='$d' AND TABLE_TYPE='BASE TABLE'"); do
    r_live=$(( r_live + $(mysql -N -e "SELECT COUNT(*) FROM \`$d\`.\`$t\`") ))
    r_rt=$(( r_rt + $(mysql -N -e "SELECT COUNT(*) FROM \`rt_$d\`.\`$t\`" 2>/dev/null || echo 0) ))
  done
  printf '%-28s %4s/%-4s %4s/%-4s %12s %12s\n' "$d" "$t_rt" "$t_live" "$p_rt" "$p_live" "$r_rt" "$r_live"
  [ "$t_rt" = "$t_live" ] && [ "$p_rt" = "$p_live" ] && [ "$r_rt" -gt 0 ] || FAIL=1
done
echo
if [ $FAIL = 0 ]; then echo "RESTORE TEST PASSED — the backup can be restored. Test copies removed."; else echo "RESTORE TEST: CHECK THE TABLE ABOVE"; exit 1; fi
