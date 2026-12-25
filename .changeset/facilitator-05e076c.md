---
"@sui-x402/core": minor
"@sui-x402/payer-sui": minor
"@sui-x402/hono": minor
"@sui-x402/express": minor
"@sui-x402/next": minor
---

Supports the facilitator at upstream `05e076c`. Older facilitators keep working.

`ReasonCode` now lists that version's codes, so `isReasonCode` returns `false`
for the codes it dropped, such as `invalid_transaction_state`. `retryHint` maps
both the old and the new codes, and `SuiX402Payer` rebuilds a stale payment on
the new ones.

When the facilitator answers that it could not check or broadcast a payment,
sellers now answer `503` with `Retry-After` and `kind: "outage"` instead of
`402`.

`savedAnswers()` now keeps a payment that ended in `transaction_failed` on the
unresolved list for a limited time instead of until the seller deletes it. The
chain refused such a payment, and a buyer could create many of them for free.
