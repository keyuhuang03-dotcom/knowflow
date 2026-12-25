# W5 Material Staging mount

Preserves candidate 0c08b57ad657f0f7bbbc6ae1d6cdeec722d713ec and current W3/W4 deployment. The follow-up fixes production Webpack resource resolution, the auth route scanner, lint, and bounded JSON reads; no Prisma schema or W3/W4 code changes.

## Deployment scope

- Run a new Next production process from the complete checkout's `app/` directory, on an unused loopback port. Keep existing Web and Workers running. Route **only** `/api/v1/practice` and `/api/v1/practice/*` in the existing HTTPS gateway to the new process. Preserve all other route mappings, TLS, and the active deployment SHA. Do not expose the loopback port publicly.
- Reuse the existing staging W2 account database and auth configuration for session checks (`DATABASE_URL`, `APP_ORIGIN`, `W2_AUTH_PROFILE`). Do not print secrets and do not run Prisma migrations/bootstrap against this database. The gateway must preserve Authorization and X-Expected-User-Id.
- Set `W5_MATERIAL_DB_PATH` explicitly to a fresh, absolute, dedicated *.w5.sqlite path (e.g. /opt/knowflow-staging/data/w5/material.w5.sqlite). Verify real path and inode distinct from all W2/W3/W4 databases; use a private directory and no symlink/hardlink. The service initializes its own 001/002 SQLite schema with application_id 0x4b465735, user_version 2. Do not apply those SQL files to Prisma or W4.
- Set a scoped gateway request-body limit of 28 MiB for POST /api/v1/practice/material-images (20 MiB binary + base64/JSON overhead); maintain other existing limits. Keep all AI keys out of this process. The material worker is embedded in the Next process, starts on the first authenticated Material request, and polls every 500ms. It is archive-replay-only: only the four known synthetic image digests are recognized; arbitrary images fail with ARCHIVE_REPLAY_UNAVAILABLE. No paid AI.
- Check memory/disk budgets before running a second Next process on the small ECS. Back up gateway/service config and existing data before switching only the scoped route. Validate Caddy, reload, then verify public HTTPS W2 session, Material auth/ownership, upload/read, job status, missing-figure handling, formal-set save/read/replay and worker failure/retry. Use dedicated test accounts. If failure, remove scoped route and stop the new unit; retain its dedicated database. Do not restore an old shared database over active W3/W4 writes.
- No develop merge, production DB migration or production rollout.

## Local isolated production HTTP regression

From app after installing dependencies and building:

```sh
npm run build -- --webpack
node scripts/w5-next-material-http-check.mjs
```

The script only creates temporary synthetic accounts/data, uses loopback TCP and the actual production server/archive worker, and cleans up its own processes/files. It does not contact the cloud or invoke external AI.
