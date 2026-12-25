# W3 PDF native-text and Worker deadline candidate

Base: `3cccc6172aa734bc1f0c782f2e7036c63152844a`. Not a Staging rollout, schema migration or live AI test.

## PDF extractor selection

The fixed tree delegates to the external `W3_PDF_EXTRACTOR` configured in the deployment. That original extractor/OCR fixture is not checked in. This change adds a repository-owned **opt-in** native-text alternative, `app/scripts/w3-pdf-native-extractor.py`, requiring Python with PyMuPDF (`import fitz`). Existing worker configuration still chooses the external extractor; nothing is switched automatically. For an isolated hybrid trial, keep the existing absolute `W3_PDF_EXTRACTOR`, Python and OCR evidence settings, and set `W3_PDF_NATIVE_EXTRACTOR` to the distinct absolute native script path. Only pages with useful text, no raster/vector content, no replacement/private-use glyphs, and question coverage on every page are eligible. Otherwise retain the original OCR path. This is intentionally conservative, not a completeness or accuracy guarantee. Native failures/timeouts/malformed results are discarded before OCR. Removing the optional variable restores OCR-only behavior; restore the previous release and restart only its PDF Worker if the code itself needs rollback.

The candidate filters explicitly named question sections and numbered question prompts with conservative cues; ambiguous descriptions are not emitted. Only explicitly attached answer labels are associated; detached answer summaries are not automatically mapped and no answer is invented. Some native Unicode superscripts/subscripts are transcribed to math blocks, while other mathematical expressions remain text; all results remain PARTIAL / HUMAN_REVIEW_REQUIRED and retain source page images / FORMULA_REVIEW. No general OCR, subquestion inference, high-fidelity mathematical layout, or real exam quality claim is made. Where an explicit question refers to a figure, the extractor marks a missing figure rather than invent a crop. Native extraction may miss unmarked/complex questions. The worker still uses existing failure/retry contracts.

## Timeout

The process time limit remains 120 seconds, lease limit 130 seconds. Hybrid Native is limited to the smaller of 15 seconds or one fifth of the total, with OCR using only remaining time (not a second 120 seconds). Child process termination uses SIGKILL at the deadline rather than potentially ignored SIGTERM. The optional internal timeout argument is for isolated tests and is not exposed by HTTP or worker settings. Expired jobs are swept to TIMED_OUT / EXTRACTION_TIMEOUT; retry follows existing API and idempotency rules. Lease checks still reject late success and failure. The native Python extractor spawns no subprocess; termination of arbitrary external extractor descendants is not claimed. Android timeout UI still needs device acceptance.

## Reproduction

In app with installed npm dependencies and Python/PyMuPDF:

```sh
node --import tsx --test tests/w3-pdf-hybrid.test.ts tests/w3-pdf-lease.test.ts tests/w3-candidate-pdf.test.ts tests/w3-pdf-recovery.test.ts
python3 scripts/w3-pdf-native-parser-check.py
node scripts/w3-pdf-native-sample-check.mjs /absolute/python /absolute/t06_source_sample.pdf /absolute/t06_device_output.pdf
```

The sample check uses a temporary SQLite database, actual PDF parser and actual Worker; the user-provided sample PDFs are intentionally not checked in. It does not simulate real cloud HTTP or Android UI. The timeout checks use intentionally synthetic child programs in isolated databases, not a public fault-injection endpoint. The new native extractor must be independently assessed against broader authorized PDF samples before replacing the deployed extractor.


## DeepSeek candidate transport (no new paid call)

`src/lib/w3-ai/deepseek-candidate.mjs` implements a single non-streaming
`deepseek-flash` request with tool-schema output, verified input digest,
owner/job/digest-scoped expiring permit, mandatory external atomic reservation,
512 output tokens, bounded response, timeout and no retries. It never reads
ambient provider keys or falls back from cleared user configuration.
The transport and reservation are injected; existing routes and Workers do not
automatically invoke this module. Tests inject a synthetic transport, and feed
the resulting synthetic response through the actual replay Worker. This is not
live Worker acceptance. The current SQLite origin constraint records
`AI_REPLAY` and manual review only; live provenance, durable budget/price
reservation, approved credentials and actual paid end-to-end validation remain
separate. No public API or schema change is introduced by this candidate.

