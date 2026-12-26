# RC2-B04: Android PDF upload MIME and byte ceiling

Scope: `POST /api/v1/pdf-sources` and the following upload-to-extraction handoff. No schema migration, public DTO field, new error code, paid service or network call was added.

## Defect and evidence

- The Android PDF flow uses a plain WebView `<input type="file" accept="application/pdf">` (`W3-Android-Develop/src/features/W3ProductPage.tsx:400`). `File.type` is supplied by the WebView/Android document provider, not sniffed from the bytes. Some OEM pickers and providers return `application/octet-stream` or an empty type for a real PDF.
- The native transport forwards that type verbatim: `src/api/transport.ts:47-61` turns each `File` into `{ type: "base64File", contentType: file.type, fileName: file.name }` with `dataType = "formData"` and `Content-Type = "multipart/form-data"` (no boundary). Capacitor adds the boundary and writes `Content-Type: <contentType>` on the part (`CapacitorHttpUrlConnection.java:273-312`, writer line 295).
- Before this fix, `pdf-product.mjs` required `file.type === "application/pdf"` exactly and answered `415 UNSUPPORTED_MEDIA_TYPE` otherwise. A valid `%PDF-` upload from such an Android provider therefore failed at HTTP upload, before any extraction job existed. This was not a picker refusal and not an extraction failure.
- The Android local draft already allows 20 MiB (`W3-Android-Develop/src/features/pdf-upload-draft.ts:7`, `MAX_PDF_BYTES = 20 * 1024 * 1024`), while the server used 20,000,000 bytes. A 20,000,001..20,971,520 byte PDF passed the client and was refused by the server with `413 FILE_TOO_LARGE`.
- The Android encoder writes filenames with `DataOutputStream.writeBytes`, so non-ASCII names arrive as low-8-bit mojibake. The server never uses `filename` for validation or storage and Node 22.23 accepts those bytes, so this is not the cause of the 415. A literal `"` in a filename is not escaped and breaks multipart framing; that is now reported as `400 INVALID_REQUEST`, and Android should send a sanitized filename (see handoff).

## Contract

Request (`multipart/form-data` with a boundary):

| Part | Requirement |
| --- | --- |
| headers | `Authorization: Bearer <token>`, `X-Expected-User-Id: <userId>`, `Idempotency-Key` matching `[\w-]{1,128}` |
| `file` | a file part; `filename` is ignored |
| part `Content-Type` | `application/pdf`, `application/octet-stream`, or empty, compared after lower-casing |
| bytes | at least 5 bytes and the first 5 bytes are exactly `%PDF-`; at most 20 MiB (20,971,520 bytes) |

Success `201` (unchanged):

```json
{ "data": { "sourceId": "<uuid>", "state": "READY", "mediaType": "application/pdf", "byteSize": 12345 } }
```

The declared type alone never authorizes anything. The accepted raw bytes are hashed with SHA-256, stored as the private object, and recorded with canonical MIME `application/pdf` regardless of whether the part declared `application/octet-stream` or nothing. The canonical value is what `POST /api/v1/pdf-extractions` checks before creating a `QUEUED` job. Extraction produces its own `FAILED`/`PDF_INVALID` or `TIMED_OUT`/`EXTRACTION_TIMEOUT` states later; an upload returning `READY` proves the upload leg only.

Validation and errors (`{ error: { code, message, requestId } }`):

| Condition | Status | Code |
| --- | --- | --- |
| request body exceeds 20 MiB + 32 KiB multipart allowance | 413 | `FILE_TOO_LARGE` |
| body is not valid multipart, or the `file` field is missing or is not a file | 400 | `INVALID_REQUEST` |
| declared part type is not in the allowlist (even with PDF bytes) | 415 | `UNSUPPORTED_MEDIA_TYPE` |
| actual file bytes exceed 20 MiB | 413 | `FILE_TOO_LARGE` |
| fewer than 5 bytes or wrong signature (for every allowed declared type) | 400 | `INVALID_REQUEST` |
| same idempotency key and same bytes | 201 | original `sourceId` replay |
| same idempotency key and different bytes | 409 | `IDEMPOTENCY_CONFLICT` |
| another owner reads the asset | 404 | `RESOURCE_NOT_FOUND` |

