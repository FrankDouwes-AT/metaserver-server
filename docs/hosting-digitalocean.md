# Hosting the game server on a DigitalOcean Droplet

This runs the game server (and its JSON API) on one Droplet with Docker Compose. The website is a separate project
with its own hosting guide; it talks to this server only through the API.

## What listens where

| Port | What | Who may reach it |
|---|---|---|
| 6321 (`USERD_PORT`) | Player login | Everyone (game clients connect directly) |
| 6335-6364 (`ROOM_BASE_PORT` + room id) | One port per room | Everyone |
| 6323 | Room link | Nobody outside the container (rooms live in the same process) |
| 6322 | Binary web admin (`webadmin` tool) | Nobody outside the container |
| 7980 | Game search | Nobody outside the container |
| 6330 (`API_PORT`) | JSON API | Only the website (private network), never the internet |

`docker-compose.yml` publishes the first two rows to everyone and the API on `API_BIND` (the host's loopback by
default); everything else stays inside the container. Set `API_HOST=0.0.0.0` in `.env` so the API listens inside the
container, and `API_BIND=<private VPC address>` if the website is on another host. Keep the port off the public
firewall.

## 1. Create the Droplet

- Image **Ubuntu 24.04 LTS**, Basic plan with 2 GB RAM (1 GB runs the server but `docker build` needs swap), the
  region nearest your players, your SSH key.
- Note the public IPv4 address: it is `ADVERTISED_HOST` below.
- If the website runs on another Droplet, create both in the same region and **VPC**; they reach each other on the
  private addresses (`10.x.x.x`) and the API never touches the public interface.

## 2. Firewall

Use a DigitalOcean Cloud Firewall (Networking > Firewalls) attached to the Droplet, so blocked traffic never reaches
it. Inbound rules:

| Type | Port | Source |
|---|---|---|
| SSH | 22 | Your own IP address only |
| TCP | 6321 | All IPv4 / IPv6 |
| TCP | 6335-6364 | All IPv4 / IPv6 |
| TCP | 6330 | The website Droplet (by name or tag), only if the web is on another host |

Everything else inbound is dropped. Docker publishes ports by editing iptables itself and bypasses `ufw`, which is why
the Cloud Firewall is the rule that counts here. Outbound: allow all.

## 3. Install Docker and get the code

```bash
ssh root@<droplet-ip>
apt-get update && apt-get install -y ca-certificates curl git
curl -fsSL https://get.docker.com | sh
adduser --disabled-password --gecos "" metaserver && usermod -aG docker metaserver
# Optional swap for builds on a 1 GB Droplet:
fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
```

```bash
su - metaserver
git clone <your repository url> metaserver && cd metaserver
mkdir -p /srv/metaserver/data && sudo chown 1000:1000 /srv/metaserver/data   # the container's "node" user is uid 1000
cp .env.example .env
```

## 4. Configure

Edit `.env`. The settings a Droplet needs:

```bash
DATA_DIR=/srv/metaserver/data
ADVERTISED_HOST=<droplet public ipv4>          # what clients are told to connect rooms at
PASSWORD_ENCRYPTION_KEY=<openssl rand -hex 32>  # back this up somewhere other than the Droplet
API_TOKEN=<openssl rand -hex 32>                # the same value goes into the website's config
API_HOST=0.0.0.0                                # inside the container
API_BIND=<droplet VPC address>                  # only if the website is on another Droplet; else leave the default
TRUSTED_NETWORKS=10.0.0.0/8                     # the VPC, so the website host may call the API
ROOM_PASSWORD=<something other than "login">
```

Every other variable is explained in `.env.example`. The server creates its tables on first start (`npm run db:setup` does the same by hand).

## 5. Start

```bash
docker compose up -d --build
docker compose ps          # "healthy" after about 30 seconds
docker compose logs -f
```

Test from your own machine: a Myth client pointed at the Droplet's address and port 6321 logs in. The API answers on
the private network only:

```bash
curl -H "Authorization: Bearer $API_TOKEN" http://<private-ip>:6330/api/v1/status
```

`restart: unless-stopped` brings the container back after a crash or reboot, and `POST /api/v1/restart` works because
`METASERVER_SUPERVISED=true` is set by the compose file.

## 6. TLS for the API

The API carries a bearer token, so never send it over a public network in clear text. In order of preference:

1. **Private network:** website and server in the same VPC, API on the private address. No TLS needed on a network
   only your Droplets share.
2. **Same Droplet:** run the website on the Droplet and keep `API_HOST=127.0.0.1` (use a compose network instead of
   publishing the port). Nothing leaves the machine.
3. **Across the internet:** put Caddy in front of the API (`reverse_proxy metaserver:6330` under an `api.` host name,
   automatic Let's Encrypt certificates), open only 443 for the website's address, and keep `TRUSTED_NETWORKS` limited to
   it. The API checks the connecting address, so a proxy needs `TRUSTED_NETWORKS` to include the proxy.

## 7. Backups

Everything worth keeping is in `DATA_DIR`: the SQLite database, saved films, and the password key if you let the
server create one.

- **Database:** copy it with SQLite's own backup, never with `cp` while the server runs (WAL mode keeps recent writes in
  a side file):

  ```bash
  sqlite3 /srv/metaserver/data/metaserver.db ".backup '/srv/metaserver/backup/metaserver-$(date +%F).db'"
  ```

  Run it from cron daily (`0 4 * * *`), keep a week or two, and copy the files off the Droplet (DigitalOcean Spaces with
  `rclone`, or another host). The website's tables live in the same file, so one backup covers both.
- **Password key:** without `PASSWORD_ENCRYPTION_KEY` the stored passwords can't be read. Keep it in your password
  manager, not only in `.env` on the Droplet.
- **Films:** `rsync -a /srv/metaserver/data/films/ <backup target>`.
- **Droplet snapshots/backups** (Droplet > Backups) are a useful extra for disaster recovery, but they can catch the
  database mid-write; the `.backup` copies are the ones to restore from.

Restore: stop the container, put the backup at `DATA_DIR/metaserver.db` (remove any `metaserver.db-wal` and
`metaserver.db-shm` next to it), start the container.

## 8. Updating

```bash
cd ~/metaserver && git pull && docker compose up -d --build
```

Schema changes apply on start and are recorded in `schema_versions`. Take a backup first.

## Without Docker: systemd

On a Droplet with Node 26 installed (`.nvmrc`):

```bash
npm ci && npm run build
```

`/etc/systemd/system/metaserver.service`:

```ini
[Unit]
Description=Myth metaserver
After=network-online.target

[Service]
User=metaserver
WorkingDirectory=/home/metaserver/metaserver
EnvironmentFile=/home/metaserver/metaserver/.env
Environment=METASERVER_SUPERVISED=true
ExecStart=/usr/bin/node dist/index.js
Restart=always
RestartSec=3
# Same idea as the compose file's NODE_OPTIONS: a leak ends as a logged exit and a restart.
Environment=NODE_OPTIONS=--max-old-space-size=700

[Install]
WantedBy=multi-user.target
```

```bash
systemctl enable --now metaserver && journalctl -u metaserver -f
```

The same firewall rules apply; the server then binds the host's interfaces directly, so keep `USERD_ROOM_PORT`,
`USERD_WEB_PORT`, `GAME_SEARCH_PORT` and `API_PORT` closed in the Cloud Firewall.
