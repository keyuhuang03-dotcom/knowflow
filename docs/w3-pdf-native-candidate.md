# W3 PDF native-text and Worker deadline candidate

Base: `3cccc6172aa734bc1f0c782f2e7036c63152844a`. Not a Staging rollout, schema migration or live AI test.

## PDF extractor selection

The fixed tree delegates to the external `W3_PDF_EXTRACTOR` configured in the deployment. That original extractor/OCR fixture is not checked in. This change adds a repository-owned **opt-in** native-text alternative, `app/scripts/w3-pdf-native-extractor.py`, requiring Python with PyMuPDF (`import fitz`). Existing worker configuration still chooses the external extractor; nothing is switched automatically. Select the new file using an absolute `W3_PDF_EXTRACTOR` in a separate isolated worker environment and leave `W3_PDF_OCR_EVIDENCE` unset. Do not replace the scanning/OCR path with this native-text-only extractor without separate acceptance.

The candidate filters explicitly named question sections and numbered question prompts with conservative cues; ambiguous descriptions are not emitted. Only explicitly attached answer labels are associated; detached answer summaries are not automatically mapped and no answer is invented. Some native Unicode superscripts/subscripts are transcribed to math blocks, while other mathematical expressions remain text; all results remain PARTIAL / HUMAN_REVIEW_REQUIRED and retain source page images / FORMULA_REVIEW. No general OCR, subquestion inference, high-fidelity mathematical layout, or real exam quality claim is made. Where an explicit question refers to a figure, the extractor marks a missing figure rather than invent a crop. Native extraction may miss unmarked/complex questions. The worker still uses existing failure/retry contracts.

## Timeout

The process time limit remains 120 seconds, lease limit 130 seconds. Child process termination uses SIGKILL at the deadline rather than potentially ignored SIGTERM. The optional internal timeout argument is for isolated tests and is not exposed by HTTP or worker settings. Expired jobs are swept to TIMED_OUT / EXTRACTION_TIMEOUT; retry follows existing API and idempotency rules. Lease checks still reject late success and failure. The native Python extractor spawns no subprocess; termination of arbitrary external extractor descendants is not claimed. Android timeout UI still needs device acceptance.

## Reproduction

In app with installed npm dependencies and Python/PyMuPDF:

```sh
node --import tsx --test tests/w3-pdf-lease.test.ts tests/w3-candidate-pdf.test.ts tests/w3-pdf-recovery.test.ts
python3 scripts/w3-pdf-native-parser-check.py
node scripts/w3-pdf-native-sample-check.mjs /absolute/python /absolute/t06_source_sample.pdf /absolute/t06_device_output.pdf
```

The sample check uses a temporary SQLite database, actual PDF parser and actual Worker; the user-provided sample PDFs are intentionally not checked in. It does not simulate real cloud HTTP or Android UI. The timeout checks use intentionally synthetic child programs in isolated databases, not a public fault-injection endpoint. The new native extractor must be independently assessed against broader authorized PDF samples before replacing the deployed extractor.
