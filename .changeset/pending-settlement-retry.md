---
"@sui-x402/core": patch
"@sui-x402/hono": patch
"@sui-x402/express": patch
"@sui-x402/next": patch
---

When the facilitator answers a settle with `settlement_pending` and a transaction
digest, the seller now asks once more with the identical request. In strict
mode it delivers only if that second answer is a success that matches the offer:
one that is still pending, is `duplicate_settlement`, or fails without a digest
does not deliver. Fast mode has already served the content, so there the retry
only changes what `onSettled` and `onSettleFailure` report.

A resent payment that `/verify` refuses as
`invalid_exact_sui_payload_already_executed` now goes to `/settle`, as
`invalid_transaction_state` already did, and is delivered only if `/settle`
confirms it.
