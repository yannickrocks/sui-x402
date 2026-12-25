# @sui-x402/hono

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
