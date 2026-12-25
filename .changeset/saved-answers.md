---
"@sui-x402/core": minor
"@sui-x402/hono": minor
"@sui-x402/express": patch
"@sui-x402/next": patch
"@sui-x402/payer-sui": minor
---

`savedAnswers()` in `@sui-x402/hono` returns the saved answer when a buyer
resends a payment, for example after a dropped connection, without running the
handler again. It works in front of `x402()` in strict mode and of
`@x402/hono`. The answer is only returned to a request that carries the buyer's
private `payment-identifier`; `@sui-x402/payer-sui` now sends one when the seller
supports it. The shared logic is `createSavedAnswers` in `@sui-x402/core`.

In strict mode the sellers now send `PAYMENT-RESPONSE` with `success: false` and
the reason on the `402` or `503` that follows a failed settlement. `x402()` in
`@sui-x402/hono` also keeps `PAYMENT-RESPONSE` when the handler returns its own
`Response`; it was dropped before. A pending settlement whose
retry answers that the payment was already used is now reported as
`settlement_pending`.
