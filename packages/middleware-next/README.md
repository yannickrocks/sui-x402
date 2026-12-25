# @sui-x402/next

x402 paywall for Next.js App Router route handlers on Sui. Wrap a handler, and
the route answers `402 Payment Required` with the terms, verifies and settles a
payment through the reference facilitator, and only then runs your code.

## Install

```sh
pnpm add @sui-x402/next
```

## Example

`app/api/quote/route.ts`:

```ts
import { withX402 } from "@sui-x402/next";

export const runtime = "nodejs"; // the header codec needs Buffer; the edge runtime has none

const paywall = withX402({
  payTo: process.env.PAY_TO!, // your Sui address
  amount: "10000", // 0.01 USDC, atomic units
  asset: "0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC", // testnet USDC
  network: "sui:testnet",
  facilitator: process.env.FACILITATOR_URL!, // your self-hosted facilitator
});

export const GET = paywall(async () => Response.json({ symbol: "SUI", quote: "…" }));
```

An agent pays it with `@sui-x402/payer-sui`; `curl -i` shows the 402 and its
`PAYMENT-REQUIRED` header.

## Resent payments

If the connection drops after a buyer paid, the facilitator refuses the same
payment a second time. `withSavedAnswers()` keeps each paid answer and returns it
when the same payment arrives again for the same request. Your handler does not
run again,
unless it failed and you set `shouldRerunFailedHandler`. Wrap it around the paywall, `withX402` in strict mode or `withX402`
from `@x402/next`:

```ts
// lib/paid.ts, shared by every paid route
import { withSavedAnswers, withX402, type RouteHandler } from "@sui-x402/next";

const saved = withSavedAnswers();
const paywall = withX402(seller);
export const paid = <Context>(handler: RouteHandler<Context>) => saved(paywall(handler));
```

| The buyer sends                                         | Answer                                                        |
| ------------------------------------------------------- | ------------------------------------------------------------- |
| The same payment and ID again                           | The saved answer                                              |
| The same ID with another URL, method, body or payment   | `409`                                                         |
| A payment whose earlier outcome is unknown              | Goes to the paywall again; saved if it succeeds               |
| A payment that another request is still processing      | Waits for it; `503` + `Retry-After` if on another instance    |
| The same payment after its answer was too large to save | `409`                                                         |

The ID is sent with the x402 `payment-identifier` extension and never written to
the chain, so a payment copied from chain does not get your content.
`@sui-x402/payer-sui` sends one from 0.3.0. A payment without an ID works as
before and is not saved. Options, the `unresolved()` list of payments that need
your attention, and the rules for a shared store are the same as for
[`@sui-x402/hono`](../middleware-hono/README.md#resent-payments).

Limits:

- Fast mode is not supported: its answers carry no settlement, so they are never
  saved.
- The default store is in memory, for one process. On serverless or with several
  instances, pass a shared `store`.
- `redirect()` and `notFound()` from `next/navigation` throw, which leaves the
  payment on the unresolved list. They do not count as a failed handler and are not rerun. Return `Response.redirect()` or a `404`
  response instead.
- A handler that throws behind `@x402/next`, which settles after the handler,
  leaves a record for `ttlMs` although nothing was charged.
- Pass the same `Request` object from `withSavedAnswers` to `withX402`. If a
  wrapper in between creates a new one, a failed handler is not rerun, and a
  payment whose handler threw is listed only for `ttlMs`.
- Cookies set through `cookies()` from `next/headers` are not saved.
- Streaming does not work: the whole answer is read before it is sent.
- The request body is read before the payment is checked. A request with a
  payment ID and a body over `maxBodyBytes` (1 MiB) gets a `413`, and the payment
  is not taken.
- An answer over `maxAnswerBytes` (256 KiB) is not saved: a buyer who
  disconnects before receiving it cannot collect it, and the payment is not on
  `unresolved()`. Raise the limit if your answers are large.
- If your handler fails after the payment settled, a resend gets a `402`,
  unless you set `shouldRerunFailedHandler`. The payment stays on
  `store.unresolved()` for you to deliver or refund.
- `shouldRerunFailedHandler: true` runs a handler that threw or answered 5xx
  again when the buyer resends, without a second payment. **Its side effects then
  happen more than once.** The limits are in
  [`@sui-x402/hono`](../middleware-hono/README.md#rerunning-a-failed-handler).

## API

| Export | Kind | What it is |
|---|---|---|
| `withX402(options \| seller)` | function | Returns a wrapper: `withX402(opts)(handler)` is a route handler that pays the wrapped one. |
| `withSavedAnswers(options?)` | function | Returns a wrapper that gives a resent payment its saved answer. Goes around the paywall. |
| `MemoryAnswerStore` | class | Single-process store, with `unresolved()` for payments that need attention. |
| `RouteHandler<Context>` | type | `(request: Request, context: Context) => Response \| Promise<Response>` — what Next calls. |
| `createSeller`, `Seller`, `SellerOptions` | re-export | From `@sui-x402/core`; build one seller and share it across routes. |

## Notes

**Node runtime, route handlers only.** `export const runtime =
"nodejs"` in every wrapped route file. Do not wrap `middleware.ts`: it runs on
the edge runtime, where the header codec's `Buffer` does not exist.

**Strict vs fast.** `mode: "strict"` (default) settles before your handler runs
and returns the settlement digest in `PAYMENT-RESPONSE`. `mode: "fast"` returns
your handler's response as soon as verification passes and settles behind it,
reporting only through `onSettled` / `onSettleFailure`. On serverless hosts
the function may be frozen once the response is sent, so settlement may never
run — use strict there.

**What the payer sees.** `402` with `PAYMENT-REQUIRED` (and the same JSON body)
until it pays; `400` on a malformed `PAYMENT-SIGNATURE`; `503` + `Retry-After`
when the facilitator is unreachable, so the payer resends the same payment;
`402` with the facilitator's reason code in the document's `error` field when
the payment is refused.

**Header size.** A signed payment is up to 120 KB of base64 in one header, above
Node's 16 KiB default. Start Next with `NODE_OPTIONS=--max-http-header-size=262144`.

**Testnet by default.** `network: "sui:mainnet"` throws unless `allowMainnet: true`.

**Startup check.** Call `seller.assertFacilitatorSupports()` once at boot
(instrumentation hook or first request) so a facilitator that does not serve
your network fails loudly rather than per request.
