---
"@sui-x402/core": minor
"@sui-x402/hono": minor
"@sui-x402/express": minor
"@sui-x402/next": minor
---

Adds `shouldRerunFailedHandler` to saved answers. With it on, a buyer whose
handler threw or answered 5xx after a strict-mode settlement gets the answer by
resending the payment, without paying again. At most 3 runs per payment, within
`ttlMs` of the first failed one. Off by default: a handler with side effects then
runs more than once. `PaymentRecord` has a new `rerun` field that a custom
`SavedAnswerStore` must keep.

A payment whose handler threw or never answered behind an official `@x402`
paywall, which settles after the handler, now stays on the unresolved list for
`ttlMs` instead of until the seller deletes it. Such requests cost the sender
nothing and could fill the store.
