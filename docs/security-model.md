# Security model

## Trust boundaries

```mermaid
flowchart LR
  subgraph payer["payer's trust domain"]
    K[("key")] --> P["payer-sui"]
  end
  subgraph seller["seller's domain"]
    S["middleware"]
    Hd["your handler"]
  end
  subgraph fac["facilitator (no keys, no funds)"]
    F["verify · settle"]
  end
  X[("Sui")]
  P -- "signed tx<br/>amount · payee · asset fixed by signature" --> S
  S -- "same bytes" --> F
  F -- "same bytes" --> X
  F -. "settled" .-> S
  S -. "only then" .-> Hd
```

| Party       | Holds                  | Can do                                   | Cannot do                                         |
| ----------- | ---------------------- | ---------------------------------------- | ------------------------------------------------- |
| Payer       | its own key, its coins | choose which offers to pay, cap spend    | be made to pay more than it signed                |
| Seller      | nothing of the payer's | advertise terms, relay, withhold content | alter the payment, settle without the facilitator |
| Facilitator | no keys, no funds      | dry-run, broadcast, dedupe               | redirect funds, change the amount                 |
| Sui         | the ledger             | execute once                             | execute a transaction twice                       |

The signed transaction is the security object. Its amount, recipient and asset
are fixed by the signature; its chain and epoch are fixed by the expiration; its
digest is fixed by its bytes.

## What the payer defends against

**A seller that lies about the terms.** Selection rules (`networks`, `assets`,
`maxAmount`) are applied before anything is built; anything outside them is
rejected with a reason list. `sui:mainnet` is never implicit.

