# Decisions

The design decisions that shaped the code, in the order they were made. Each
names the alternative that was rejected and why.

**D1 · The facilitator is a pinned git submodule, not a copy.**
`deploy/facilitator/upstream` tracks the reference implementation at an exact
commit. Upgrades are explicit (`git submodule update`), the provenance is
visible, and nothing in it is modified. A copied tree would drift silently.

**D2 · Wire schemas carry no defaults; core has no chain dependency.**
Zod defaults made parsed input differ from what was sent and broke type
parity. Core validates shape only and stays zod-only; normalising addresses
and struct tags is a comparison concern for payer and middleware, which have
the chain SDK.

**D3 · One payer package, `@sui-x402/payer-sui`.**
A chain-agnostic payer has nothing to do: the Sui `exact` scheme is a signed
Sui transaction. All transaction construction sits behind one module so the
eventual gasless path (Sui Address Balances) is a drop-in replacement.

**D4 · Explicit coin selection instead of the SDK's `coinWithBalance` intent.**
The intent resolves coins inside `Transaction.build({ client })`, hiding the
selection and requiring a live client at build time. `discoverCoins` and
`selectCoins` are pure over a one-method interface the real client satisfies,
and the transaction is built offline from resolved object references.

**D5 · Gas is estimated with real coins and the payer self-checks.**
One simulation with the actual gas coins sizes the budget (SDK formula plus
20 % headroom, capped at 1 SUI by default). The same simulation's balance
changes are checked with the facilitator's own rule, so a construction bug
fails locally instead of as a facilitator rejection of a signed transaction.

**D6 · Every payment is bound to the next epoch; `maxTimeoutSeconds` is local.**
Sui rejects timestamp-based expiry today (verified by live simulation). The
payer stamps `ValidDuring { maxEpoch: current + 1, chain, nonce }` on every
build. The nonce makes a rebuilt payment a distinct transaction. A seller's
`maxTimeoutSeconds: 0` therefore no longer yields a forever-valid payment.

**D7 · Second payments are gated by reason code and proven safe on chain.**
Review found a double-payment path: a late facilitator-side error plus a
closed local window made the payer sign a second transaction. Now a repeat
`402` is re-paid only when its reason says the terms changed or the transaction
went stale (`retryHint` `refetch_terms` or `rebuild_tx`), and only after the first payment's gas coin is
read twice, 1.5 s apart, at the version that was signed. Any execution moves
the gas coin, so an unmoved coin is proof of non-execution. Transaction
lookups are not used for this: full nodes answer "not found" for pruned
history. Facilitator outages resend the identical payload instead, which the
facilitator deduplicates by digest.

**D8 · Spend caps are binding.**
Once any `maxAmount` cap is configured, an asset without a cap is rejected
rather than payable without limit.

**D9 · Chain identity is pinned per network; mainnet on purpose is not.**
Nothing in an offer ties `network` to the node a client reaches. The payer
compares the node's genesis checkpoint digest with a pinned table before
touching a coin. Only testnet is pinned; the mainnet digest is supplied by the
integrator, never hardcoded from memory.

**D10 · One gas set, simulated and signed.**
Estimating gas on a subset of the coins that are later signed understated the
budget on fragmented wallets (gas smashing refunds storage for every extra
coin). The coins covering the amount plus up to `maxGasBudget` are both
simulated and signed, so the estimate is the real cost.

**D11 · The seller core lives in `@sui-x402/core`; adapters only translate.**
`createSeller` makes every seller decision and returns a `SellerDecision`;
the Hono, Express and Next adapters map it onto their request and response
types in under 60 lines each. One conformance suite runs against all three
and against core itself. `decodeHeaderVerbatim` lets the seller relay the
payer's payload as the raw parsed JSON, never a schema-normalised copy.

**D12 · Fast mode is fire-and-forget everywhere, reported through hooks.**
Adapters had diverged (two awaited the settle, one could not), which also
made fast mode no faster than strict. Every adapter now returns the response
as soon as verification passes and reports settlement only through
`onSettled` / `onSettleFailure`. Express settles on `finish` or `close`, so a
client that aborts mid-body is still settled.

**D13 · A payment `/verify` calls executed falls through to `/settle`.**
The facilitator's `/verify` rejects an already-executed payment with
`invalid_exact_sui_payload_already_executed` (older versions:
`invalid_transaction_state`). Only `/settle` can still confirm it, for a payment
it had answered `settlement_pending`; every other repeat is
`duplicate_settlement`. Without the fallthrough, a payer whose settlement
landed late could never redeem a payment it had made. The seller now settles on those two codes and
fulfils only on `success: true`; `duplicate_settlement` is not proof of payment.

