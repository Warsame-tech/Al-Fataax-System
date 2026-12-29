# Hosting Faatix on a Contabo VPS

One Contabo server runs everything. Nothing is hosted anywhere else.

```
            Internet (https://faatix.com, https://alpha.faatix.com …)
                               │  ports 80 / 443 only (firewall)
                    ┌──────────▼──────────┐
                    │  Nginx              │  HTTPS certificate, forwards to the app
                    └──────────┬──────────┘
                               │  127.0.0.1:5000 (not reachable from outside)
                    ┌──────────▼──────────┐
                    │  Faatix (Node.js)   │  ONE process = the API (backend) AND the web app (frontend):
                    │  systemd service    │  the React app is built into client/dist and served by the same server
                    └──────────┬──────────┘
                               │  127.0.0.1:3306 (not reachable from outside)
                    ┌──────────▼──────────┐
                    │  MySQL 8            │  faatix            ← central database
                    │                     │  faatix_<name>_db  ← one per business with its own database
                    └─────────────────────┘
```

* **Frontend** (React): built once with `npm run build` into `client/dist`; the Node server sends those files. No separate hosting.
* **Backend** (Node / Express API): runs as a Linux service (`faatix`), restarts by itself, starts at boot.
* **Database** (MySQL 8): on the same server, listening on 127.0.0.1 only — the internet cannot reach it. Faatix creates each new
  business's own database on it automatically when you register the business (same as on Railway).

Time needed: about 2–3 hours the first time. You need: a Contabo VPS (Ubuntu 24.04), your domain (e.g. at Namecheap),
access to the GitHub repository, and on your computer the Railway site still running (to download the data).

Replace everywhere: `faatix.com` → your domain, `203.0.113.10` → your VPS's IP address.

---

## 1. Order the VPS and log in

1. Contabo → **Cloud VPS** (Cloud VPS 10 / S is enough to start: 4 vCPU, 8 GB RAM) → image **Ubuntu 24.04** → set a strong root password.
2. Contabo sends you the **IP address**. On your computer open **PowerShell** and log in:
   ```
   ssh root@203.0.113.10
   ```

## 2. Secure the server (do this first)

```bash
apt update && apt -y upgrade
apt -y install ufw fail2ban unattended-upgrades
dpkg-reconfigure -plow unattended-upgrades        # answer "Yes": security updates install themselves

# your own admin user (replace "baree"), so you stop using root
adduser baree
usermod -aG sudo baree

# firewall: only SSH and the website are open — MySQL (3306) and the app (5000) stay closed to the internet
ufw allow OpenSSH
ufw allow 80
ufw allow 443
ufw enable
```

**SSH keys instead of passwords** — on your computer (PowerShell):
```
ssh-keygen -t ed25519
type $env:USERPROFILE\.ssh\id_ed25519.pub | ssh baree@203.0.113.10 "mkdir -p ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"
```
Open a **second** PowerShell window and check `ssh baree@203.0.113.10` works **without** a password. Only then, on the server:
```bash
sudo sed -i 's/^#\?PasswordAuthentication .*/PasswordAuthentication no/; s/^#\?PermitRootLogin .*/PermitRootLogin no/' /etc/ssh/sshd_config
sudo systemctl restart ssh
```
From now on: `ssh baree@203.0.113.10` and use `sudo` for admin commands.

