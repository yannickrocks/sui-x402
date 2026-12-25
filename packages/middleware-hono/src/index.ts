/**
 * @sui-x402/hono — the x402 seller paywall for Hono routes.
 *
 * Every decision belongs to `@sui-x402/core`'s seller: what a 402 says, when a
 * payment header is malformed, whether the facilitator answered, and whether
 * the handler may run at all. This module only moves a Hono request into a
 * `SellerRequest` and a `SellerDecision` back out, so `@sui-x402/hono`,
 * `@sui-x402/express` and `@sui-x402/next` share one conformance suite.
 *
 * Two invariants live in the translation. A `respond` decision never calls
 * `next()`, so content is never fulfilled unpaid. And the PAYMENT-SIGNATURE
 * header is handed to the seller exactly as it arrived — the facilitator judges
 * the bytes the payer signed.
 *
 * `x402()` never contacts the facilitator at construction: call
 * `seller.assertFacilitatorSupports()` when the app boots so a network or
 * scheme mismatch fails loudly at startup rather than once per request
 *.
 */
import type { MiddlewareHandler } from "hono";
import {
  HEADER_PAYMENT_SIGNATURE,
  cookiesToAdd,
  createSavedAnswers,
  createSeller,
  handlePayment,
  isSeller,
  readBodyUpTo,
  type SavedAnswersOptions,
  type Seller,
  type SellerOptions,
} from "@sui-x402/core";

export { MemoryAnswerStore, createSeller } from "@sui-x402/core";
export type {
  Claim,
  FailedRun,
  PaymentRecord,
  SavedAnswer,
  SavedAnswerStore,
  SavedAnswersOptions,
  Seller,
  SellerOptions,
} from "@sui-x402/core";

/**
 * Makes the routes it is mounted on payable. Pass options to build a seller, or
 * a `Seller` to share one instance (and one set of terms) across several mounts.
 */
export function x402(options: SellerOptions | Seller): MiddlewareHandler {
  const seller = isSeller(options) ? options : createSeller(options);

  return async (c, next) => {
    const decision = await handlePayment(
      seller,
      { url: c.req.url, paymentSignature: c.req.header(HEADER_PAYMENT_SIGNATURE) ?? null },
      c
    );
    if (decision.kind === "respond")
      return c.json(decision.body, decision.status, decision.headers);

    await next();
    for (const [name, value] of Object.entries(decision.headers))
      c.header(name, value);
    // Fast mode: the response leaves now; settlement runs behind it and is
    // reported through onSettled / onSettleFailure. `settleAfter` never rejects.
    if (decision.settleAfter !== null) void decision.settleAfter();
  };
}

/**
 * Gives a buyer who resends a payment the answer they already paid for. Mount
 * it before the paywall, either `x402()` in strict mode or `paymentMiddleware`
 * from `@x402/hono`, on the same routes. The README lists its limits.
 */
export function savedAnswers(options?: SavedAnswersOptions): MiddlewareHandler {
  const answers = createSavedAnswers(options);

  return async (c, next) => {
    let hasRun = false;
    const answer = await answers.handle(
      {
        origin: c,
        method: c.req.method,
        url: c.req.url,
        paymentSignature: c.req.header(HEADER_PAYMENT_SIGNATURE) ?? null,
        readBody: async (maxBytes) =>
          c.req.raw.bodyUsed
            ? new Uint8Array(await c.req.arrayBuffer())
            : readBodyUpTo(c.req.raw.clone().body, maxBytes),
      },
      async () => {
        hasRun = true;
        await next();
        return c.res;
      }
    );
    if (hasRun) c.res = undefined;
    else {
      const outer = c.res.headers;
      outer.delete("cache-control");
      for (const cookie of cookiesToAdd(answer.headers.getSetCookie(), outer.getSetCookie()))
        outer.append("set-cookie", cookie);
    }
    c.res = answer;
  };
}
