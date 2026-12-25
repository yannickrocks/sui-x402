# @sui-x402/express

x402 v2 paywall middleware for [Express](https://expressjs.com) 4 and 5, for the
`exact` scheme on Sui. Mount it on a route and that route is payable: unpaid
requests get a 402 carrying your terms, paid ones reach your handler only after
the facilitator has accepted the payment.

Every decision comes from `@sui-x402/core`'s framework-free seller, so this
package behaves identically to `@sui-x402/hono` and `@sui-x402/next` — the three
share one conformance suite. Verification, settlement and replay protection
belong to the facilitator; nothing here inspects a transaction.

## Install

```sh
pnpm add @sui-x402/express express
```

## Example

```ts
import express from "express";
import { x402 } from "@sui-x402/express";

const app = express();

app.get(
  "/signal/whales",
  x402({
    payTo: "0x43a5782881f7ae4584fb7a3d9d9b3cd3440ed634a67301de5e45f734505e8e7d",
    amount: "10000", // atomic units: 0.01 USDC (6 dp)
    asset:
      "0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC",
    network: "sui:testnet",
    facilitator: "https://your-facilitator.example",
  }),
  (_req, res) => res.json({ whales: [] })
);

app.listen(3000);
```

`x402` also accepts a `Seller` built by `createSeller` (re-exported here), which
lets you check the facilitator at startup with `await
seller.assertFacilitatorSupports()` and share one seller across routes.

## Responses

| Status | When                                                                       | Carries                                                                                                           |
| ------ | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 402    | No `PAYMENT-SIGNATURE`, or the facilitator rejected the payment            | `PAYMENT-REQUIRED` header plus the identical JSON as the body; the reason code is in the document's `error` field |
| 400    | `PAYMENT-SIGNATURE` is not decodable as an x402 payment document           | `{ error, reason }`; the facilitator is never called                                                              |
| 503    | The facilitator was unreachable, timed out, or answered something unusable | `Retry-After` (default 5 s) and `{ error, kind }`                                                                 |
| 200    | Payment settled (strict) or verified (fast)                                | Your handler's response, plus `PAYMENT-RESPONSE` in strict mode                                                   |

A facilitator outage is never a 200: content is not served unpaid. The payer is
expected to resend the identical payload, which the facilitator deduplicates, so
a retry cannot pay twice.

The payer-signed document is relayed to the facilitator byte for byte. It is
validated, never rewritten.

## Strict vs fast

`mode: "strict"` (default) verifies and settles before `next()` is called; a
facilitator outage is `503` + `Retry-After` (the payer resends the same
payment), a failed settlement withholds the content, and the digest reaches
the payer in `PAYMENT-RESPONSE`.

`mode: "fast"` calls `next()` as soon as verification passes and settles once
the response is over (`finish`, or `close` when the client went away
mid-body). A buyer can spend the same coins elsewhere before settlement, and
facilitators older than upstream `7b37727` also accept coins that are already
spent, so only use it for content you
could afford to give away. Fast mode attaches no `PAYMENT-RESPONSE`; the outcome reaches only `onSettled` /
`onSettleFailure`.

## Resent payments

If the connection drops after a buyer paid, the facilitator refuses the same
payment a second time. `savedAnswers()` keeps each paid answer and returns it
when the same payment arrives again for the same request. Your handler does not
run again,
unless it failed and you set `shouldRerunFailedHandler`. Mount it before the paywall, `x402()` in strict mode or
`paymentMiddleware` from `@x402/express`:

```ts
import { MemoryAnswerStore, savedAnswers, x402 } from "@sui-x402/express";

const store = new MemoryAnswerStore();
app.use("/paid", savedAnswers({ store }), x402(seller));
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
- The whole response is held in memory and sent once the answer is saved, so
  streaming does not work on the routes it is mounted on.
- A handler should always end its response, also after the client disconnected:
  the answer is then saved as usual and a resend collects it.
- A response that has still not ended ten minutes after a disconnect is given
  up, and the payment goes on `store.unresolved()`: until you delete it behind
  `x402()`, which had already settled it, and for `ttlMs` behind `@x402/express`,
  which had not. `@x402/express` still settles if the handler ends even later: the
  buyer is then charged, and the record still goes away after `ttlMs`. A resend
  waits until the payment is given up (ten minutes after the disconnect), then
  goes to the paywall again.
- `res.sendFile()` and `stream.pipe(res)` stop when the client disconnects and
  never end the response, so the answer of a buyer who disconnects during one of
  them is not saved and the payment ends on `unresolved()`.
- An answer over `maxAnswerBytes` (256 KiB) is not saved: a buyer who
  disconnects before receiving it cannot collect it, and the payment is not on
  `unresolved()`. Raise the limit if your answers are large.
- `express.json()` and other body parsers work before or after it. Mounted
  before, the parsed `req.body` stands for the request body, so mount parsers
  that keep part of the body elsewhere (multipart uploads) after it.
- Mounted first, it reads the request body before the payment is checked. A
  request with a payment ID and a body over `maxBodyBytes` (1 MiB) gets a `413`,
  and the payment is not taken. Mounted after a body parser, set a limit on the
  parser too, and raise `maxBodyBytes` if the parser accepts more than 1 MiB.
- Express 4 does not catch a rejected `async` handler, so its response never
  ends. Pass errors to `next()`.
- If your handler fails after the payment settled, a resend gets a `402`,
  unless you set `shouldRerunFailedHandler`. The payment stays on
  `store.unresolved()` for you to deliver or refund.
- `shouldRerunFailedHandler: true` runs a handler that threw or answered 5xx
  again when the buyer resends, without a second payment. **Its side effects then
  happen more than once.** The limits are in
  [`@sui-x402/hono`](../middleware-hono/README.md#rerunning-a-failed-handler).

## Node's 16 KiB header limit

A `PAYMENT-SIGNATURE` header carries a complete signed transaction and routinely
exceeds Node's default 16 KiB limit for the whole header block. Node answers such
a request with **431 before Express — and therefore this middleware — sees it**,
so raise the limit on any server that takes real payments:

```ts
import { createServer } from "node:http";

createServer({ maxHeaderSize: 262_144 }, app).listen(3000);
```

`app.listen()` gives you no way to set this, so use `createServer` as above, or
start the process with `node --max-http-header-size=262144`. Reverse proxies
have their own limits (nginx: `large_client_header_buffers`).

## API

| Export                     | What it is                                                                     |
| -------------------------- | ------------------------------------------------------------------------------ |
| `x402(options \| seller)`  | Makes the routes it is mounted on payable.                                     |
| `savedAnswers(options?)`   | Returns the saved answer when a payment is resent. Mount it before the paywall. |
| `MemoryAnswerStore`        | Single-process store, with `unresolved()` for payments that need attention.    |
| `createSeller`             | From `@sui-x402/core`; build one seller and share it across routes.            |

## Testnet by default

`network` is a full CAIP-2-style id and there is no default: pass
`"sui:testnet"`. `"sui:mainnet"` is refused with a `SellerConfigError` unless you
also pass `allowMainnet: true`, so no deployment takes real funds by accident.

`amount` is always an atomic-unit string (USDC 6 dp, SUI 9 dp) and `asset` is
always a full coin struct tag, never a symbol.
