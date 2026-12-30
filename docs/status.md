# Status

Last updated 2026-12-24.

## Where things stand

| Area                                                     | State                                                                                                                                                                                                                                         |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@sui-x402/core`, `payer-sui`, `hono`, `express`, `next` | Complete for testnet. 557 unit and conformance tests. Published on npm; 0.2.0 adds the seller-side settle validation.                                                                                                                |
| Live settlement                                          | Proven. The live loop settles a real $0.01 testnet payment on every push to master through this project's Railway facilitator; more than a dozen settlements on chain as of 2026-08-27, each verified.                                        |
| CI                                                       | Typecheck and unit tests on every push; the live loop runs on pushes to `master` when `PAYER_SECRET_KEY` is configured.                                                                                                                       |
| Mainnet                                                  | Gated, and on hold. Sellers need `allowMainnet: true`; payers need the mainnet genesis digest in `chainIdentifiers` (see below). Beyond those opt-ins, a mainnet facilitator deployment waits on its own security review — see "Known upstream issues".                                                                                                                           |
| Facilitator hosting                                      | Deployed to Railway from `deploy/facilitator/`: `https://facilitator-production-1e79.up.railway.app` (testnet).                                                                                                                               |

Digests of the first three settlements:
[`GE85dg3w…`](https://testnet.suivision.xyz/txblock/GE85dg3wNUdfRKJpFW9bBz2qkk4qgvgihWxMrFzDfc4T),
[`CKYr3pP6…`](https://testnet.suivision.xyz/txblock/CKYr3pP6Amrg62C9kxZX5w2UVfitDTBJeE2zjdfjnZZU),
[`5MGrTQ82…`](https://testnet.suivision.xyz/txblock/5MGrTQ82xhYeciurZssjTcnLvRn4rdp1wkorEJaA7bAB).

## Live tests

The `E2E=1` tests pay real testnet USDC. They need:

- `PAYER_SECRET_KEY`: a bech32 `suiprivkey…` for a wallet holding testnet SUI
  (https://faucet.sui.io) and testnet USDC (https://faucet.circle.com, network
  "Sui Testnet"). Keep it in `packages/payer-sui/.env` (gitignored); never commit it.
- `PAY_TO`: any Sui address other than the payer's, for the example sellers.
- A facilitator. Run the pinned one locally, point `FACILITATOR_URL` at this
  project's instance (`https://facilitator-production-1e79.up.railway.app`), or use your own:

```sh
(cd deploy/facilitator/upstream && PORT=4402 ./node_modules/.bin/tsx src/index.ts &)
set -a; source packages/payer-sui/.env; set +a
E2E=1 PAY_TO=<payee> FACILITATOR_URL=http://127.0.0.1:4402 pnpm --filter example-hono-server test
E2E=1 X402_RESOURCE_URL=http://127.0.0.1:8402/paid/quote pnpm --filter @sui-x402/payer-sui test   # with the example running
```

## Mainnet

The payer refuses to build unless the chain its client reaches matches the
offer's `network`. Only `sui:testnet` is pinned in `CHAIN_IDENTIFIERS`;
`sui:mainnet` throws `network_mismatch` before any coin is read for spending.

**Decision (2026-09-01): the packages ship no `sui:mainnet` pin.** Each
integrator verifies the mainnet genesis checkpoint digest and passes it
explicitly ([D15](decisions.md)). The digest is the payer's only defence
against a client pointed at the wrong chain, and a wrong published value
would disable that check for every downstream user at once; verifying it
yourself takes minutes and keeps the blast radius with the party whose money
is moving.

To pay on mainnet, verify the digest against two independent sources:

1. Query a full node you control or independently trust for its chain id
   over gRPC:

   ```ts
   import { SuiGrpcClient } from "@mysten/sui/grpc";

   const client = new SuiGrpcClient({
     network: "mainnet",
     baseUrl: "https://<a-node-you-trust>",
   });
   console.log(await client.getChainIdentifier()); // base58 genesis digest
   ```

2. Obtain the same value from an independent origin: official Mysten
   documentation, or a second full node run by a different operator. Two
   queries against the same provider are one source, not two.
3. Compare the two values byte for byte. On any difference, stop — one of
   your sources is wrong, misconfigured, or lying to you.
4. Pass the verified value to the payer:

   ```ts
   const payer = new SuiX402Payer({
     client,
     signer,
     select: { networks: ["sui:mainnet"] },
     chainIdentifiers: { "sui:mainnet": "<your verified digest>" },
   });
   ```

Never source the digest from a chat transcript, a language model, or an
unverified web page: the check exists to catch a misdirected client, and an
unverified value silently turns it off.

Paying is only half of mainnet; the facilitator side of the checklist —
separate service, trusted-only RPC endpoints, canary rollout — lives in the
[runbook](facilitator-runbook.md), not here.

## Not yet exercised live

- Rebuild paths (stale transaction, drifted terms) and the same-payload resend
  after a `503`: covered by unit tests against mocked gRPC only.
- Fast mode: the only live payment sent to a fast seller used spent coins. No
  normal fast payment has run live.
- Wallets with many small SUI coins: every live payment came from one coin.

## Known upstream issues

A security review of the first pinned facilitator commit (`37bb8f7`) found ten
confirmed defects, two of them critical, reported as
[sui-x402-facilitator#3](https://github.com/DrVelvetFog/sui-x402-facilitator/issues/3).
The one that mattered most for correctness: its settle idempotency cache was
keyed on the transaction digest alone and returned a hit *before* the checks
that bind a settlement to the caller's payment requirements, so one merchant
could be handed another merchant's success. The cache is now also keyed on the terms.

The author closed that issue in September 2026. The pin moved to `05e076c`, `7b37727`, then `5062bb1`, in
December 2026 after a review of the changes: the findings are fixed except the
gas station, which is only capped, so keep `ENOKI_KEY` unset. Two limits remain.
Two facilitator processes running at once can both report success for one
payment, so run one instance. A restart forgets which payments were pending, so
a retry then gets `duplicate_settlement`.

**A mainnet facilitator deployment is on hold until its own security review.** Everything else for it is ready: the endpoint pair, the
alerting, and the offline enable and rollback rehearsals.

The pinned facilitator answers a repeated or unconfirmed settlement with three
reason codes (`invalid_exact_sui_payload_already_executed`,
`duplicate_settlement`, `settlement_pending`). Releases after 0.2.0 handle them:
the seller retries a pending settlement once, and asks `/settle` about a resent
payment that `/verify` calls already executed. In strict mode, and for such a
resent payment in either mode, it delivers only on a matching success. The payer
never signs a second payment on any of the three. It also requires an expiration with both epochs set, which
`@sui-x402/payer-sui` 0.1.0 does not send; 0.1.1 and later do.

Separately, sponsored settlement was requested as
[sui-x402-facilitator#4](https://github.com/DrVelvetFog/sui-x402-facilitator/issues/4)
and declined, so the unreleased sponsored payment mode was removed
([D14](decisions.md)).

The earlier demo-seller breakage (spec-notes #12) was fixed upstream on
2026-08-24.

## Next

1. ~~Report the demo issue upstream~~ Done: [sui-x402-facilitator#2](https://github.com/DrVelvetFog/sui-x402-facilitator/issues/2).
2. ~~Deploy the facilitator when a persistent URL is needed~~ Done: `https://facilitator-production-1e79.up.railway.app` ([runbook](facilitator-runbook.md)).
3. ~~Make the repository public and publish with Changesets~~ Done: public
   repo, v0.1.0 on npm (2026-08-24).
4. Ecosystem listing and the testnet network-id spec proposal.
5. Mainnet facilitator deployment — prepared, waiting on the pin review
   above; tracked in
   [sui-x402#7](https://github.com/yannickrocks/sui-x402/issues/7).