## 3. Install Node.js, MySQL, Nginx, Certbot, Git

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt -y install nodejs mysql-server nginx certbot python3-certbot-nginx git
node -v        # v22…
sudo ss -tlnp | grep 3306      # must show 127.0.0.1:3306 (MySQL only on this machine)
```

## 4. Prepare MySQL

```bash
sudo mysql_secure_installation          # answer: remove anonymous users Y, disallow remote root Y, remove test db Y
sudo mysql
```
In the MySQL prompt (choose your own long password, e.g. from `openssl rand -base64 24`):
```sql
-- the ADMIN account Faatix uses for migrations and to create each business's database and account
CREATE USER 'faatix_admin'@'%' IDENTIFIED BY 'PUT-A-LONG-RANDOM-PASSWORD-HERE';
GRANT ALL PRIVILEGES ON *.* TO 'faatix_admin'@'%' WITH GRANT OPTION;
CREATE DATABASE faatix CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
EXIT;
```
(`'%'` is fine because MySQL listens on 127.0.0.1 only and the firewall blocks 3306. The restricted **app** account is
created by Faatix itself in step 7.)

## 5. Get the code

```bash
sudo adduser --system --group --home /opt/faatix faatix      # the account the app runs as (no login)
sudo mkdir -p /var/lib/faatix/backups && sudo chown -R faatix:faatix /var/lib/faatix
# a read-only "deploy key" for the private GitHub repository
sudo -u faatix mkdir -p -m 700 /opt/faatix/.ssh
sudo -u faatix ssh-keygen -t ed25519 -N "" -f /opt/faatix/.ssh/id_ed25519
sudo cat /opt/faatix/.ssh/id_ed25519.pub
```
GitHub → the repository → **Settings → Deploy keys → Add deploy key** → paste the key (leave "write access" OFF). Then:
```bash
sudo -u faatix -H bash -c 'cd /opt/faatix && ssh-keyscan github.com >> ~/.ssh/known_hosts && git clone git@github.com:Warsame-tech/Al-Fataax-System.git app'
sudo -u faatix -H bash -c 'cd /opt/faatix && shopt -s dotglob && mv app/* . && rmdir app'
sudo -u faatix -H bash -c 'cd /opt/faatix && npm run build'      # installs the server, builds the web app into client/dist
```

## 6. The settings file (server/.env)

Make the secrets on the server (each command prints a random value — copy it into the file):
```bash
openssl rand -hex 48     # JWT_SECRET
openssl rand -hex 32     # TENANT_DB_KEY   ← keep a copy somewhere safe, never change it later
openssl rand -hex 32     # BACKUP_KEY      ← keep a copy somewhere safe
openssl rand -base64 24  # DB_APP_PASSWORD
```
```bash
sudo -u faatix nano /opt/faatix/server/.env
```
```ini
NODE_ENV=production
PORT=5000
# only Nginx on this machine talks to the app
HOST=127.0.0.1
CLIENT_ORIGIN=https://faatix.com

# MySQL — ADMIN account (step 4)
DB_HOST=127.0.0.1
DB_PORT=3306
DB_USER=faatix_admin
DB_PASSWORD=the-password-from-step-4
DB_NAME=faatix
# the restricted APP account Faatix creates and uses for every request
DB_APP_USER=faatix_app
DB_APP_PASSWORD=paste-openssl-rand-base64-24
DB_APP_HOST=%

JWT_SECRET=paste-openssl-rand-hex-48
SESSION_DAYS=7
TENANT_DB_KEY=paste-openssl-rand-hex-32
TENANT_DB_MODE=dedicated
TENANT_DB_USERS=true
TENANT_DB_USER_HOST=%
BACKUP_DIR=/var/lib/faatix/backups
BACKUP_KEY=paste-openssl-rand-hex-32

