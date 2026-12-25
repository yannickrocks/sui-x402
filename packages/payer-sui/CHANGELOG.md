# @sui-x402/payer-sui

## 0.7.0

### Patch Changes

- Updated dependencies [559320c]
  - @sui-x402/core@0.7.0

## 0.6.0

### Patch Changes

- Updated dependencies [2597e6a]
  - @sui-x402/core@0.6.0

## 0.5.0

### Minor Changes

- 1e10cc3: Adds the `sui-x402-check` command. It pays a seller on testnet and reports what
  happens when a payment is resent, copied, sent to another page or sent twice at
  once.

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

- Updated dependencies [cf51416]
  - @sui-x402/core@0.2.1

## 0.2.0

### Minor Changes

- 871a0a5: Conform to the updated Sui exact spec (x402-foundation/x402#3081):
  
  - Payments set `ValidDuring` with both `minEpoch` (current epoch) and `maxEpoch` (next epoch).
  - A seller's `extra.nonce` is added as a raw `Pure` input holding its decoded bytes; a non-string, empty or malformed nonce fails with the new `invalid_nonce` reason.

### Patch Changes

- 89b7970: Update runtime dependencies: `@mysten/sui` to ^2.38.0 (payer-sui, which also drops its unused `zod` dependency) and `hono` to ^4.13.28 (hono middleware). The express middleware's `express` peer range now also accepts Express 5 (`^4.21.0 || ^5.0.0`); its tests run against Express 5.
- Updated dependencies [96d0b39]
- Updated dependencies [89b7970]
  - @sui-x402/core@0.2.0

## 0.1.1

### Patch Changes

- Set `minEpoch` to the current epoch in every payment's `ValidDuring`
  expiration. Current versions of the reference facilitator refuse payments
  that leave it unset.

## 0.1.0

### Minor Changes

- 732cfd8: Initial testnet release of the x402 v2 SDK suite for Sui: core schemas and
  header codec, the seller core with strict/fast settlement, the paying `fetch`
  for agents (`@sui-x402/payer-sui`), and Hono, Express and Next.js adapters
  certified by one shared conformance suite.

### Patch Changes

- Updated dependencies [732cfd8]
  - @sui-x402/core@0.1.0
