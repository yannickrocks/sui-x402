# @sui-x402/express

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
