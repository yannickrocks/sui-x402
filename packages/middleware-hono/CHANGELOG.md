# @sui-x402/hono

## 0.7.1

### Patch Changes

- 900bba7: The README now describes the fast mode risk with the facilitator at upstream
  `7b37727`, which refuses already spent coins at `/verify`. No code changes.

## 0.7.0

### Minor Changes

- 559320c: Adds `shouldRerunFailedHandler` to saved answers. With it on, a buyer whose
  handler threw or answered 5xx after a strict-mode settlement gets the answer by
  resending the payment, without paying again. At most 3 runs per payment, within
  `ttlMs` of the first failed one. Off by default: a handler with side effects then
  runs more than once. `PaymentRecord` has a new `rerun` field that a custom
  `SavedAnswerStore` must keep.
  
  A payment whose handler threw or never answered behind an official `@x402`
  paywall, which settles after the handler, now stays on the unresolved list for
  `ttlMs` instead of until the seller deletes it. Such requests cost the sender
  nothing and could fill the store.

### Patch Changes

- Updated dependencies [559320c]
  - @sui-x402/core@0.7.0

## 0.6.0

### Minor Changes

- 2597e6a: Gives a buyer who resends a payment the answer they already paid for:
  `savedAnswers()` in `@sui-x402/express` and `withSavedAnswers()` in
  `@sui-x402/next`. Both work in front of this library's paywall in strict mode and
  in front of the official x402 one.
  
  All three, including `savedAnswers()` in `@sui-x402/hono`, answer `413` to a
  request with a payment ID and a body over `maxBodyBytes` (1 MiB by default),
  before the payment is taken. Hono had no size limit before. Raise it if your paid
  routes accept larger requests: an answer already saved for a larger request can
  otherwise not be collected again.

### Patch Changes

- Updated dependencies [2597e6a]
  - @sui-x402/core@0.6.0

## 0.4.0

### Minor Changes

- 90bafdd: Supports the facilitator at upstream `05e076c`. Older facilitators keep working.
  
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

### Patch Changes

- Updated dependencies [90bafdd]
  - @sui-x402/core@0.4.0

## 0.3.0

### Minor Changes

- 95d45a5: `savedAnswers()` in `@sui-x402/hono` returns the saved answer when a buyer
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

### Patch Changes

- Updated dependencies [95d45a5]
  - @sui-x402/core@0.3.0

## 0.2.1

### Patch Changes

- cf51416: When the facilitator answers a settle with `settlement_pending` and a transaction
  digest, the seller now asks once more with the identical request. In strict
  mode it delivers only if that second answer is a success that matches the offer:
  one that is still pending, is `duplicate_settlement`, or fails without a digest
  does not deliver. Fast mode has already served the content, so there the retry
  only changes what `onSettled` and `onSettleFailure` report.
  
  A resent payment that `/verify` refuses as
  `invalid_exact_sui_payload_already_executed` now goes to `/settle`, as
  `invalid_transaction_state` already did, and is delivered only if `/settle`
  confirms it.
- Updated dependencies [cf51416]
  - @sui-x402/core@0.2.1

## 0.2.0

### Patch Changes

- 89b7970: Update runtime dependencies: `@mysten/sui` to ^2.38.0 (payer-sui, which also drops its unused `zod` dependency) and `hono` to ^4.13.28 (hono middleware). The express middleware's `express` peer range now also accepts Express 5 (`^4.21.0 || ^5.0.0`); its tests run against Express 5.
- Updated dependencies [96d0b39]
- Updated dependencies [89b7970]
  - @sui-x402/core@0.2.0

## 0.1.0

### Minor Changes

- 732cfd8: Initial testnet release of the x402 v2 SDK suite for Sui: core schemas and
  header codec, the seller core with strict/fast settlement, the paying `fetch`
  for agents (`@sui-x402/payer-sui`), and Hono, Express and Next.js adapters
  certified by one shared conformance suite.

### Patch Changes

- Updated dependencies [732cfd8]
  - @sui-x402/core@0.1.0