The 32 KiB request allowance covers boundaries and part headers only; it does not raise the 20 MiB file limit. The signature is still a format check, not a full PDF parser or a safety guarantee: an engine may still fail extraction and report `FAILED`.

## Deployment boundary

The handler reads the route's `Request` stream itself; Next 16.5 route handlers have no Pages-router `bodyParser` size setting, and `next.config.ts` only sets `proxyClientMaxBodySize: "32mb"` for proxied requests. The existing staging Caddyfile already allows 26 MiB for `/api/v1/pdf-sources`, above the new 21,004,288-byte handler request cap. The repository's `deploy/Caddyfile.example` still lists only `/api/upload` in its upload matcher while applying 1 MiB to other `/api/*`; that stale example was not edited here and must not be used as the check for Android device uploads. No Caddy change is required for this handler fix on the already-configured staging edge.

## Android handoff

- Backend accepts the types the current native writer sends, so the primary fix needs no APK release for MIME. Keep passing `File` through `FormData` and keep `Content-Type: multipart/form-data` without a hand-written boundary: Capacitor's wrapper generates the boundary. If the transport is replaced, let the runtime generate the complete header instead of writing a boundary-less one manually.
- Preserve `File.name`/`File.type` when practical, but do not depend on `File.type` being `application/pdf`. Sanitize the filename sent in multipart (for example a safe ASCII fallback or replacing `"`/CR/LF) because the Capacitor writer does not escape it; otherwise framing can still fail.
- `MAX_PDF_BYTES` on Android is already 20 MiB and now matches the server. Files above it should remain rejected locally; the server also enforces it.
- Distinguish the stages in UI/telemetry: no file returned from the picker is not an HTTP error; upload HTTP failure is 4xx/5xx or a transport code (`NETWORK_ERROR`, `REQUEST_TIMEOUT`); after a 201 upload and 202 job creation, poll `GET /api/v1/pdf-extractions/{jobId}` and show `status: FAILED` plus `failure.code: PDF_INVALID` separately as extraction failure.

## Regression coverage

`app/tests/rc2-b04-pdf-upload.test.ts` calls the real `pdfRoutes` handler with synthetic account guards and isolated temporary SQLite/object storage. It reproduces the shipped Capacitor writer (generated boundary, no boundary in the incoming header, low-8-bit filename bytes, part `Content-Transfer-Encoding`):

- accepted: `application/pdf`, `application/octet-stream`, empty type, empty type with a Chinese filename, PDF type with a Chinese filename; stored bytes, canonical MIME, asset readback and `202 QUEUED` extraction creation are checked for each;
- rejected: declared `text/plain`, `image/png`, `application/json` with PDF bytes → 415; wrong/short/empty magic under each allowed type → 400; no asset file or row remains;
- malformed multipart: missing boundary, truncated body, wrong field name, non-file `file` value, JSON body, unescaped quote in filename → 400 `INVALID_REQUEST`;
- size: exactly 20 MiB accepted and readable; 20 MiB + 1 byte → 413 via file-size check; request over 20 MiB + 32 KiB → 413 via bounded stream;
- idempotency/ownership: replay with a different allowed declared type returns the original `sourceId`, changed bytes conflict with 409 and leave one object, another owner gets 404, key namespaces are per owner, missing `X-Expected-User-Id` gets 401.

Existing W3 suites (`w3-pdf-recovery`, `w3-pdf-lease`, `w3-pdf-hybrid`, `w3-candidate-pdf`) still pass. Tests use only generated synthetic `%PDF-` fixtures, local Node and no network or paid AI. Real Android device acceptance and staging deployment remain unverified here.
