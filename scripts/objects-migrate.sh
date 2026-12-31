#!/usr/bin/env bash
# Apply Orbit object-model migrations.
#
# Thin wrapper around scripts/d1-migrate.mjs: it discovers migrations/objects/*.sql,
# tracks applied files in obj_schema_migrations and is a no-op on an up-to-date DB.
#
# Local by default. Remote is opt-in twice: --remote AND --yes-remote.
# Never touches cards/actions/events/poc_* — every migration is additive obj_*.
set -euo pipefail

cd "$(dirname "$0")/.."

DEFAULT_CONFIG="${ORBIT_OBJECTS_CONFIG:-wrangler.objects.local.json}"
ARGS=()
HAS_CONFIG=0
REST=("$@")
while [ ${#REST[@]} -gt 0 ]; do
  case "${REST[0]}" in
    --local|--remote|--yes-remote|--dry-run)
      ARGS+=("${REST[0]}"); REST=("${REST[@]:1}") ;;
    --config)
      ARGS+=(--config "${REST[1]}"); HAS_CONFIG=1; REST=("${REST[@]:2}") ;;
    --db|--persist-to)
      ARGS+=("${REST[0]}" "${REST[1]}"); REST=("${REST[@]:2}") ;;
    -h|--help)
      sed -n '2,9p' "$0"; exit 0 ;;
    *)
      echo "unknown arg: ${REST[0]}" >&2; exit 2 ;;
  esac
done

if [ "$HAS_CONFIG" = 0 ]; then
  ARGS+=(--config "$DEFAULT_CONFIG")
fi

exec node scripts/d1-migrate.mjs "${ARGS[@]}"
