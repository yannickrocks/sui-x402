# @sui-x402/payer-sui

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
