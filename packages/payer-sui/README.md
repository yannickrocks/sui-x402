# @sui-x402/payer-sui

The agent/client side of [x402 v2](https://github.com/x402-foundation/x402) on Sui:
a `fetch` that pays. On a `402 Payment Required` it picks an offer from the
server's `accepts[]`, builds and signs a Sui payment transaction, and replays the
request with the `PAYMENT-SIGNATURE` header.

This is the money path. Everything that decides what leaves the wallet — coin
selection, gas budget, expiry, the pre-sign self-check — lives here, in atomic
units, with the asset matched by full struct tag. Chain access is gRPC only
(`SuiGrpcClient`); public JSON-RPC was retired in July 2026.

## Install

```sh
pnpm add @sui-x402/payer-sui @mysten/sui
```

## Example

```ts
import { SuiGrpcClient } from "@mysten/sui/grpc";
import { SuiX402Payer, ed25519SignerFromEnv } from "@sui-x402/payer-sui";

const client = new SuiGrpcClient({
  network: "testnet",
  baseUrl: "https://fullnode.testnet.sui.io:443",
});
const payer = new SuiX402Payer({ client, signer: ed25519SignerFromEnv() }); // reads PAYER_SECRET_KEY

// A paid route, e.g. one of the example sellers in this repo (testnet).
const { response, receipt } = await payer.fetchWithReceipt(
  "https://api.example/paid/quote"
);

console.log(await response.json());
console.log(receipt?.digest, receipt?.amount); // settlement digest, atomic units received by payTo
```

`payer.fetch(input, init)` is the same call without the receipt, and is a drop-in
for `globalThis.fetch` for the request shapes x402 covers.

### Guardrails

`SuiX402Payer` pays the first offer that passes selection. Cap what it may spend
before it ever touches a coin:

```ts
const USDC =
  "0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC";
const capped = new SuiX402Payer({
  client,
  signer: ed25519SignerFromEnv(),
  select: { assets: [USDC], maxAmount: { [USDC]: 50_000n } }, // never pay over 0.05 USDC
});
```

## Check a seller

`sui-x402-check` pays a seller on `sui:testnet` and reports what happens when a
payment is sent again. It works against x402 v2 sellers on Sui. It cannot yet
read a `402` that also offers a network other than Sui.

```sh
export PAYER_SECRET_KEY=suiprivkey... # a testnet wallet with USDC and SUI
npx -p @sui-x402/payer-sui sui-x402-check https://seller.example/paid/quote \
  --other-url https://seller.example/paid/other --yes
```

Without `--yes` it prints the asset, the price, the number of payments and the
most it can spend, then stops. It needs no key for that.

| Option                        | Meaning                                                                    |
| ----------------------------- | -------------------------------------------------------------------------- |
| `--other-url <url>`           | A second paid page on the same origin, with the same price and payee.      |
| `--max-amount <atomic units>` | Refuse a higher price. Applies to each payment. Default `10000`.           |
| `--yes`                       | Pay and run the checks.                                                    |

Without `--other-url`, or when its terms differ, `other page` is `NOT CHECKED`.
It makes two payments and runs four checks:

| Check             | Passes when                                                              |
| ----------------- | ------------------------------------------------------------------------ |
| `resend`          | The buyer sends the same payment again and gets the same answer.         |
| `copied payment`  | A copy without the buyer's ID, and one with a new ID, are both refused.  |
| `other page`      | The same payment is refused on `--other-url`, with and without the ID.   |
| `twice at once`   | A second payment, sent twice together without the ID, is delivered once. |

Content counts as delivered on a `2xx`, or on a redirect that reports a
successful settlement. A refusal is `400`, `402`, `403` or `409`. Any other
error, such as `404`, `429` or `503`, or no answer at all, fails the check,
because it does not show that the seller said no. Resending a payment never
charges twice: the chain runs a signed transaction only once.

`twice at once` is `NOT CHECKED`, and only one payment is made, when the seller
requires a payment ID.

The exit code is `0` when no check failed, `1` when one failed, and `2` when the
checks did not run. `NOT CHECKED` does not change the exit code: a run that
passes with `NOT CHECKED` lines is incomplete, so read the summary line.

The command sends `GET` requests only, and never pays a mainnet offer.
Set `SUI_GRPC_URL` to use another testnet node.

## API

Everything exported from the package entry point.

| Export                         | Kind      | What it does                                                                                                                                                               |
| ------------------------------ | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SuiX402Payer`                 | class     | The paying `fetch`. `fetch(input, init)` → `Response`; `fetchWithReceipt(input, init)` → `{ response, receipt }`.                                                          |
| `SuiX402PayerOptions`          | type      | `client`, `signer`, and the optional `select`, `fetch`, `now`, `sleep`, `gasHeadroomPercent`, `maxGasBudget`, `chainIdentifiers`.                                          |
| `PaymentReceipt`               | type      | What the seller reported in `PAYMENT-RESPONSE`: `digest`, `payer`, `amount`, `network`, the `accepted` offer, and the raw `settle` response.                               |
| `PaymentRejectedError`         | class     | The seller answered 402 to a paid request and the payer will not pay again. Carries `reason`, `retryHint` and the `response`.                                              |
| `selectRequirement`            | function  | `(accepts, options?)` → the first offer in server order matching scheme, network, asset and cap. Returns it by reference, unmodified.                                      |
| `SelectOptions`                | type      | `networks`, `assets` (struct tags), `maxAmount` (atomic-unit `bigint` per struct tag).                                                                                     |
| `NoAcceptableRequirementError` | class     | No offer passed. `rejected` lists each offer's index and `RejectReason`.                                                                                                   |
| `RejectReason`                 | type      | `"unsupported_scheme" \| "unsupported_network" \| "unsupported_asset" \| "amount_over_cap"`.                                                                               |
| `RejectedRequirement`          | type      | One rejection: `{ index, reason, requirement }`.                                                                                                                           |
| `DEFAULT_NETWORKS`             | const     | `["sui:testnet"]`. Mainnet is never implicit.                                                                                                                              |
| `buildPaymentTransaction`      | function  | Builds, simulates, sizes gas for and self-checks one payment transaction. Returns `BuiltPayment`; never signs.                                                             |
| `BuildPaymentOptions`          | type      | `client`, `sender`, `requirements`, plus `gasHeadroomPercent`, `maxGasBudget`, `chainIdentifiers`.                                                                         |
| `BuiltPayment`                 | type      | `bytes`, `digest`, `sender`, `payTo`, `asset`, `amount` (bigint), `gasPrice`, `gasBudget`, `gasCoin`, `expiresAfterEpoch`.                                                 |
| `PaymentClient`                | interface | The slice of `SuiGrpcClient` the payer needs: `listCoins`, `getReferenceGasPrice`, `getChainIdentifier`, `simulateTransaction`. `SuiGrpcClient` satisfies it structurally. |
| `PaymentBuildError`            | class     | Build refused before signing. `reason` is a `PaymentBuildReason`.                                                                                                          |
| `PaymentBuildReason`           | type      | `"network_mismatch" \| "simulation_failed" \| "gas_budget_exceeded" \| "self_check_failed"`.                                                                               |
| `computeGasBudget`             | function  | `(gasUsed, gasPrice, headroomPercent)` → budget in MIST, using the Sui SDK's formula.                                                                                      |
| `receivedBy`                   | function  | `(balanceChanges, payTo, asset)` → atomic units credited, or `null` when nothing matched. The pre-sign self-check.                                                         |
| `DEFAULT_GAS_HEADROOM_PERCENT` | const     | `20`.                                                                                                                                                                      |
| `DEFAULT_MAX_GAS_BUDGET`       | const     | `1_000_000_000n` MIST (1 SUI). Above this the build fails as a gas spike.                                                                                                  |
| `discoverCoins`                | function  | `(client, owner, asset)` → every `Coin<asset>` object the owner holds, paged.                                                                                              |
| `selectCoins`                  | function  | `(coins, amount, asset)` → largest-first `CoinSelection` covering `amount`.                                                                                                |
| `CoinSelection`                | type      | `{ primary, merge, total }` — `merge` is merged into `primary` before the split.                                                                                           |
| `InsufficientBalanceError`     | class     | Not enough of `asset` before anything is signed. Carries `asset`, `required`, `available`.                                                                                 |
| `MAX_INPUT_COINS`              | const     | `128` coin objects per payment transaction.                                                                                                                                |
| `CoinRef`                      | type      | `{ objectId, version, digest }`.                                                                                                                                           |
| `OwnedCoin`                    | type      | `CoinRef` plus the full object `type` and an atomic-unit `balance` string.                                                                                                 |
| `CoinSource`                   | interface | The `listCoins` slice of the client used by coin discovery.                                                                                                                |
| `PayerSigner`                  | interface | `address()` and `signTransaction(bytes)` → base64 signature. The seam for zkLogin, multisig and hardware signers.                                                          |
| `KeypairSigner`                | class     | Adapts any `@mysten/sui` `Signer` to `PayerSigner`.                                                                                                                        |
| `ed25519Signer`                | function  | `PayerSigner` from a bech32 `suiprivkey…` string.                                                                                                                          |
| `ed25519SignerFromEnv`         | function  | `PayerSigner` from `env[name]`, default `PAYER_SECRET_KEY`.                                                                                                                |
| `ENV_PAYER_SECRET_KEY`         | const     | `"PAYER_SECRET_KEY"`.                                                                                                                                                      |
| `SignerConfigError`            | class     | The key is missing, not bech32, or not Ed25519. Never quotes the key material.                                                                                             |

## Notes

**Testnet by default.** `selectRequirement` accepts `sui:testnet` only unless you
pass `networks` explicitly. Paying on mainnet is an opt-in the SDK will never make
for you.

**Retries.** At most one extra payment per `fetch` call, and only when the
seller says the terms drifted (`invalid_payment_requirements` or
`network_mismatch`: re-selected from the new terms) or the transaction went stale
(such as `invalid_exact_sui_payload_simulation_failed`: rebuilt with a fresh
nonce). Before either, the payer reads the first payment's
gas coin twice, 1.5 s apart: it must still be at the version that was signed,
which proves that payment never executed (a transaction lookup cannot — full
nodes answer "not found" for pruned history too). A moved coin or a failed
lookup ends the call with `PaymentRejectedError`. A facilitator outage
(502/503/504, or a 402 whose reason has the `facilitator` hint) resends the _same_ signed
payload after `Retry-After` (default 1 s then 3 s, at most twice); the
facilitator dedupes by digest, so that can never pay twice. Every other answer
is returned to you as-is. `fetchWithReceipt` also returns `sent` — the digest
and offer of the payment that went out — so a paid-but-rejected request is
never mistaken for one that was never paid.

**Payment ID.** When the seller's `402` declares the x402 `payment-identifier`
extension, each signed payment carries a new random ID in the header, outside
the transaction. A seller can use it to return a saved answer to a resent
payment. Treat the `PAYMENT-SIGNATURE` header as a secret: whoever has it can
collect that answer.

**Chain identity.** The payer refuses to build unless the chain its client is
connected to (`getChainIdentifier`) is the one the offer's `network` names.
Only `sui:testnet` is pinned (`CHAIN_IDENTIFIERS`); to pay on any other network
pass its genesis checkpoint digest in `chainIdentifiers` — a deliberate human
step. Verify the value against two independent sources first; the
[status page](../../docs/status.md#mainnet) walks through it.

**Expiry.** Every payment carries a `ValidDuring` expiration bound to the next
epoch, the chain identifier and a random nonce: an unsettled payment dies with
the epoch, and a rebuilt one is a new transaction rather than a replay. Sui does
not support timestamp-based expiry yet (the node rejects it), so
`maxTimeoutSeconds` is only a local deadline — a payment whose window closed
before it could be sent is rebuilt once.

**120 KB transaction cap.** The payload is validated against `@sui-x402/core`'s
schema before the header is sent, so a transaction whose base64 exceeds
`MAX_TRANSACTION_BASE64_CHARS` (120,000 chars, the reference facilitator's limit)
fails locally instead of being rejected as a malformed header.

**Live e2e.** `test/e2e.test.ts` pays 0.01 testnet USDC to a live seller. It
skips unless `E2E`, `PAYER_SECRET_KEY` and `X402_RESOURCE_URL` are all set.
Point `X402_RESOURCE_URL` at any seller advertising the fixture's terms (for
example the hono example server); `SUI_GRPC_URL` overrides the default full
node. See `.env.example` and `docs/status.md`; vitest does not load `.env` on
its own.