**A client pointed at the wrong chain.** The node's genesis checkpoint digest
must match the offer's network; otherwise `network_mismatch`, before any coin
is read for spending. On mainnet this guard is only as good as the RPC it
asks: a hostile or misconfigured endpoint can answer with any digest it
likes, so the facilitator's `SUI_MAINNET_RPC` must list only endpoints the
operator controls or independently trusts, mainnet must run as a separate
facilitator deployment from testnet — its own URL, secrets and logs — and
rollout is canary-first, from a wallet holding only the canary budget, so a
wrong-chain failure costs that budget and nothing more. Checklist in the
[facilitator runbook, "Mainnet"](facilitator-runbook.md#mainnet).

**A mis-built transaction.** The payer simulates before signing and checks that
the simulated balance change credits the payee with at least the amount;
the facilitator then requires exactly the amount. Gas is sized from that simulation with
headroom and capped (`maxGasBudget`, default 1 SUI); the gas coins simulated
are the gas coins signed, so the estimate is the real cost.

**Being made to pay twice.** The facilitator deduplicates by digest, so
resending the same bytes is safe. Signing different bytes is not, so a second
payment is issued at most once per call, only on a reason code that means the
first was refused, and only after the first payment's gas coin is read twice
at its signed version — a transaction that executed, successfully or not,
moves its gas coin. "Transaction not found" is never treated as proof: full
nodes answer that for pruned history too.

**A hostile or buggy `402` after payment.** An unreadable `PAYMENT-REQUIRED`
on the retry, an oversized body (capped at 256 KiB), or a settlement naming a
foreign digest never lose the paid response: the caller gets the `Response`
and `sent`, and a `receipt` only when it is consistent.

**Key leakage.** Keys are read from the environment; error messages never
include the input; the signed payload is never logged by the SDK.

## What the seller defends against

**Serving unpaid.** In strict mode the handler cannot run before `/settle`
succeeds. Every facilitator failure mode — unreachable, timeout, 5xx,
unparseable body — is a `503` with `Retry-After`, never a pass-through.

**Tampering accusations.** The payload is relayed as the raw parsed JSON the
payer sent, not a schema-normalised copy, so the facilitator judges exactly
the bytes the payer signed.

**Configuration drift.** `createSeller` validates address, amount, asset,
network, URL and timeouts at startup; `assertFacilitatorSupports()` confirms
the facilitator serves the configured network before the first request.

**Copied payments.** A settled transaction and its signature are public.
Saved answers (`savedAnswers()` for Hono and Express, `withSavedAnswers()` for
Next.js) are therefore returned only to a
request that also carries the buyer's `payment-identifier`, which never goes on
chain, for the same method, URL and body. Only a hash of that ID is stored.
Unpaid requests cannot push out saved answers. While the store is full of
running or unresolved payments, new payments with an ID are refused with a
`503` before any money moves.

**Reruns (opt-in).** With `shouldRerunFailedHandler`, a resend that matches the
ID, method, URL and body of a payment whose handler failed runs the handler
without asking the facilitator again. The mark that skips `/verify` and `/settle`
is passed in memory between the two middlewares, never by a header, query or
body, and only a paywall with the same payee, amount, coin and network accepts
it. A payment gets at most 3 handler runs within `ttlMs` of the first failure.

**Oversized headers.** The middleware validates base64, size (256 KiB header,
120 KB transaction) and schema before anything is forwarded.

## What the facilitator does (and why it is reused)

Structure check (including `accepted` = `paymentRequirements`), signature
check with signer = sender, replay check by digest on chain, dry-run, balance change = amount, then broadcast and wait for finality; a digest is never charged twice, including after a restart. These are the parts where a
bug loses money, which is why this repo vendors the reference implementation
at a pinned commit instead of rewriting it, and ships only its deployment.

Reusing it is not the same as assuming it is correct. A review of the first pinned commit (`37bb8f7`) found ten
confirmed defects, two critical, reported as
[sui-x402-facilitator#3](https://github.com/DrVelvetFog/sui-x402-facilitator/issues/3)
and closed upstream in September 2026 as fixed or disabled. The pin has since moved to `5062bb1`, whose changes were reviewed by reading the
code. That review accepts it for testnet: run one instance and leave `ENOKI_KEY`
unset, because the gas station is capped rather than fixed. A mainnet
facilitator stays on hold until its own security review. On testnet the exposure is play money; anyone pointing
this at real funds should read that issue first.

## Residual risks

- **Replica skew.** The two gas-coin reads that gate a second payment could both
  hit a lagging replica of a load-balanced node. The single-rebuild budget and
  the reason-code gate bound the damage to one extra payment.
- **Fast mode.** Coins can be spent between verify and settle. Content already
  served is then unpaid, and a dishonest payer can repeat this for free. Strict mode is the default
  and the recommendation. Facilitators older than `7b37727` also accept a payment
  at `/verify` when its coins are already spent.
- **Epoch window.** On-chain expiry is the next epoch (24–48 h on testnet), not
  `maxTimeoutSeconds`; the network does not support timestamp expiry yet.
- **Unexercised paths.** Rebuilds, normal fast payments and fragmented wallets are
  covered by unit tests against mocked gRPC, not by live runs.
- **Settlement is attributed by the facilitator, not proved to the seller.**
  The seller checks the settlement it gets back against its own offer — the
  network must match and the amount must be at least what was asked — but
  `SettleResponse` carries no `payTo`, so a facilitator that credited a
  different payee for the same transaction bytes cannot be caught from here.
  Upstream issue #3 finding A was exactly that case; it is fixed at the current pin,
  which keys a settlement on its terms as well as its digest. The seller-side check is
  defence in depth, not a substitute for the facilitator binding a settlement
  to the requirements it was given.
- **A trusted RPC endpoint is part of the trust base.** Verification believes
  whatever a node answers — dry-run results, balance changes, digest lookups —
  so a hostile or wrong endpoint can validate a payment that should fail. Use
  endpoints you control or independently trust, and verify them
  ([D16](decisions.md), `deploy/verify-rpc-endpoints.mjs`).

Reporting: open an issue on the repository. Do not include signed payloads or
keys in reports.
