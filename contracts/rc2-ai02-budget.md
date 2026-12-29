# RC2 AI-02 budget and authorization candidate

The isolated Worker defaults to the existing 512-token response limit. An operator may bind THREE_QUESTION_EXTRACTION to one authorized job using W3_AI_LIVE_TASK_TYPE. This path requires --once and a CNY 2.105344 minimum reservation at the reviewed peak-price assumptions (1048576 input and 1024 output). The operator must recheck price and obtain explicit authorization before production use. Three ordered IDs 1, 2, 3 are required before writing a result.

## AI-B02

AiLiveSpend authorizationId is unique across jobs and owners in one authoritative live database. Reservation checks and budget updates occur under BEGIN IMMEDIATE before transport. Settled and unreconciled rows consume the authorization. Existing duplicate IDs make the candidate index creation fail; evidence should be retained and reconciled offline.

Independent databases do not share authorization state. A deployment issuing tickets across databases must reserve once in a shared durable authority or bind each ticket to a single immutable store identity and route all consumers there. Do not copy an active store to run live work. Restore and reconciliation must retain consumed ticket state. This candidate does not claim uniqueness across separate database files.

## AI-B01 and AI-B03 follow-up design

Keep a consumed authorization record independent of any monetary refund. Reservation holds a conservative cap; receipt settlement records reported counts, nullable cache hit/miss, tariff ID, currency, estimated micros and reconciliation status. The estimate is not provider-billed micros. The latter remains null until linked to provider evidence. For unknown outcomes keep the full hold. Release a confirmed unused amount with a conditional single transition under a transaction. A release event never deletes the authorization or modifies its consumed state. Validate cache split against input totals and preserve null when unavailable; never infer a zero on missing fields. Reconciliation must be idempotent and versioned. No shared migration is proposed in this PR.

AI-01 billing evidence remains pending. AI-02 PNG and final request require separate approval.
