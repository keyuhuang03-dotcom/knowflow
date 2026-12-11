# Android W2 authentication integration

The interface baseline is RC-final.3 `knowflow-w2-v1.1.openapi.json` with SHA-256
`048ABD3F0281C02FABBA2CF026476A9ECB817F3A8969CDCAE410CBD0973A94B8`.
The V1.1 endpoints run in the Node.js runtime and require HTTPS. Set
`W2_AUTH_PROFILE=integration` for the 8-hour integration TTL. The default
product TTL is 7 days. V1.1 Cookie issuance uses the exact HTTPS `APP_ORIGIN`.

Set `AUTH_TRUST_PROXY_IP=true` only when the ingress replaces
`X-KnowFlow-Client-IP` and the service cannot be reached around that ingress.
Absent a trusted or valid address, requests share one unattributed IP bucket.
The limiter uses fixed SQLite windows shared by processes using the same DB.
SQLite outages on that path fail closed before hashing.

V1.1 sessions bind to `Account.userId`. V1.1 credentials cannot authenticate
the W1 business API. The W1 Cookie, environment credentials, and login/logout
routes retain their existing semantics. The W1 login name is reserved against
registration. Bringing a pre-existing identity into V1.1 requires an explicit
approved Account-to-User binding. The application never infers that binding
from a username or display name.

The additive auth migration is for review. RC-final.3's future R1 chain also
defines Account and AccountSession. Reconcile those table definitions and
migration history before any approved deployment. Keep the existing W1
migration files and fixed RC-final.3 artifacts intact.

From app/, run `node --import tsx --test tests/auth.test.ts tests/auth-v1.test.ts`.
The V1.1 test creates a fresh temporary SQLite file and checks rollback on
duplicate registration, account binding, the rate limiter, session expiration,
concurrent revocation, legacy password upgrade, and W1 Cookie compatibility.
