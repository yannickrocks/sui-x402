# example-next-paywall

A Next.js App Router app with two paid routes, `GET /api/quote` and
`GET /api/report`, guarded by `@sui-x402/next`, and a page that shows the terms
and how an agent pays them.

A buyer who resends a paid request gets the same answer again, through
`withSavedAnswers()`. To check this and three other cases of a payment being sent
twice, start the app and run
[`sui-x402-check`](../../packages/payer-sui/README.md#check-a-seller) with
`--other-url http://localhost:3000/api/report`.

## Run

```sh
cp examples/next-paywall/.env.example examples/next-paywall/.env.local   # set PAY_TO
pnpm --filter example-next-paywall dev                                   # http://localhost:3000 (build:next / start for production)
curl -i http://localhost:3000/api/quote                                  # 402 + PAYMENT-REQUIRED
```

`dev`/`start` raise Node's header limit (`--max-http-header-size=262144`): a
signed payment is up to 120 KB of base64 in one header.

## Where the paywall is

- `lib/seller.ts` — one `createSeller(...)` from env (throws at import on bad config) and `paid()`, which wraps a handler in `withSavedAnswers()` and `withX402`.
- `app/api/*/route.ts` — `export const GET = paid(handler)`, `runtime = "nodejs"`.
- `app/page.tsx` — renders the terms and the payer snippet. No client-side wallet: the
  payer in x402 is an agent holding its own key, not a browser.

## Test

`pnpm --filter example-next-paywall test` drives the route in-process and
asserts the unpaid 402 branch; no facilitator is contacted. The live
402→pay→200 loop is exercised by the hono and express examples' `E2E=1` tests; this route behaves identically (same seller core,
same conformance suite in `@sui-x402/next`).