**D14 · Withdrawn: sponsored payments through the facilitator's gas station.**
An unreleased `gasless` payer option let the facilitator's Enoki gas station
pay the gas. The reference facilitator then declined to settle sponsored
payments
([sui-x402-facilitator#4](https://github.com/DrVelvetFog/sui-x402-facilitator/issues/4)),
so the option could never complete a payment there, and extending the
facilitator is ruled out by the reuse rule (hard rule 1). It was removed in
December 2026 before any release. Sui's own gas-free stablecoin transfers need
no sponsor and are a separate matter (D3).

**D15 · No repo-wide `sui:mainnet` pin; integrators verify the digest themselves.**
The genesis checkpoint digest in `CHAIN_IDENTIFIERS` is the payer's only
defence against a client pointed at the wrong chain, and a wrong value is
strictly worse than none — it silently disables the check. Publishing a
mainnet pin would make its correctness a permanent obligation of these
packages for every downstream consumer. Instead the packages pin nothing
beyond `sui:testnet`; each integrator verifies the mainnet digest against
two independent sources and passes it via `chainIdentifiers`
([status.md, "Mainnet"](status.md#mainnet)). The rejected alternative — a
maintainer-verified repo-wide pin — remains open if integrator demand
justifies taking on that obligation.

**D16 · A mainnet failover RPC needs a header-injecting proxy, or your own
node — unless the provider accepts the key in the URL.** The facilitator builds
its client from a base URL alone and speaks gRPC-Web rather than native gRPC,
and those two facts together disqualify most Sui endpoints: free public ones
tend to reject gRPC-Web outright, and the commercial ones document an
`x-token` header the facilitator has no way to send. The workable options are
therefore a self-hosted fullnode (gRPC-Web, no auth), a provider that also
accepts its key as a URL path segment, or a keyed provider behind a proxy that
supplies the header — gRPC-Web is ordinary HTTP POST, so a stock reverse proxy
carries it intact, which is what `deploy/rpc-proxy/` does.

Chainstack turned out to accept both: measured against the pinned
`@mysten/sui`, `https://<host>/<key>` authenticates, returns the mainnet chain
id, and works through `SuiGrpcClient` itself, while an unauthenticated request
gets `401 / grpc-status 16`. So the deployed configuration points the
facilitator straight at it and `deploy/rpc-proxy/` stays unused — kept because
it is still the answer for the header-only providers, and because switching to
one should not mean rediscovering this. A key in the URL is safe from the logs
that matter here: failover is logged by endpoint index, not URL, and transport
errors carry only the host. The cost is that this remains the _failover_
endpoint and
`deploy/verify-rpc-endpoints.mjs` exists because a broken failover is
otherwise invisible until the primary fails. The cleaner fix — per-endpoint
headers upstream — has been raised with the facilitator and would retire the
proxy.

The money path (`packages/payer-sui`) went through two structured internal
reviews (correctness, security, protocol conformance) and the seller side
through one. Seventeen findings were raised; every one was fixed or are listed as known limitations in
[status.md](status.md). Two were confirmed against the live network before
fixing: timestamp expiry is unsupported, and "transaction not found" is not
proof of non-execution.

**D17 · A resent payment gets its saved answer only with the buyer's private ID.**
Keying saved answers by payment alone was rejected: a settled transaction and
its signature are public on Sui, so anyone could rebuild the header and collect
the content. The x402 `payment-identifier` extension adds a random ID that never
goes on chain, and both must match, along with the method, URL and body. The
layer sits in front of the paywall and never verifies or settles. When it cannot
tell whether a buyer was charged it keeps a record for the seller instead of
guessing. It relies on `PAYMENT-RESPONSE` to know that a settlement was
attempted, so the seller now sends that header on failed settlements too. Only
those records are permanent; others expire, or anyone could fill the store with
payments that were never settled.

**D18 · A handler that failed after settlement may run again, if the seller opts in.**
Strict mode settles first, so a failed handler leaves a buyer who paid without
content. `shouldRerunFailedHandler` lets the same payment and ID run it again,
without a second `/verify` or `/settle`: the seller's own middleware remembers
that it settled, and under which terms. It is off by default because a handler
with side effects then does them more than once. Runs are limited to 3 within
`ttlMs` of the first failure, so a handler that always fails cannot be called for
free forever. Settling after the handler was the alternative, and is what the
official paywalls do; strict mode exists to avoid serving before the money has
moved. Risks: the store's `started` claim is the only thing that keeps two
instances from running at once, and a store that drops the `rerun` field never
reruns. Ambiguity: a 4xx is read as a deliberate answer.

## Evidence

- Wire schemas are derived from captured live facilitator responses
  (`packages/core/fixtures`), and a test pins the reason-code enum to the
  vendored facilitator's source.
- The header codec produces bytes identical to the live facilitator's.
- Ten testnet settlements (as of 2026-08-24) verified on chain with exact balance changes,
  the expiration as built, and the pinned chain identifier.
