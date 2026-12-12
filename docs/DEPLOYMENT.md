# Deploying DocuChat (free, single VM)

This guide deploys the whole backend (Postgres + pgvector, Redis, migrations, API, worker) and
optionally the Next.js frontend onto **one Oracle Cloud "Always Free" ARM VM**, behind **Caddy** for
automatic HTTPS. Hosting costs nothing; OpenAI usage is billed separately.

```
Browser ──HTTPS──> Caddy (:443, the only public service)
                     ├─ /api/*, /health, /ready ──> api :3000 ─┬─ postgres (pgvector)   internal only
                     │                              worker ────┴─ redis (noeviction)    internal only
                     └─ everything else ──────────> web :3000 (Next.js, optional)
                                                    shared "uploads" volume (api + worker)
```

Why one VM: the API and the worker share uploaded files through a local volume (the S3 storage
driver is not built yet), so both must run on the same machine.

## 1. Create the VM

1. Sign up at <https://cloud.oracle.com> (asks for a card for identity checks; Always Free resources
   are not charged). Pick a home region close to your users. It can't be changed later.
2. **Compute → Instances → Create instance**
   - Image: **Canonical Ubuntu 24.04**
   - Shape: **Ampere → VM.Standard.A1.Flex**, e.g. 2 OCPU / 12 GB RAM (Always Free allows up to 4 OCPU
     / 24 GB in total). Don't pick `VM.Standard.E2.1.Micro`: 1 GB RAM is too little for this stack.
   - Networking: keep "Assign a public IPv4 address" on.
   - SSH keys: upload your public key, or download the generated private key.
   - If creation fails with "Out of capacity", retry later or try another availability domain.
3. Open ports 80 and 443 **in two places** (both are needed):
   - **VCN security list**: Networking → Virtual cloud networks → your VCN → Security Lists → Default
     → Add Ingress Rules: source `0.0.0.0/0`, TCP, destination ports `80,443`.
   - **The VM's own firewall** (Oracle's Ubuntu images ship restrictive iptables rules). After SSHing in:
     ```bash
     sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT
     sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
     sudo iptables -I INPUT 6 -m state --state NEW -p udp --dport 443 -j ACCEPT
     sudo netfilter-persistent save
     ```

## 2. Install Docker

```bash
ssh ubuntu@<public-ip>
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker ubuntu && exit     # log out and back in so the group applies
ssh ubuntu@<public-ip>
docker compose version
```

## 3. Get a hostname

- **Have a domain?** Add an `A` record (e.g. `docuchat.yourdomain.com`) pointing to the VM's public IP.
- **No domain:** use `sslip.io`, which resolves `140-238-10-20.sslip.io` to `140.238.10.20`. Write your IP
  with dashes. Nothing to register. If certificate issuance is ever rate-limited, a free DuckDNS
  subdomain works the same way.

## 4. Configure

```bash
git clone <your-repo-url> DocuChat-Backend && cd DocuChat-Backend
cp .env.production.example .env
nano .env
```

Fill in at least:

| Key | Value |
|---|---|
| `DOMAIN` | your hostname from step 3 |
| `CORS_ORIGINS` | `https://<DOMAIN>` |
| `POSTGRES_PASSWORD` | `openssl rand -hex 24` |
| `JWT_SECRET` | `openssl rand -base64 48` |
| `OPENAI_API_KEY` | a project key **with a monthly spending limit** |

Then `chmod 600 .env`. The app refuses to start in production if `COOKIE_SECURE` is false,
`LOG_PRETTY` is true, or `JWT_SECRET` is still the example placeholder.

## 5. Start

```bash
docker compose -f docker-compose.prod.yml up -d --build
docker compose -f docker-compose.prod.yml ps           # migrate: exited (0); others: running/healthy
curl https://<DOMAIN>/ready                            # {"status":"ok",...}
```

The first build on the VM takes a few minutes. Caddy gets the HTTPS certificate on the first request
to the hostname. The data stores and the API publish **no ports**: only Caddy (80/443) is reachable
from the internet.

## 6. Frontend

**Recommended: same VM, same hostname.** Clone the frontend next to this repo (`../DocuChat-Frontend`,
with a `Dockerfile` that runs `next start` on port 3000), uncomment the `web` service in
`docker-compose.prod.yml`, and run the `up` command again. Point the frontend at the relative base URL
`/api/v1`. Browser and API then share one origin, so there's no CORS, and the `SameSite=Strict`
refresh cookie is always sent.

**Alternative: frontend on Vercel.** Leave the `web` service commented out (non-API paths on the VM
then return 502, which is fine) and either:
- give both a common custom domain (`app.yourdomain.com` + `api.yourdomain.com` are the same *site*,
  so the cookie works; add `https://app.yourdomain.com` to `CORS_ORIGINS`), or
- proxy through Next.js `rewrites()` (`/api/:path*` → `https://<DOMAIN>/api/:path*`) so the browser
  only ever talks to the Vercel origin. Check that chat streaming still arrives incrementally.

Do **not** call `https://<DOMAIN>/api/v1` directly from `*.vercel.app`: that's cross-site, the browser
won't send the refresh cookie, and users get logged out on every page reload.

## 7. Operate

```bash
C="docker compose -f docker-compose.prod.yml"
$C logs -f api worker                  # JSON logs (rotated: 5 × 10 MB per container)
$C ps
$C restart api worker

# Deploy a new version (migrations run automatically before api/worker start)
git pull && $C up -d --build

# Backups: Postgres dump + uploaded files, kept 7 days in ./backups
bash deploy/backup.sh
crontab -e    # add: 0 3 * * * cd /home/ubuntu/DocuChat-Backend && bash deploy/backup.sh >> backups/backup.log 2>&1

# Restore a database dump
$C exec -T postgres pg_restore -U docuchat -d docuchat --clean --if-exists < backups/db-<stamp>.dump
```

`backups/` lives on the same VM. Copy it elsewhere if you need to survive losing the VM.

## Notes and limits

- **Shutdown:** containers get 65 s to stop. The API stops taking new requests and lets open chat
  streams finish (up to 30 s). The worker finishes its current job; an interrupted ingestion is
  retried automatically.
- **Idle reclamation:** Oracle may reclaim Always Free instances that stay almost completely idle for a
  week. A VM that's actually serving traffic normally doesn't qualify.
- **Deletion and backups:** deleting a document removes it from the live database and storage, but
  copies remain in `backups/` until those files age out (7 days).
- **Scaling beyond one VM** needs the S3 storage driver plus managed Postgres/Redis. See the
  deployment section of `docs/IMPLEMENTATION_PLAN.md`.
