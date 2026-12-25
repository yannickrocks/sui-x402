---
"@sui-x402/core": patch
"@sui-x402/hono": patch
"@sui-x402/express": minor
"@sui-x402/next": minor
---

Gives a buyer who resends a payment the answer they already paid for:
`savedAnswers()` in `@sui-x402/express` and `withSavedAnswers()` in
`@sui-x402/next`. Both work in front of this library's paywall in strict mode and
in front of the official x402 one.
