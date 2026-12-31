#!/usr/bin/env bash
# Apply the single source-controlled migration history to STAGING only.
# Delegates to scripts/d1-migrate.mjs (auto-discovers migrations/objects/*.sql,
# tracks applied files, safe to re-run). Never lists migration files here.
set -euo pipefail
cd "$(dirname "$0")/.."
DB="orbit-staging"
CONFIG="wrangler.staging.json"
if ! grep -q '"database_name": "orbit-staging"' "$CONFIG"; then
  echo "REFUSING: staging config does not bind orbit-staging" >&2; exit 1
fi
node scripts/d1-migrate.mjs --remote --yes-remote --config "$CONFIG" --db "$DB"
echo "staging migrations complete."
