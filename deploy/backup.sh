#!/usr/bin/env bash
# Nightly backup of the database and uploaded files. Run from the repo root, e.g. via cron:
#   0 3 * * * cd /home/ubuntu/DocuChat-Backend && bash deploy/backup.sh >> backups/backup.log 2>&1
#
# Keeps the last 7 days. Copy the backups/ directory off the VM (e.g. to object storage) if you
# need protection against losing the VM itself.
set -euo pipefail

COMPOSE="docker compose -f docker-compose.prod.yml"
DIR="backups"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$DIR"

# Custom-format dump (compressed; restore with pg_restore).
$COMPOSE exec -T postgres pg_dump -U docuchat -d docuchat -Fc > "$DIR/db-$STAMP.dump"

# Uploaded original files (the api container has the uploads volume mounted at /app/data).
$COMPOSE exec -T api tar -czf - -C /app/data uploads > "$DIR/uploads-$STAMP.tar.gz"

find "$DIR" -name 'db-*.dump' -mtime +7 -delete
find "$DIR" -name 'uploads-*.tar.gz' -mtime +7 -delete
echo "$(date -u +%FT%TZ) backup ok: $STAMP"
