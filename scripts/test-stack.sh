#!/usr/bin/env bash
# Isolated stack for load, chaos and security tests (docker-compose.test.yml). Never uses .env,
# Atlas or any external service: throwaway keys go to .env.stack (gitignored).
#
#   scripts/test-stack.sh up       build, start, migrate, seed content; API on http://127.0.0.1:4100
#   scripts/test-stack.sh seed     re-import content (exercises, foods, recipes, badges)
#   scripts/test-stack.sh down     stop and delete containers and volumes
#   scripts/test-stack.sh compose  <args>   any docker compose command against the stack
set -euo pipefail
cd "$(dirname "$0")/.."

STACK_ENV=.env.stack
COMPOSE=(docker compose -f docker-compose.test.yml --env-file "$STACK_ENV")
# Seed straight into the preferred primary (mongo1) from this machine.
SEED_URI='mongodb://127.0.0.1:27117/?directConnection=true'

keys() {
  if [[ -f $STACK_ENV ]]; then return; fi
  node -e '
    const { generateKeyPairSync, randomBytes } = require("node:crypto");
    const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
    console.log("JWT_PRIVATE_KEY=" + Buffer.from(pem).toString("base64"));
    console.log("DATA_ENCRYPTION_MASTER_KEY=" + randomBytes(32).toString("base64"));
  ' >"$STACK_ENV"
  chmod 600 "$STACK_ENV"
}

seed() {
  # A clean environment: only what the import scripts need, pointing at the stack.
  # shellcheck disable=SC2046
  local base=(env -i PATH="$PATH" HOME="$HOME"
    MONGODB_URI="$SEED_URI" MONGODB_DB_NAME=NutriXStack REDIS_URL=redis://127.0.0.1:6380
    SMTP_URL=smtp://127.0.0.1:1125 $(cat "$STACK_ENV"))
  "${base[@]}" npx tsx scripts/import-exercises.ts
  "${base[@]}" npx tsx scripts/import-nutrition.ts
  "${base[@]}" npx tsx scripts/import-achievements.ts
}

wait_ready() {
  for _ in $(seq 1 90); do
    if curl -fsS http://127.0.0.1:4100/readyz >/dev/null 2>&1; then
      echo "API ready on http://127.0.0.1:4100"
      return
    fi
    sleep 2
  done
  echo "API did not become ready" >&2
  "${COMPOSE[@]}" logs --tail 50 api >&2
  exit 1
}

case "${1:-}" in
  up)
    keys
    "${COMPOSE[@]}" up -d --build --wait mongo1 mongo2 mongo3 redis mailpit
    "${COMPOSE[@]}" up -d --build api worker
    wait_ready
    seed
    ;;
  seed) seed ;;
  down)
    if [[ -f $STACK_ENV ]]; then "${COMPOSE[@]}" down -v --remove-orphans; fi
    rm -f "$STACK_ENV"
    ;;
  compose)
    shift
    "${COMPOSE[@]}" "$@"
    ;;
  *)
    sed -n '2,8p' "$0"
    exit 2
    ;;
esac
