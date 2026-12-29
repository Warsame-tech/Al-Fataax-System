#!/bin/bash
# Faatix — HTTPS for the main domain and for every business's own address (<slug>.<domain>).
# Runs from root's crontab every 10 minutes: when a business has no address in the certificate yet, it asks Let's Encrypt
# for a new certificate that includes it. Nothing to do = no request. Renewal itself is done by certbot's own timer.
# Install: docs/DEPLOY-CONTABO.md step 10. Settings: /root/.faatix-domain.conf  (DOMAIN="faatix.tech")
set -euo pipefail

CONF=/root/.faatix-domain.conf
[ -r "$CONF" ] && . "$CONF"
: "${DOMAIN:?set DOMAIN in $CONF}"
CORE_DB="${CORE_DB:-faatix}"
WEBROOT="${WEBROOT:-/var/www/html}"
CERT="/etc/letsencrypt/live/$DOMAIN/fullchain.pem"
FAILED=/var/tmp/faatix-domain-certs.failed

exec 9>/run/faatix-domain-certs.lock
flock -n 9 || exit 0

slugs=$(mysql -N -B -e "SELECT slug FROM \`$CORE_DB\`.businesses WHERE slug IS NOT NULL AND slug <> '' ORDER BY id")
wanted=("$DOMAIN" "www.$DOMAIN")
while read -r s; do
  [[ "$s" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]] && wanted+=("$s.$DOMAIN")
done <<< "$slugs"

have=""
[ -f "$CERT" ] && have=$(openssl x509 -in "$CERT" -noout -ext subjectAltName | grep -o 'DNS:[^, ]*' | cut -d: -f2)
missing=()
for n in "${wanted[@]}"; do grep -qxF "$n" <<< "$have" || missing+=("$n"); done
[ ${#missing[@]} -eq 0 ] && exit 0

# Let's Encrypt blocks an address after 5 failures in an hour: after a failure wait an hour
if [ -n "$(find "$FAILED" -mmin -60 2>/dev/null)" ] && [ "${1:-}" != "--now" ]; then exit 0; fi
# one certificate holds at most 100 names
if [ ${#wanted[@]} -gt 100 ]; then echo "$(date '+%F %T') more than 100 names: use a wildcard certificate"; exit 1; fi

echo "$(date '+%F %T') adding: ${missing[*]}"
args=(); for n in "${wanted[@]}"; do args+=(-d "$n"); done
if certbot certonly --webroot -w "$WEBROOT" --cert-name "$DOMAIN" --expand --non-interactive --agree-tos \
     --deploy-hook "systemctl reload nginx" "${args[@]}"; then
  rm -f "$FAILED"; echo "$(date '+%F %T') ok: ${#wanted[@]} names"
else
  touch "$FAILED"; echo "$(date '+%F %T') FAILED"; exit 1
fi
