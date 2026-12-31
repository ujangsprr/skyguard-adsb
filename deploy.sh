#!/bin/bash
set -euo pipefail

FORCE_REBUILD=false
if [[ "${1:-}" == "--force" ]]; then
  FORCE_REBUILD=true
fi

echo "=== [1/3] Pulling latest updates from GitHub ==="
OLD_HEAD=$(git rev-parse HEAD)
git pull origin main
NEW_HEAD=$(git rev-parse HEAD)

if [[ "$FORCE_REBUILD" == "true" ]]; then
  echo "=== [2/3] Force rebuild requested: rebuilding all containers ==="
  docker compose up -d --build
  docker image prune -f >/dev/null 2>&1 || true
  echo "=== [3/3] Deployment Status ==="
  docker compose ps
  exit 0
fi

if [[ "$OLD_HEAD" == "$NEW_HEAD" ]]; then
  echo "=== [2/3] Tidak ada commit baru. Memastikan container berjalan... ==="
  docker compose up -d
  echo "=== [3/3] Deployment Status ==="
  docker compose ps
  exit 0
fi

CHANGED_FILES=$(git diff --name-only "$OLD_HEAD" "$NEW_HEAD")
echo "File berubah:"
echo "$CHANGED_FILES" | sed 's/^/  - /'

NEED_COMPOSE=false
NEED_SKYGUARD=false
NEED_FENIKS=false
ONLY_STATIC=true

while IFS= read -r file; do
  [[ -z "$file" ]] && continue
  case "$file" in
    docker-compose.yml)
      NEED_COMPOSE=true
      ONLY_STATIC=false
      ;;
    feniks-flight-scraper-kit/*)
      NEED_FENIKS=true
      ONLY_STATIC=false
      ;;
    server.py|database.py|Dockerfile|fir_indonesia.geojson)
      NEED_SKYGUARD=true
      ONLY_STATIC=false
      ;;
    static/*)
      # Live-mounted via ./static:/app/static:ro -> tidak perlu rebuild
      ;;
    deploy.sh|README.md|.dockerignore|.gitignore)
      # Docs / scripts -> tidak perlu rebuild
      ;;
    *)
      NEED_SKYGUARD=true
      ONLY_STATIC=false
      ;;
  esac
done <<< "$CHANGED_FILES"

echo "=== [2/3] Smart Docker Deploy ==="
if [[ "$NEED_COMPOSE" == "true" ]] || ([[ "$NEED_SKYGUARD" == "true" ]] && [[ "$NEED_FENIKS" == "true" ]]); then
  echo "-> Rebuild semua service (skyguard + feniks)..."
  docker compose up -d --build
elif [[ "$NEED_FENIKS" == "true" ]]; then
  echo "-> Hanya Feniks yang berubah: rebuild service feniks saja..."
  docker compose up -d --build --no-deps feniks
elif [[ "$NEED_SKYGUARD" == "true" ]]; then
  echo "-> Hanya backend SkyGuard yang berubah: rebuild service skyguard saja..."
  docker compose up -d --build --no-deps skyguard
elif [[ "$ONLY_STATIC" == "true" ]]; then
  echo "-> Hanya file frontend (static/) yang berubah: langsung aktif tanpa rebuild!"
else
  echo "-> Tidak ada perubahan container yang perlu direbuild."
fi

docker image prune -f >/dev/null 2>&1 || true

echo "=== [3/3] Deployment Done! ==="
docker compose ps
