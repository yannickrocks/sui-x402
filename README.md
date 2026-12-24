# sui-x402

**Per-request payments for APIs on Sui, built for agents.** A TypeScript SDK and
middleware suite for the [x402 v2](https://github.com/x402-foundation/x402)
protocol: make any HTTP endpoint payable in about ten lines, and give an agent a
`fetch` that pays for what it reads. Settlement runs through the open-source
reference facilitator, used unmodified and self-hosted, so nobody in this stack
ever holds your funds or keys.

> Status: **testnet, v0.1.0 on npm.** The live payment loop runs on
> every push to master; more than a dozen settlements on chain as of
> 2026-08-27 (see [Proof](#proof)). The gasless (sponsored) payer path is
> implemented and staged for the next release. Mainnet is gated behind
> explicit opt-ins, and a mainnet facilitator deployment is additionally on
> hold until the upstream security fixes are reviewed and pinned — see
> [status](docs/status.md#known-upstream-issues).

## The problem

Machines are becoming API consumers, and the way we charge for APIs does not fit
them. API keys and monthly subscriptions assume a human who signs up, enters a
card, and remembers to cancel. An agent that needs one answer from one endpoint,
once, has no good way to pay for it — and a seller has no good way to charge it
without onboarding friction that kills the use case.

x402 fixes the protocol half: an HTTP `402 Payment Required` that carries the
price, a signed on-chain payment attached to the retried request, and a
facilitator that verifies and settles it. It is governed by the Linux
Foundation's x402 Foundation and shipped by Stripe, AWS and Cloudflare for EVM
chains. Sui has an official `exact` scheme in the spec and a live reference
facilitator, but the developer tooling around it was either missing or
proprietary: no standards-track middleware or client library that speaks the
v2 wire format and works with any compliant facilitator.

## The solution

```mermaid
flowchart LR
  subgraph repo["this repo"]
    P["Agent<br/>@sui-x402/payer-sui"]
    S["Seller API<br/>@sui-x402/hono · express · next"]
    C["@sui-x402/core<br/>schemas · codec · seller core"]
  end
  F["Reference facilitator<br/>(upstream, unmodified, self-hosted)"]
  X[("Sui<br/>gRPC full node")]
  P -- "402 → signed tx" --> S
  S -- "/verify · /settle<br/>bytes untouched" --> F
  F -- "dry-run · broadcast" --> X
  P -. "list coins · simulate" .-> X
  S -.-> C
  P -.-> C
```

| Package | Role |
|---|---|
| [`@sui-x402/core`](packages/core) | Wire schemas derived from live facilitator fixtures, the header codec, reason codes, and the framework-agnostic seller core |
| [`@sui-x402/payer-sui`](packages/payer-sui) | The agent side: coin discovery, payment transaction construction, signing, and a `fetch` that pays |
| [`@sui-x402/hono`](packages/middleware-hono) · [`@sui-x402/express`](packages/middleware-express) · [`@sui-x402/next`](packages/middleware-next) | Seller adapters, each certified by one shared conformance suite |
| [`deploy/facilitator`](deploy/facilitator) | Dockerfile, Fly.io and Railway config, and a runbook for self-hosting the facilitator |

### Sell: one paid route

```ts
import { Hono } from "hono";
import { x402 } from "@sui-x402/hono";

const app = new Hono();
app.use("/paid/*", x402({
  payTo: "0xYOUR_SUI_ADDRESS",
  amount: "10000",                     // 0.01 USDC, atomic units
  asset: "0xa1ec…7e29::usdc::USDC",    // full coin type, testnet USDC
  network: "sui:testnet",
  facilitator: "https://your-facilitator.example",
}));
app.get("/paid/quote", (c) => c.json({ symbol: "SUI", quote: "1.00" }));
```

### Pay: a `fetch` that pays

```ts
import { SuiGrpcClient } from "@mysten/sui/grpc";
import { SuiX402Payer, ed25519SignerFromEnv } from "@sui-x402/payer-sui";

const client = new SuiGrpcClient({ network: "testnet", baseUrl: "https://fullnode.testnet.sui.io:443" });
const payer = new SuiX402Payer({ client, signer: ed25519SignerFromEnv() }); // PAYER_SECRET_KEY
const { response, receipt } = await payer.fetchWithReceipt("https://api.example/paid/quote");
```

Full walkthrough: [docs/quickstart.md](docs/quickstart.md).

## Why this design

- **Non-custodial by construction.** The payer signs a complete Sui transaction
  for exactly the advertised amount. The seller relays those bytes untouched;
  the facilitator dry-runs them and broadcasts them. No party can redirect or
  inflate a payment, and no party holds anyone's key.
- **The facilitator is reused, not rebuilt.** Replay protection, idempotent
  settlement and gRPC failover are the risky parts of a payment engine. Rather
  than reimplement them, this repo vendors the reference implementation as a
  pinned submodule and ships the deployment config. Weeks of money-path risk
  avoided, and contributions go upstream.
- **Settle before you serve.** Strict mode (the default) runs your handler only
  after settlement is final. A facilitator outage becomes `503 + Retry-After`,
  never free content. Fast mode exists for cheap content and says so.
- **One seller core, one conformance suite.** Hono, Express and Next.js
  adapters are thin translators over `createSeller`; a single 13-scenario suite
  certifies that all three behave identically.
- **Payer guardrails that survive hostile sellers.** Testnet-only by default,
  per-asset spend caps, a chain-identity check before any coin is touched, and
  at most one extra payment per call — issued only after the first payment's
  gas coin is proven unmoved on chain.
- **gRPC only, fixtures first.** Public JSON-RPC was retired in 2026; every
  chain call uses `SuiGrpcClient`. Wire schemas are derived from captured live
  facilitator responses, and a test pins the reason-code table to the vendored
  upstream source so drift fails loudly.

## How it works

A paid request, strict mode:

```mermaid
sequenceDiagram
  autonumber
  participant A as Agent (payer)
  participant S as Seller API
  participant F as Facilitator
  participant X as Sui
  A->>S: GET /paid/quote
  S-->>A: 402 + PAYMENT-REQUIRED (price, asset, payTo)
  A->>X: list coins · simulate
  X-->>A: gas · balance changes
  Note over A: self-check, sign (chain + epoch bound)
  A->>S: GET + PAYMENT-SIGNATURE
  S->>F: POST /verify (bytes untouched)
  F->>X: dry-run · replay check
  S->>F: POST /settle
  F->>X: broadcast · wait for finality
  F-->>S: success · digest · amount
  Note over S: handler runs only now
  S-->>A: 200 + PAYMENT-RESPONSE (digest)
```

1. `GET /paid/quote` → `402` with `PAYMENT-REQUIRED` (price, asset, payee) in
   the header and the same JSON in the body.
2. The payer picks an acceptable offer, lists its coins, simulates a
   `split + transfer` of exactly the amount, checks the simulated balance
   change itself, and signs — the transaction is bound to the chain id and the
   current epoch, with a random nonce.
3. `GET /paid/quote` + `PAYMENT-SIGNATURE` (the signed transaction, base64).
4. The seller POSTs the payload verbatim to the facilitator's `/verify`
   (dry-run, replay check) and `/settle` (broadcast, wait for finality).
5. Only now does your handler run. The response carries `PAYMENT-RESPONSE`
   with the settlement digest.

Deeper: [docs/concepts.md](docs/concepts.md) · trust boundaries:
[docs/security-model.md](docs/security-model.md).

## Proof

Three $0.01 testnet payments settled on 2026-08-23 through the hono and express
examples, the payer, and the pinned facilitator — verified on chain with exact
±10000 USDC balance changes:
[`GE85dg3w…`](https://testnet.suivision.xyz/txblock/GE85dg3wNUdfRKJpFW9bBz2qkk4qgvgihWxMrFzDfc4T)
· [`CKYr3pP6…`](https://testnet.suivision.xyz/txblock/CKYr3pP6Amrg62C9kxZX5w2UVfitDTBJeE2zjdfjnZZU)
· [`5MGrTQ82…`](https://testnet.suivision.xyz/txblock/5MGrTQ82xhYeciurZssjTcnLvRn4rdp1wkorEJaA7bAB).
More settle continuously: every push to master runs the live loop in CI
through this project's Railway-hosted facilitator — more than a dozen on
chain as of 2026-08-27, among them
([`7QSxe8Zu…`](https://testnet.suivision.xyz/txblock/7QSxe8Zuu4FkWMPLLEy6uczUwBZH62A2xMC9Res3S1k1)).
The unit and conformance suites add 400 tests; the money path went through two
internal adversarial review rounds (recorded in [docs/decisions.md](docs/decisions.md)).

## Documentation

| | |
|---|---|
| [Overview](docs/overview.md) | Problem, solution, who it is for, non-goals |
| [Quickstart](docs/quickstart.md) | A paid API in 10 lines, a paying agent in 5 |
| [Concepts](docs/concepts.md) | The payment lifecycle, headers, modes, expiry, retries |
| [Guide: sell](docs/guides/sell.md) | Make a route payable with Hono, Express or Next.js |
| [Guide: pay](docs/guides/pay.md) | Build a paying agent with `@sui-x402/payer-sui` |
| [Guide: gasless](docs/guides/gasless.md) | Sponsored payments: pay with zero SUI through the facilitator's gas station |
| [Security model](docs/security-model.md) | Trust boundaries, double-pay defenses, residual risks |
| [Decisions](docs/decisions.md) | The design record, D1–D16, and what the reviews found |
| [Status](docs/status.md) | What is proven, what is pending, how to run the live tests |
| [Facilitator runbook](docs/facilitator-runbook.md) | Self-host the reference facilitator |
| [FAQ](docs/faq.md) | Short answers |
| [Spec notes](docs/spec-notes.md) | Where the live facilitator differs from the spec |

## Develop

```sh
git clone --recurse-submodules https://github.com/yannickrocks/sui-x402
pnpm install
pnpm typecheck && pnpm test        # 13 turbo tasks; e2e tests skip without E2E=1 + PAYER_SECRET_KEY
pnpm --filter example-hono-server dev
```

Node 22, pnpm 9. Publishing uses [Changesets](.changeset/README.md).

## License

[Apache-2.0](LICENSE).