# empty for now: businesses use https://faatix.com/b/<name>. Set to faatix.com after step 10.
BASE_DOMAIN=
WEBSITE_ORIGIN=
ALLOW_SELF_SIGNUP=false
```
```bash
sudo chmod 600 /opt/faatix/server/.env
```

## 7. The data

### A. Moving your data from Railway (your current system)
1. On Railway's Faatix (`/admin/backups`) click **Download all (.sql)** — this downloads the central database and every
   business's own database. (Check first on the Databases page that every business shows *Ready*; a business whose
   database is not reachable is not in the file.)
2. Copy the file to the server — on your computer (PowerShell, in the folder with the file):
   ```
   scp faatix-all-databases-XXXX.sql baree@203.0.113.10:/tmp/faatix-all.sql
   ```
3. On the server: rename Railway's central database (`railway`) to `faatix`, then import:
   ```bash
   sed -i -e 's/^CREATE DATABASE IF NOT EXISTS `railway`/CREATE DATABASE IF NOT EXISTS `faatix`/' -e 's/^USE `railway`;/USE `faatix`;/' /tmp/faatix-all.sql
   sudo mysql < /tmp/faatix-all.sql
   rm /tmp/faatix-all.sql
   ```
4. Give every business that has its own database its MySQL account on this new server, then install the stored
   procedures, views and the app account:
   ```bash
   sudo -u faatix -H bash -c 'cd /opt/faatix/server && npm run db:accounts && npm run db:secure'
   ```
   Every line must say `OK`. Super admins, business owners and staff keep their usernames and passwords.

### B. Or starting empty
Skip A. In step 8 the server creates all tables by itself; then make your super admin:
```bash
sudo -u faatix -H bash -c 'cd /opt/faatix/server && npm run admin:password -- yourname "A-long-password-123"'
```

## 8. Start Faatix as a service

```bash
sudo cp /opt/faatix/deploy/faatix.service /etc/systemd/system/faatix.service
sudo systemctl daemon-reload
sudo systemctl enable --now faatix
sudo journalctl -u faatix -f        # watch it start; Ctrl+C to leave. You want "MySQL connected".
curl -s http://127.0.0.1:5000/api/health    # {"status":"ok",…,"database":"connected"}
```

## 9. Domain and HTTPS

1. **Namecheap → Domain List → Manage → Advanced DNS**, add (and delete old A / CNAME records for these names):

   | Type | Host | Value |
   | --- | --- | --- |
   | A Record | `@` | 203.0.113.10 |
   | A Record | `www` | 203.0.113.10 |
   | A Record | `*` | 203.0.113.10 |

   Wait until `ping faatix.com` shows your IP (5 minutes to a few hours).
2. Nginx:
   ```bash
   sudo cp /opt/faatix/deploy/nginx-faatix.conf /etc/nginx/sites-available/faatix
   sudo sed -i 's/faatix\.com/YOURDOMAIN.com/g' /etc/nginx/sites-available/faatix     # only if your domain is not faatix.com
   sudo ln -s /etc/nginx/sites-available/faatix /etc/nginx/sites-enabled/faatix
   sudo rm -f /etc/nginx/sites-enabled/default
   sudo nginx -t && sudo systemctl reload nginx
   ```
3. HTTPS certificate (free, renews itself):
   ```bash
   sudo certbot --nginx -d faatix.com -d www.faatix.com --redirect -m you@example.com --agree-tos
   ```
4. Open **https://faatix.com** — the sign-in page. Super admin: **https://faatix.com/admin**.
   (Sign-in needs HTTPS in production: the session cookie is HTTPS-only.)

Businesses sign in at **https://faatix.com/b/their-name** (the link is on each business's page in the super admin).

## 10. Subdomains (alpha.faatix.com) — every business on its own address

Done on the live server on 28 Dec 2026 for **faatix.tech** (registered at Contabo, which made the `@`, `www` and `*` records
itself). A wildcard certificate would need a DNS check by hand every 90 days, so the server uses one normal certificate that
lists the main domain and each business; `domain-certs.sh` adds new businesses to it (up to 100 names).

```bash
D=faatix.tech      # your domain; its A records @, www and * must already show this server's IP
sudo install -m 700 /opt/faatix/deploy/domain-certs.sh /usr/local/bin/faatix-domain-certs
echo "DOMAIN=\"$D\"" | sudo tee /root/.faatix-domain.conf
# first only the port-80 block (the https blocks need the certificate), then the certificate, then the whole file
sed "s/faatix\.tech/$D/g" /opt/faatix/deploy/nginx-domain.conf > /tmp/fd.conf
awk '{print} /^}/{exit}' /tmp/fd.conf | sudo tee /etc/nginx/sites-available/faatix-domain > /dev/null
sudo ln -sfn /etc/nginx/sites-available/faatix-domain /etc/nginx/sites-enabled/faatix-domain
sudo nginx -t && sudo systemctl reload nginx && sudo faatix-domain-certs --now
sudo install -m 644 /tmp/fd.conf /etc/nginx/sites-available/faatix-domain && sudo nginx -t && sudo systemctl reload nginx
(sudo crontab -l; echo '*/10 * * * * /usr/local/bin/faatix-domain-certs >> /var/log/faatix-domain-certs.log 2>&1') | sudo crontab -
```
In `server/.env` set `BASE_DOMAIN=faatix.tech` and `CLIENT_ORIGIN=https://faatix.tech`, then `sudo systemctl restart faatix`.

* A **new business** (or a changed subdomain) works with HTTPS about 10 minutes later. Until then use its `/b/<name>` link.
* Certbot renews the certificate by itself. Log: `/var/log/faatix-domain-certs.log`.
* `/b/<name>` links and the old server address keep working. People sign in once more on a new address.

## 11. Backups

* **Every night, on the server, encrypted:**
  ```bash
  sudo cp /opt/faatix/deploy/backup-mysql.sh /usr/local/bin/faatix-backup && sudo chmod 700 /usr/local/bin/faatix-backup
  sudo bash -c 'openssl rand -hex 32 > /root/.faatix-backup-key && chmod 600 /root/.faatix-backup-key'
  sudo cat /root/.faatix-backup-key        # copy this key somewhere safe — without it the backups cannot be opened
  sudo /usr/local/bin/faatix-backup        # try it once
  (sudo crontab -l 2>/dev/null; echo "30 2 * * * /usr/local/bin/faatix-backup >> /var/log/faatix-backup.log 2>&1") | sudo crontab -
  ```
  Backups are in `/var/backups/faatix`, the last 14 days are kept.
