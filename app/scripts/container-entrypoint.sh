#!/bin/sh
set -eu
case "${1:-web}" in
  web)
    node --import tsx scripts/validate-runtime.ts
    node scripts/prepare-database.mjs
    node node_modules/prisma/build/index.js migrate deploy
    node --import tsx scripts/bootstrap.ts
    exec env HOSTNAME=0.0.0.0 PORT=3000 node scripts/start-web.mjs
    ;;
  worker) exec node --import tsx scripts/mistake-worker.ts ;;
  *) exec "$@" ;;
esac
