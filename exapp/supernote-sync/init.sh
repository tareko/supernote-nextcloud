#!/usr/bin/env bash
# Bring up the Supernote-on-Nextcloud stack and hand port 80 to it.
set -euo pipefail
cd "$(dirname "$0")"

ADMIN_USER="${NC_ADMIN_USER:-admin}"
ADMIN_PASS="${NC_ADMIN_PASSWORD:-$(openssl rand -hex 12)}"
NC_USER="${NC_USER:-supernote}"
NC_PASS="$(openssl rand -hex 12)"

# .env must exist BEFORE any docker compose command (NC_PASS is a required
# interpolation variable).
cat > .env <<EOF
NC_ADMIN_USER=$ADMIN_USER
NC_ADMIN_PASSWORD=$ADMIN_PASS
NC_APP_USER=$NC_USER
NC_APP_PASSWORD=$NC_PASS
ADMIN_TOKEN=${ADMIN_TOKEN:-$(openssl rand -hex 16)}
JWT_SECRET=${JWT_SECRET:-$(openssl rand -hex 32)}
EOF
chmod 600 .env

echo "==> 0/4 port 80: stopping the old capture nginx (if running) ..."
if docker ps --format '{{.Names}}' | grep -q '^supernote-capture-nginx$'; then
  docker stop supernote-capture-nginx >/dev/null
  echo "    stopped supernote-capture-nginx."
else
  echo "    nothing on port 80 (or already stopped)."
fi

echo "==> 1/4 starting Nextcloud + MariaDB ..."
docker compose up -d ncdb nc
for i in $(seq 1 90); do
  docker compose exec -T nc curl -fsS http://localhost/status.php >/dev/null 2>&1 && break
  sleep 2
done
docker compose exec -T nc curl -fsS http://localhost/status.php >/dev/null || {
  echo "ERROR: Nextcloud did not come up"; docker compose logs nc | tail -30; exit 1; }
echo "    Nextcloud ready."

echo "==> 2/4 creating Nextcloud storage user '$NC_USER' ..."
if ! docker compose exec -T nc php occ user:info "$NC_USER" >/dev/null 2>&1; then
  docker compose exec -T -e NC_PASS="$NC_PASS" nc php occ user:add \
    "$NC_USER" --password-from-env \
    --display-name "Supernote Sync (storage)" >/dev/null
fi
echo "    done."

echo "==> 3/4 building + starting protocol service + gateway ..."
docker compose up -d --build
for i in $(seq 1 60); do
  curl -fsS http://127.0.0.1/healthz >/dev/null 2>&1 && break
  sleep 2
done

echo "==> 4/4 verifying ..."
IP=$(hostname -I | awk '{print $1}')
echo "    gateway /healthz      : $(curl -s http://127.0.0.1/healthz || echo FAIL)"
echo "    NC status.php         : $(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1/status.php)"
echo
echo "============================================================"
echo " Stack is up."
echo "   Manta Private Cloud URL : http://$IP        (port 80)"
echo "   Nextcloud web UI        : http://$IP:30080  (admin / $ADMIN_PASS)"
echo "   Notes land in           : NC user '$NC_USER' -> Supernote/<email>/"
echo "   Service logs            : docker compose logs -f sync"
echo "============================================================"