```sh
node --import tsx --test tests/w3-deepseek-candidate.test.ts tests/w3-personal-review.test.ts
```

## Staging boundary

No cloud service or database is changed by these tests. To enable hybrid after
approval, install the pinned release separately, confirm the same Python has
PyMuPDF plus the existing external OCR dependencies, preserve the existing
private PDF root and service configuration, set only the new optional variable,
and restart only the PDF worker (no concurrent worker against the same queue).
Verify a text PDF, a scanned/mixed PDF, manual review/save/readback, timeout and
retry with synthetic or authorized material. Remove the optional variable and
restart the same worker for OCR-only rollback. Do not change W3/W4/W5 database
paths, Caddy, W5 service, or AI mode; no formal migration is required.

## Repository-owned local OCR candidate

The worker can now use the repository-owned mixed extractor without relying on
the external prototype to integrate Tesseract. This remains an explicit
operator opt-in. Keep the existing external/archived extractor configuration
and add the following absolute paths from the same release:

```sh
W3_PDF_NATIVE_EXTRACTOR=/absolute/app/scripts/w3-pdf-native-extractor.py
W3_PDF_OCR_ADAPTER=/absolute/app/scripts/w3-pdf-tesseract-adapter.py
W3_PDF_LOCAL_OCR_EXTRACTOR=/absolute/app/scripts/w3-pdf-local-ocr-extractor.py
W3_OCR_LANG=eng+chi_sim
```

Requires PyMuPDF, Pillow, Tesseract and the configured traineddata files.
The adapter verifies all requested languages exist before recognition; it
does not silently accept a missing Chinese language model. The existing
historical transcript fixture still uses the original extractor. For other
PDFs, the local fallback keeps reliable native-text pages and OCRs ambiguous,
raster or vector pages. It retains bounded full-page PNG evidence, keeps
explicit answers separate from stems, blocks page coverage gaps, and marks
all candidates PARTIAL / HUMAN_REVIEW_REQUIRED. It does not reconstruct
arbitrary formula layout, infer detached answers, or guarantee exhaustive
question detection. The real OCR child has a 30-second per-invocation limit;
the existing 120-second job deadline remains in force. Termination of a
Tesseract descendant immediately upon Python termination is not claimed.

Isolated real regression (no paid AI, no cloud state, no migrations),
using generated native/scan/mixed PDFs and the real Worker and PDF route
handlers with synthetic account guards:

```sh
W3_OCR_LANG=eng node scripts/w3-pdf-local-ocr-check.mjs /absolute/python
W3_OCR_LANG=eng+chi_sim W3_OCR_CHECK_ZH=1 W3_OCR_CHECK_ZH_FONT=/absolute/NotoSansCJK-Regular.ttc node scripts/w3-pdf-local-ocr-check.mjs /absolute/python
```

The checks cover manual correction/confirmation, idempotent save, evidence
bytes and owner isolation, unreadable documents, missing language data and
retry. Actual Staging deployment and Android device acceptance remain
separate. Leaving the new opt-in unset preserves the existing behavior.

Local verification: both English and Chinese generated fixtures passed with Node
24, PyMuPDF 1.26.6, Pillow 13.0.0 and Tesseract 5.5.0. The Chinese model was
obtained from the official tessdata_fast revision
`87416418657359cb625c412a48b6e1d6d41c29bd` (chi_sim.traineddata SHA-256
`a5fcb6f0db1e1d6d8522f39db4e848f05984669172e584e8d76b6b3141e1f730`);
model files and generated PDFs are not committed. This is narrow printed
synthetic sample evidence, not general exam accuracy or handwriting evidence.