* **A copy away from the server** (a broken server loses its own backups) — Google Drive, automatic:
  ```bash
  sudo apt install -y rclone
  sudo rclone config     # n → name gdrive → storage "drive" → scope 1 (drive) → root_folder_id = the ID at the end of the
                         # folder's link (rclone then works only inside that folder) → "Use auto config?" n → on a PC with a
                         # browser run `rclone authorize "drive"`, sign in to the backup Google account, paste the token
                         # (scope 1 is needed to use a folder you made yourself; use a Google account kept only for backups)
  echo 'OFFSITE="gdrive:"' | sudo tee /root/.faatix-backup.conf && sudo chmod 600 /root/.faatix-backup.conf
  sudo cp /opt/faatix/deploy/backup-mysql.sh /usr/local/bin/faatix-backup && sudo /usr/local/bin/faatix-backup   # try it
  ```
  Each night a **new** file is uploaded and files older than 30 days (`OFFSITE_DAYS`) are deleted for good (not to the Drive
  trash), so Drive holds about 30 files (~15 MB each today). The files are encrypted: Google can't read them, and nobody can
  without `/root/.faatix-backup-key` — keep a copy of that key (and of `server/.env`) away from the server.
  Without rclone: once a week click **Download all (.sql)** on `/admin/backups` and keep the file elsewhere.
* **Test restore, once a month:** `sudo bash /opt/faatix/deploy/restore-test.sh` loads the newest backup under other names
  (`rt_…`), with a MySQL account that can touch only `rt_…` databases, compares tables, procedures and rows with the live
  databases, then removes the copies. It never touches the live data. (First run, 26 Dec 2026: passed, 62 s.)

## 11b. Server tuning (done 26 Dec 2026, 8 GB server)

* **Swap** 2 GB (`/swapfile`, in `/etc/fstab`, `vm.swappiness=10`): if memory fills up, Linux slows down instead of
  stopping MySQL.
* **MySQL** `/etc/mysql/mysql.conf.d/zz-faatix.cnf`: `max_connections=500`, `innodb_buffer_pool_size=3G`,
  `table_open_cache=8000`, `table_definition_cache=4000`. The app's connection pools close unused connections after a minute
  (a quiet business keeps at most 1 open), so 30–50 businesses fit easily.
* On a bigger server raise `innodb_buffer_pool_size` to about 40% of the memory.

## 12. Check everything

* https://faatix.com opens, the padlock shows HTTPS.
* `/admin` — sign in; **Databases**: every business *Ready*; **Businesses**: user and sale counts look right.
* Sign in as a business (its `/b/…` link), make a test sale, delete it with a return if needed.
* Register a test business with **Its own database** — all 5 steps turn green — then delete it.
* `sudo ufw status` → only 22, 80, 443 open. `sudo ss -tlnp` → MySQL on `127.0.0.1:3306` and Faatix on `127.0.0.1:5000`
  only — nothing but Nginx (80 / 443) and SSH faces the internet.

When everything has worked for a few days, stop the Railway services (and delete them later).

## Updating Faatix later

```bash
sudo -u faatix -H bash -c 'cd /opt/faatix && git pull && npm run build'
sudo systemctl restart faatix
```
The server upgrades the databases by itself when it starts.

## If something goes wrong

| What you see | Do |
| --- | --- |
| **502 Bad Gateway** | Faatix is not running: `sudo journalctl -u faatix -n 50` shows why (usually a mistake in `server/.env`). |
| Sign-in does nothing / logs out at once | Use **https://** (not http). Check `CLIENT_ORIGIN=https://faatix.com`. |
| "JWT_SECRET must be set…" / "DB_APP_PASSWORD must be…" in the log | The value in `.env` is missing or too short. |
| A business "not reachable" | Run `npm run db:accounts` again (step 7.4) and restart. |
| Setting up a business fails at *Database* or *User* | The admin account needs `ALL PRIVILEGES … WITH GRANT OPTION` (step 4). |
| `certbot` fails | DNS does not point to the server yet — wait, check with `ping`. |
