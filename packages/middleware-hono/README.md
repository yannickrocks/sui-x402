# @sui-x402/hono

The [x402 v2](https://github.com/x402-foundation/x402) seller paywall for
[Hono](https://hono.dev). Mount it on a route and the route is payable: callers
without a valid payment get a `402` carrying your terms, callers with one get
the content and a settlement receipt.

Every decision — the 402 document, the malformed-header `400`, the
facilitator-unavailable `503`, and whether your handler is allowed to run —
belongs to `@sui-x402/core`'s seller. This package only translates a Hono
request into a `SellerRequest` and a `SellerDecision` back into a Hono
response, so it behaves identically to `@sui-x402/express` and `@sui-x402/next`
and is tested against the same conformance suite.

Verification, settlement and replay protection belong to the facilitator.
Nothing here inspects a transaction, and the payer-signed `PAYMENT-SIGNATURE`
header reaches the facilitator byte for byte as the payer sent it.

## Install

```sh
pnpm add @sui-x402/hono hono
```

## Example

```ts
import { Hono } from "hono";
import { createSeller, x402 } from "@sui-x402/hono";

const seller = createSeller({
  payTo: "0x43a5782881f7ae4584fb7a3d9d9b3cd3440ed634a67301de5e45f734505e8e7d",
  amount: "10000", // atomic units — 0.01 USDC at 6 decimals. Never a float.
  asset:
    "0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC",
  network: "sui:testnet",
  facilitator: process.env.X402_FACILITATOR_URL ?? "http://localhost:8080",
  description: "Recent large SUI transfers",
});

// Fail loudly at startup, not once per request.
await seller.assertFacilitatorSupports();

const app = new Hono();
app.use("/paid/*", x402(seller));
app.get("/paid/whales", (c) => c.json({ whales: [] }));
```

`x402()` also accepts the options object directly (`app.use("/paid/*",
x402({ payTo, amount, ... }))`) when you do not need the `Seller` handle. Pass a
shared `Seller` when several mounts advertise the same terms; each mount still
echoes its own route in `resource.url`.

`x402()` never contacts the facilitator on its own, so `assertFacilitatorSupports()`
is the call that turns a wrong network, a wrong scheme or a dead facilitator into
a boot failure instead of a per-request `503`.

## What the payer sees

| Status                     | Meaning                                                                                                                                    | What a payer does                                                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `402` + `PAYMENT-REQUIRED` | Terms, or a rejected payment. The body is the same JSON as the base64 header, and its `error` field carries the facilitator's reason code. | Build a payment against `accepts[0]`, or read the reason code through core's `retryHint` and retry, refetch terms, or give up. |
| `400`                      | The `PAYMENT-SIGNATURE` header itself is unreadable (not base64, not JSON, wrong shape, over the size cap). The body carries `reason`.     | Fix the client. Retrying the same header cannot help.                                                                          |
| `503` + `Retry-After`      | The facilitator could not be reached or understood, or could not check or broadcast the payment. No content was served.                         | Wait `Retry-After` seconds and resend the identical payload; it can never be charged twice. If it had already settled, the answer is `402` `duplicate_settlement`; see saved answers.  |
| `200` + `PAYMENT-RESPONSE` | Paid. The header carries the settlement, including the transaction digest.                                                                 | Nothing.                                                                                                                       |

## Strict vs fast

`mode: "strict"` (default) verifies and settles the payment before your handler
runs; if the facilitator cannot be reached the payer gets `503` + `Retry-After`
and resends the same payment, and if settlement fails the content is withheld.
The settlement digest reaches the payer in `PAYMENT-RESPONSE`.

`mode: "fast"` serves the content as soon as verification passes and settles
behind the response, so the payer waits only for the dry-run. The cost is
that you may never be paid: a buyer can spend the same coins elsewhere before
settlement, and facilitators older than upstream `7b37727` also accept coins that
are already spent. A dishonest payer
can repeat this for free, so use it only for content you can afford to give away. Fast
mode attaches no `PAYMENT-RESPONSE`; the outcome reaches only your
`onSettled` / `onSettleFailure` callbacks. Use strict for anything you would
not give away.

## Resent payments

If the connection drops after a buyer paid, the facilitator refuses the same
payment a second time and the buyer never gets the content. `savedAnswers()`
keeps each paid answer and returns it when the same payment arrives again for
the same request. Your handler does not run again, unless it failed and you
turned on [reruns](#rerunning-a-failed-handler).

Mount it before the paywall. It works with `x402()` in strict mode and with
`paymentMiddleware` from `@x402/hono`:

```ts
import { MemoryAnswerStore, savedAnswers, x402 } from "@sui-x402/hono";

const store = new MemoryAnswerStore();
app.use("/paid/*", savedAnswers({ store }));
app.use("/paid/*", x402(seller));
```

A settled transaction and its signature are public on Sui, so anyone can copy a
payment. The answer is only returned when the request also carries the buyer's
own random ID, sent with the x402 `payment-identifier` extension and never
written to the chain. `savedAnswers()` advertises the extension in every `402`.
`@sui-x402/payer-sui` sends an ID from 0.3.0; with the
official client, register an extension that sets `info.id`. A payment without an
ID works as before and is not saved.

| The buyer sends                                                 | Answer                                                    |
| --------------------------------------------------------------- | --------------------------------------------------------- |
| The same payment and ID again                                   | The saved answer                                          |
| The same ID with another URL, method, body or payment           | `409`                                                     |
| A payment whose earlier outcome is unknown                      | Goes to the paywall again; saved if it succeeds           |
| A payment that another request is still processing             | `503` + `Retry-After`                                     |
| The same payment after its answer was too large to save         | `409`                                                     |

`store.unresolved()` lists payments that may have been taken without an answer,
for example when a settlement stayed pending. Each record holds the
transaction, so you can look it up on chain, refund or deliver by hand, and then
call `store.delete(record.key)`. Before you refund, check your own logs that you
did not already deliver for this transaction. A buyer can send a payment again
under another ID, or after its saved answer expired, and either can add a
record for a payment you already answered.

- `expiresAt: null` means a settlement was attempted and its result is unknown,
  or it succeeded and your handler failed. The record stays until you delete it.
- With an `expiresAt`, no settlement by this request is known. Usually the
  facilitator was down before settlement, or it reported the payment as already
  used, but check it if you can. The record goes away after `ttlMs`, or earlier
  when many newer ones arrive.

Options: `ttlMs` (one hour), `maxAnswerBytes` (256 KiB), `maxBodyBytes` (1 MiB), `store`, and
`onStoreError`. `MemoryAnswerStore` keeps up to `maxRecords` (1,000) records of
each kind. A new saved answer replaces the oldest one. When that many payments
are running or wait for you, new payments that carry an ID get a `503`.

Limits:

- With `x402()`, the payment settles before your handler runs. If the handler
  then fails, a resend gets a `402` and the handler does not run again, unless
  you turned on [reruns](#rerunning-a-failed-handler). A payment with an ID stays
  on the `unresolved()` list for you to deliver or refund.
- `MemoryAnswerStore` is for one process and loses everything on a restart,
  including the unresolved list. With several instances, or to survive a crash,
  implement `SavedAnswerStore` on shared storage with an atomic `claim` and
  `finish`. There, a record that stays `started` for longer than your slowest
  request belongs to a process that stopped: treat it as unresolved.
- Another paywall must send `PAYMENT-RESPONSE` whenever it attempted a
  settlement, as `x402()` does. `@x402/hono` does too, except when the
  facilitator's settle answer is unreadable or an unexpected error occurs: it
  then answers `502` or an empty `402`, and the record expires.
- Do not call `c.req.formData()` before `savedAnswers()`: Hono then rebuilds a
  multipart body with a new boundary, and a resend no longer matches.
- Streaming answers are not supported: the whole answer is read before it is sent.
- An answer over `maxAnswerBytes` (256 KiB) is not saved: a buyer who
  disconnects before receiving it cannot collect it, and the payment is not on
  `unresolved()`. Raise the limit if your answers are large.
- The request body is read before the payment is checked. A request with a
  payment ID and a body over `maxBodyBytes` (1 MiB) gets a `413`, and the payment
  is not taken.
- Fast mode answers are never saved, because they carry no settlement.
- Once a saved answer expires, only the facilitator stops the payment from being
  used again. Run a version that refuses executed transactions.

### Rerunning a failed handler

```ts
app.use("/paid/*", savedAnswers({ store, shouldRerunFailedHandler: true }));
```

**Your handler then runs more than once for one payment.** Turn it on only if
running it again is safe: anything it did before failing (a write, an email, a
call to a paid API) happens again.

With it on, when `x402()` settled the payment and the handler then threw or
answered 5xx, the same payment and ID run the handler again. Nothing is verified
or settled a second time, and the answer carries the original
`PAYMENT-RESPONSE`. A successful rerun is saved like any paid answer.

- At most 3 runs in total per payment, and only within `ttlMs` of the first
  failed one. After that a resend gets a `402`, as without the option.
- A 4xx is a deliberate answer and is not rerun.
- `@sui-x402/payer-sui` resends by itself on `502`, `503` and `504`, so a
  handler that answers one of those is rerun within the same `payer.fetch`.
- One run at a time: a resend that arrives during a run waits for it, or gets a
  `503` from another instance. If that run fails too, the waiting resend starts
  the next one.
- Do not put a timeout middleware (such as `hono/timeout` or `connect-timeout`)
  between the paywall and the handler: it answers while the handler is still
  running, and the next run can then overlap it. Stop the work inside the handler
  instead.
- The host is not part of the match. If you serve several hosts with the same
  prices and payee, give each its own store.
- Reruns need the same `payTo`, `amount`, `asset` and `network` as the
  settlement. A `x402()` with other terms does not accept it.
- Strict mode and this library's `x402()` only. Behind `@x402/hono`, which
  settles after the handler, the option changes nothing.
- Until a rerun succeeds the payment stays on `unresolved()`, also once no rerun
  is left. It is missing from the list only while a run is going on.
  Someone who copied the payment can add a second record for it, so refund once
  per transaction, not once per record. Check `record.rerun` before you refund: a run may still follow until
  `record.rerun.deadline`.
- A custom `SavedAnswerStore` must keep the record's `rerun` field. A store that
  drops it never reruns.

## Header size on Node

A signed Sui payment is up to 120 KB of base64, and Node's HTTP server rejects
header blocks over 16 KiB by default — the request never reaches Hono, so you
see a connection-level `431`, not a `400`. With `@hono/node-server`, raise it:

```ts
import { serve } from "@hono/node-server";

serve({
  fetch: app.fetch,
  port: 3000,
  serverOptions: { maxHeaderSize: 262_144 },
});
```

Or start Node with `--max-http-header-size=262144`. Node is the runtime where
this is a flag you raise; every other runtime imposes its own request-header cap
that you have to check against a 120 KB payment before you ship. Cloudflare
Workers in particular caps total request headers low enough that a large signed
payment may not fit at all, with no setting to raise it — check the current
[Workers limits](https://developers.cloudflare.com/workers/platform/limits/)
rather than assuming.

## Network

`network` is required, and `sui:testnet` is what every example and every config
in this repo uses. `sui:mainnet` is refused at construction unless you also pass
`allowMainnet: true`, so real funds are never moved by an unreviewed default.

Do not point production at someone else's hosted facilitator. Self-host: see
[`deploy/facilitator/`](../../deploy/facilitator/).

## API

| Export                    | What it is                                                                                                        |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `x402(options \| seller)` | Hono `MiddlewareHandler` that makes the routes it is mounted on payable.                                          |
| `savedAnswers(options?)`  | Hono `MiddlewareHandler` that returns the saved answer when a payment is resent. Mount it before the paywall.     |
| `MemoryAnswerStore`       | Single-process `SavedAnswerStore`, with `unresolved()` for payments that need attention.                          |
| `createSeller(options)`   | Re-exported from `@sui-x402/core`; builds the `Seller` to share across mounts.                                    |
| `SellerOptions`, `Seller` | Re-exported types. Options, defaults and `SettleFailure` are documented in [`@sui-x402/core`](../core/README.md). |
