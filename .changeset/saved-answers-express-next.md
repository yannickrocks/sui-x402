---
"@sui-x402/core": minor
"@sui-x402/hono": minor
"@sui-x402/express": minor
"@sui-x402/next": minor
---

Gives a buyer who resends a payment the answer they already paid for:
`savedAnswers()` in `@sui-x402/express` and `withSavedAnswers()` in
`@sui-x402/next`. Both work in front of this library's paywall in strict mode and
in front of the official x402 one.

All three, including `savedAnswers()` in `@sui-x402/hono`, answer `413` to a
request with a payment ID and a body over `maxBodyBytes` (1 MiB by default),
before the payment is taken. Hono had no size limit before. Raise it if your paid
routes accept larger requests: an answer already saved for a larger request can
otherwise not be collected again.
