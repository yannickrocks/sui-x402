/**
 * The seller conformance suite: one behavioural contract, run against every
 * adapter (`@sui-x402/hono`, `@sui-x402/express`, `@sui-x402/next`) and against
 * the reference target in `seller.test.ts`.
 *
 * Adapters differ only in how they read a request and write a response, so the
 * suite drives them purely over HTTP: a scripted facilitator `fetch` handed to
 * the seller through `SellerOptions`, and assertions on the `Response` that
 * comes back. It never touches seller internals — an adapter loads its own copy
 * of core, so class identity (`instanceof HeaderError`) is not shared across
 * that boundary.
 */
import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import {
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  PaymentRequired,
  SettleResponse,
  decodeHeader,
  encodeHeader,
  type PaymentRequirements,
  type SellerOptions,
} from "../src/index.js";

export interface ConformanceTarget {
  name: string;
  serve(
    options: SellerOptions,
    handler: () => string,
  ): Promise<{
    request(path: string, init?: RequestInit): Promise<Response>;
    handlerCalls(): number;
    close(): Promise<void>;
  }>;
}

const fixture = PaymentRequired.parse(
  JSON.parse(readFileSync(new URL("../fixtures/demo-402.payment-required.json", import.meta.url), "utf8")),
);
const live = fixture.accepts[0];

/** What every adapter must advertise for the options below. */
const REQUIREMENTS: PaymentRequirements = {
  scheme: "exact",
  network: live.network,
  amount: live.amount,
  asset: live.asset,
  payTo: live.payTo,
  maxTimeoutSeconds: live.maxTimeoutSeconds,
  extra: {},
};

const BASE: Omit<SellerOptions, "fetch"> = {
  payTo: live.payTo,
  amount: live.amount,
  asset: live.asset,
  network: live.network,
  facilitator: "https://facilitator.test",
  maxTimeoutSeconds: live.maxTimeoutSeconds,
  description: fixture.resource.description,
  mimeType: fixture.resource.mimeType,
};

const HANDLER_BODY = '{"whales":[]}';
const PAYER = "0x9c1e4a3d1f9c1e4a3d1f9c1e4a3d1f9c1e4a3d1f9c1e4a3d1f9c1e4a3d1f9c1e";
const DIGEST = "7Fq3fJ8Qq5vJ2sX1bYtN6dZ8mW4kR9pL3cV7hT2gB5aU";

const SETTLE_OK: SettleResponse = {
  success: true,
  payer: PAYER,
  transaction: DIGEST,
  network: live.network,
  amount: live.amount,
};

/**
 * A payment document carrying keys core's schema would strip (`accepted.extra.x`,
 * the unknown top-level `note`) plus the schema's own `extensions`. Whatever the
 * payer signed reaches the facilitator unchanged, so all of it must survive.
 */
const paymentDocument = (network: PaymentRequirements["network"] = live.network): Record<string, unknown> => ({
  x402Version: 2,
  resource: { url: "https://seller.test/paid/whales" },
  accepted: { ...REQUIREMENTS, network, extra: { x: "payer-supplied" } },
  payload: { signature: "AA==", transaction: "AAEC" },
  extensions: { trace: "abc" },
  note: "unknown to this schema version",
});

type Reply = { status: number; json: unknown } | { status: number; text: string } | { throws: string };

interface Script {
  verify: Reply;
  settle?: Reply | Reply[];
}

const jsonReply = (json: unknown, status = 200): Reply => ({ status, json });

const must = (value: string | null): string => {
  if (value === null) throw new Error("conformance: expected header is absent");
  return value;
};

const waitUntil = async (done: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  if (!done()) throw new Error("conformance: timed out waiting for the background settle");
};

const scriptedFacilitator = (script: Script, order: string[]) => {
  const calls: { path: string; body: unknown }[] = [];
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(href).pathname;
    const body: unknown = JSON.parse(String(init?.body ?? "null"));
    calls.push({ path, body });
    order.push(path);
    const settles = calls.filter((call) => call.path === "/settle").length;
    const settle = Array.isArray(script.settle) ? script.settle[settles - 1] : script.settle;
    const reply = path === "/settle" ? settle : script.verify;
    if (reply === undefined) throw new Error(`conformance: nothing scripted for ${path}`);
    if ("throws" in reply) throw new TypeError(reply.throws);
    if ("text" in reply) return new Response(reply.text, { status: reply.status });
    return new Response(JSON.stringify(reply.json), {
      status: reply.status,
      headers: { "content-type": "application/json" },
    });
  };
  return { calls, fetch: fetchImpl };
};

/** Registers the suite. Every adapter must call this with its own target. */
export function runSellerConformance(target: ConformanceTarget): void {
  describe(`seller conformance: ${target.name}`, () => {
    const opened: { close(): Promise<void> }[] = [];
    afterAll(async () => {
      for (const server of opened) await server.close();
      opened.length = 0;
    });

    const start = async (script: Script, overrides: Partial<SellerOptions> = {}) => {
      const order: string[] = [];
      const facilitator = scriptedFacilitator(script, order);
      const server = await target.serve({ ...BASE, ...overrides, fetch: facilitator.fetch }, () => {
        order.push("handler");
        return HANDLER_BODY;
      });
      opened.push(server);
      return { server, calls: facilitator.calls, order };
    };

    /** Terms are identical in the header and the body (spec-notes #1), on every 402. */
    const expectTerms = async (response: Response, path: string): Promise<PaymentRequired> => {
      const header = must(response.headers.get(HEADER_PAYMENT_REQUIRED));
      const text = await response.text();
      expect(text).toBe(Buffer.from(header, "base64").toString("utf8"));
      const document = PaymentRequired.parse(JSON.parse(text));
      expect(document.accepts[0]).toEqual(REQUIREMENTS);
      expect(new URL(document.resource.url).pathname).toBe(path);
      return document;
    };

    const facilitatorBody = (document: Record<string, unknown>) => ({
      x402Version: 2,
      paymentPayload: document,
      paymentRequirements: REQUIREMENTS,
    });

    it("answers 402 with the terms when the payment header is absent", async () => {
      const { server, calls, order } = await start({ verify: jsonReply({ isValid: true }) });
      const response = await server.request("/paid/whales");

      expect(response.status).toBe(402);
      const document = await expectTerms(response, "/paid/whales");
      expect(document.error).toBe("PAYMENT-SIGNATURE header is required");
      expect(server.handlerCalls()).toBe(0);
      expect(calls).toEqual([]);
      expect(order).toEqual([]);
    });

    it("answers 400 with the header reason when PAYMENT-SIGNATURE is malformed, without calling the facilitator", async () => {
      const { server, calls } = await start({ verify: jsonReply({ isValid: true }) });
      // Lowercase on purpose: HTTP header names are case-insensitive.
      const response = await server.request("/paid/whales", { headers: { "payment-signature": "not base64!" } });

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "malformed PAYMENT-SIGNATURE", reason: "not_base64" });
      expect(server.handlerCalls()).toBe(0);
      expect(calls).toEqual([]);
    });

    it("answers 402 carrying the facilitator's reason when verify rejects the payment", async () => {
      const { server } = await start({ verify: jsonReply({ isValid: false, invalidReason: "insufficient_funds" }) });
      const response = await server.request("/paid/whales", {
        headers: { [HEADER_PAYMENT_SIGNATURE]: encodeHeader(paymentDocument()) },
      });

      expect(response.status).toBe(402);
      const document = await expectTerms(response, "/paid/whales");
      expect(document.error).toBe("insufficient_funds");
      expect(server.handlerCalls()).toBe(0);
    });

    it.each<[string, Script, string]>([
      ["unreachable", { verify: { throws: "connect ECONNREFUSED" } }, "unreachable"],
      ["HTTP 500", { verify: { status: 500, text: "upstream boom" } }, "http"],
      ["unreadable body", { verify: { status: 200, text: "<html>maintenance</html>" } }, "unparseable"],
      ["unexpected shape", { verify: jsonReply({ ok: "yes" }) }, "unparseable"],
      [
        "unable to check the payment",
        { verify: jsonReply({ isValid: false, invalidReason: "invalid_exact_sui_payload_verification_error" }) },
        "outage",
      ],
      [
        "unable to check the payment (older facilitator)",
        { verify: jsonReply({ isValid: false, invalidReason: "unexpected_verify_error" }) },
        "outage",
      ],
    ])("answers 503 + Retry-After when the facilitator is %s, never content", async (_name, script, kind) => {
      const { server } = await start(script);
      const response = await server.request("/paid/whales", {
        headers: { [HEADER_PAYMENT_SIGNATURE]: encodeHeader(paymentDocument()) },
      });

      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("5");
      expect(await response.json()).toEqual({ error: "facilitator unavailable", kind });
      expect(server.handlerCalls()).toBe(0);
    });

    it("strict: settles before the handler runs and reports the settlement in PAYMENT-RESPONSE", async () => {
      const document = paymentDocument();
      const { server, calls, order } = await start({
        verify: jsonReply({ isValid: true, payer: PAYER }),
        settle: jsonReply(SETTLE_OK),
      });
      // Mixed case on purpose: HTTP header names are case-insensitive.
      const response = await server.request("/paid/whales", {
        headers: { "Payment-Signature": encodeHeader(document) },
      });

      expect(response.status).toBe(200);
      expect(await response.text()).toBe(HANDLER_BODY);
      expect(decodeHeader(must(response.headers.get(HEADER_PAYMENT_RESPONSE)), SettleResponse)).toEqual(SETTLE_OK);
      expect(server.handlerCalls()).toBe(1);
      expect(order).toEqual(["/verify", "/settle", "handler"]);
      // Verbatim relay: keys this schema version strips are still on the wire.
      expect(calls).toEqual([
        { path: "/verify", body: facilitatorBody(document) },
        { path: "/settle", body: facilitatorBody(document) },
      ]);
    });

    it("strict: answers 402 with the settle reason and withholds the content when settlement fails", async () => {
      const { server } = await start({
        verify: jsonReply({ isValid: true, payer: PAYER }),
        settle: jsonReply({
          success: false,
          errorReason: "invalid_transaction_state",
          transaction: "",
          network: live.network,
        }),
      });
      const response = await server.request("/paid/whales", {
        headers: { [HEADER_PAYMENT_SIGNATURE]: encodeHeader(paymentDocument()) },
      });

      expect(response.status).toBe(402);
      const document = await expectTerms(response, "/paid/whales");
      expect(document.error).toBe("invalid_transaction_state");
      expect(server.handlerCalls()).toBe(0);
    });

    it("strict: answers 503 and withholds the content when settle cannot be reached", async () => {
      const { server, order } = await start({
        verify: jsonReply({ isValid: true, payer: PAYER }),
        settle: { throws: "socket hang up" },
      });
      const response = await server.request("/paid/whales", {
        headers: { [HEADER_PAYMENT_SIGNATURE]: encodeHeader(paymentDocument()) },
      });

      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("5");
      expect(server.handlerCalls()).toBe(0);
      expect(order).toEqual(["/verify", "/settle"]);
    });

    it("fast: serves the content after verify, settles afterwards, and reports the settlement only through onSettled", async () => {
      const document = paymentDocument();
      const settled: SettleResponse[] = [];
      const { server, calls, order } = await start(
        { verify: jsonReply({ isValid: true, payer: PAYER }), settle: jsonReply(SETTLE_OK) },
        { mode: "fast", onSettled: (settle) => settled.push(settle) },
      );
      const response = await server.request("/paid/whales", {
        headers: { [HEADER_PAYMENT_SIGNATURE]: encodeHeader(document) },
      });

      expect(response.status).toBe(200);
      expect(await response.text()).toBe(HANDLER_BODY);
      expect(response.headers.get(HEADER_PAYMENT_RESPONSE)).toBeNull();
      expect(server.handlerCalls()).toBe(1);
      await waitUntil(() => settled.length === 1);
      expect(order).toEqual(["/verify", "handler", "/settle"]);
      expect(calls[1]).toEqual({ path: "/settle", body: facilitatorBody(document) });
      expect(settled).toEqual([SETTLE_OK]);
    });

    it("redeems a payment that already settled: verify says invalid_transaction_state, settle reconstructs it", async () => {
      const settled: SettleResponse[] = [];
      const { server, order } = await start(
        {
          verify: jsonReply({ isValid: false, invalidReason: "invalid_transaction_state" }),
          settle: jsonReply(SETTLE_OK),
        },
        { onSettled: (settle) => settled.push(settle) },
      );
      const response = await server.request("/paid/whales", {
        headers: { [HEADER_PAYMENT_SIGNATURE]: encodeHeader(paymentDocument()) },
      });

      expect(response.status).toBe(200);
      expect(await response.text()).toBe(HANDLER_BODY);
      expect(decodeHeader(must(response.headers.get(HEADER_PAYMENT_RESPONSE)), SettleResponse)).toEqual(SETTLE_OK);
      expect(order).toEqual(["/verify", "/settle", "handler"]);
      expect(settled).toEqual([SETTLE_OK]);
    });

    it("fast: an already-settled payment is confirmed through settle before the handler runs", async () => {
      const { server, order } = await start(
        {
          verify: jsonReply({ isValid: false, invalidReason: "invalid_transaction_state" }),
          settle: jsonReply(SETTLE_OK),
        },
        { mode: "fast" },
      );
      const response = await server.request("/paid/whales", {
        headers: { [HEADER_PAYMENT_SIGNATURE]: encodeHeader(paymentDocument()) },
      });

      expect(response.status).toBe(200);
      expect(order).toEqual(["/verify", "/settle", "handler"]);
    });

    it("withholds the content when verify and settle both reject a stale transaction", async () => {
      const failures: { reason: string; payer: string | null; digest: string | null }[] = [];
      const { server, order } = await start(
        {
          verify: jsonReply({ isValid: false, invalidReason: "invalid_transaction_state" }),
          settle: jsonReply({
            success: false,
            errorReason: "invalid_transaction_state",
            payer: PAYER,
            transaction: DIGEST,
            network: live.network,
          }),
        },
        { onSettleFailure: (failure) => failures.push(failure) },
      );
      const response = await server.request("/paid/whales", {
        headers: { [HEADER_PAYMENT_SIGNATURE]: encodeHeader(paymentDocument()) },
      });

      expect(response.status).toBe(402);
      const document = await expectTerms(response, "/paid/whales");
      expect(document.error).toBe("invalid_transaction_state");
      expect(server.handlerCalls()).toBe(0);
      expect(order).toEqual(["/verify", "/settle"]);
      expect(failures).toEqual([{ reason: "invalid_transaction_state", payer: PAYER, digest: DIGEST }]);
    });

    it("fast: reports a failed settlement to onSettleFailure and still serves the content", async () => {
      const failures: { reason: string; payer: string | null; digest: string | null }[] = [];
      const { server } = await start(
        {
          verify: jsonReply({ isValid: true, payer: PAYER }),
          settle: jsonReply({
            success: false,
            errorReason: "invalid_transaction_state",
            payer: PAYER,
            transaction: "",
            network: live.network,
          }),
        },
        { mode: "fast", onSettleFailure: (failure) => failures.push(failure) },
      );
      const response = await server.request("/paid/whales", {
        headers: { [HEADER_PAYMENT_SIGNATURE]: encodeHeader(paymentDocument()) },
      });

      expect(response.status).toBe(200);
      expect(await response.text()).toBe(HANDLER_BODY);
      await waitUntil(() => failures.length === 1);
      expect(failures[0]).toEqual({ reason: "invalid_transaction_state", payer: PAYER, digest: null });
    });

    const settleAnswer = (errorReason: string, transaction = DIGEST): Reply =>
      jsonReply({ success: false, errorReason, payer: PAYER, transaction, network: live.network });
    const PENDING = settleAnswer("settlement_pending");

    const payOnce = async (settle: Reply[], overrides: Partial<SellerOptions> = {}) => {
      const settled: SettleResponse[] = [];
      const failures: { reason: string; payer: string | null; digest: string | null }[] = [];
      const started = await start(
        { verify: jsonReply({ isValid: true, payer: PAYER }), settle },
        { onSettled: (s) => settled.push(s), onSettleFailure: (f) => failures.push(f), ...overrides },
      );
      const document = paymentDocument();
      const response = await started.server.request("/paid/whales", {
        headers: { [HEADER_PAYMENT_SIGNATURE]: encodeHeader(document) },
      });
      return { ...started, document, response, settled, failures };
    };

    it.each<[string, Reply[], number, Record<string, unknown>]>([
      ["was refused", [settleAnswer("insufficient_funds", "")], 402, { errorReason: "insufficient_funds", transaction: "" }],
      ["stays pending", [PENDING, PENDING], 402, { errorReason: "settlement_pending", transaction: DIGEST }],
      ["does not match the offer", [jsonReply({ ...SETTLE_OK, amount: "1" })], 402, { errorReason: "unexpected_settle_error", transaction: DIGEST }],
      ["cannot be reached", [{ throws: "socket hang up" }], 503, { errorReason: "unexpected_settle_error", transaction: "" }],
      ["could not be attempted", [settleAnswer("unexpected_settle_error", "")], 503, { errorReason: "unexpected_settle_error", transaction: "" }],
    ])("strict: PAYMENT-RESPONSE reports the failure when the settlement %s", async (_name, settle, status, expected) => {
      const { response } = await payOnce(settle);

      expect(response.status).toBe(status);
      const header = decodeHeader(must(response.headers.get(HEADER_PAYMENT_RESPONSE)), SettleResponse);
      expect(header).toMatchObject({ success: false, network: live.network, ...expected });
    });

    it.each<[string, Reply]>([
      ["refuses the payment", jsonReply({ isValid: false, invalidReason: "invalid_payload" })],
      ["cannot be reached", { throws: "socket hang up" }],
    ])("sends no PAYMENT-RESPONSE when verify %s", async (_name, verify) => {
      const { server } = await start({ verify });
      const response = await server.request("/paid/whales", {
        headers: { [HEADER_PAYMENT_SIGNATURE]: encodeHeader(paymentDocument()) },
      });

      expect(response.headers.get(HEADER_PAYMENT_RESPONSE)).toBeNull();
    });

    it("strict: retries a pending settle once with the identical body and delivers when it succeeds", async () => {
      const { response, calls, order, document, settled, failures } = await payOnce([PENDING, jsonReply(SETTLE_OK)]);

      expect(response.status).toBe(200);
      expect(await response.text()).toBe(HANDLER_BODY);
      expect(decodeHeader(must(response.headers.get(HEADER_PAYMENT_RESPONSE)), SettleResponse)).toEqual(SETTLE_OK);
      expect(order).toEqual(["/verify", "/settle", "/settle", "handler"]);
      expect(calls.slice(1)).toEqual([
        { path: "/settle", body: facilitatorBody(document) },
        { path: "/settle", body: facilitatorBody(document) },
      ]);
      expect(settled).toEqual([SETTLE_OK]);
      expect(failures).toEqual([]);
    });

    it.each(["settlement_pending", "duplicate_settlement", "invalid_exact_sui_payload_already_executed"])(
      "strict: withholds the content and stays pending when the retried settle answers %s",
      async (reason) => {
        const { response, server, order, failures } = await payOnce([PENDING, settleAnswer(reason)]);

        expect(response.status).toBe(402);
        expect((await expectTerms(response, "/paid/whales")).error).toBe("settlement_pending");
        expect(server.handlerCalls()).toBe(0);
        expect(order).toEqual(["/verify", "/settle", "/settle"]);
        expect(failures).toEqual([{ reason: "settlement_pending", payer: PAYER, digest: DIGEST }]);
      },
    );

    it.each<[string, string]>([
      ["duplicate_settlement", DIGEST],
      ["settlement_pending", ""],
    ])("does not retry or deliver on %s with digest %j", async (reason, transaction) => {
      const { response, server, order } = await payOnce([settleAnswer(reason, transaction)]);

      expect(response.status).toBe(402);
      expect((await expectTerms(response, "/paid/whales")).error).toBe(reason);
      expect(server.handlerCalls()).toBe(0);
      expect(order).toEqual(["/verify", "/settle"]);
    });

    it("strict: answers 503 + Retry-After and withholds the content when settle could not be attempted", async () => {
      const { response, server, order, failures } = await payOnce([settleAnswer("unexpected_settle_error", "")]);

      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("5");
      expect(await response.json()).toEqual({ error: "facilitator unavailable", kind: "outage" });
      expect(server.handlerCalls()).toBe(0);
      expect(order).toEqual(["/verify", "/settle"]);
      expect(failures).toEqual([{ reason: "unexpected_settle_error", payer: PAYER, digest: null }]);
    });

    it("strict: a retried success that does not match the offer is withheld", async () => {
      const { response, server, failures } = await payOnce([PENDING, jsonReply({ ...SETTLE_OK, amount: "1" })]);

      expect(response.status).toBe(402);
      expect(server.handlerCalls()).toBe(0);
      expect(failures).toEqual([{ reason: "settlement_mismatch", payer: PAYER, digest: DIGEST }]);
    });

    it("strict: stays pending when the retry fails without a digest", async () => {
      const { response, server, order, failures } = await payOnce([PENDING, settleAnswer("unexpected_settle_error", "")]);

      expect(response.status).toBe(402);
      expect((await expectTerms(response, "/paid/whales")).error).toBe("settlement_pending");
      expect(server.handlerCalls()).toBe(0);
      expect(order).toEqual(["/verify", "/settle", "/settle"]);
      expect(failures).toEqual([{ reason: "settlement_pending", payer: PAYER, digest: DIGEST }]);
    });

    it("strict: answers 503 and keeps the digest on record when the retry cannot be reached", async () => {
      const { response, server, failures } = await payOnce([PENDING, { throws: "socket hang up" }]);

      expect(response.status).toBe(503);
      expect(server.handlerCalls()).toBe(0);
      expect(failures).toEqual([{ reason: "settlement_pending", payer: PAYER, digest: DIGEST }]);
    });

    it.each(["strict", "fast"] as const)(
      "%s: delivers a resent payment that verify calls already executed when settle confirms it",
      async (mode) => {
        const { server, order } = await start(
          {
            verify: jsonReply({ isValid: false, invalidReason: "invalid_exact_sui_payload_already_executed" }),
            settle: jsonReply(SETTLE_OK),
          },
          { mode },
        );
        const response = await server.request("/paid/whales", {
          headers: { [HEADER_PAYMENT_SIGNATURE]: encodeHeader(paymentDocument()) },
        });

        expect(response.status).toBe(200);
        expect(order).toEqual(["/verify", "/settle", "handler"]);
      },
    );

    it.each(["strict", "fast"] as const)(
      "%s: withholds the content from an already executed payment that settle calls a duplicate",
      async (mode) => {
        const { server, order } = await start(
          {
            verify: jsonReply({ isValid: false, invalidReason: "invalid_exact_sui_payload_already_executed" }),
            settle: settleAnswer("duplicate_settlement"),
          },
          { mode },
        );
        const response = await server.request("/paid/whales", {
          headers: { [HEADER_PAYMENT_SIGNATURE]: encodeHeader(paymentDocument()) },
        });

        expect(response.status).toBe(402);
        expect((await expectTerms(response, "/paid/whales")).error).toBe("duplicate_settlement");
        expect(server.handlerCalls()).toBe(0);
        expect(order).toEqual(["/verify", "/settle"]);
      },
    );

    it("fast: retries a pending settle and reports only the success", async () => {
      const { response, order, settled, failures } = await payOnce([PENDING, jsonReply(SETTLE_OK)], { mode: "fast" });

      expect(response.status).toBe(200);
      await waitUntil(() => settled.length === 1);
      expect(order).toEqual(["/verify", "handler", "/settle", "/settle"]);
      expect(failures).toEqual([]);
    });

    it.each<[string, Reply]>([
      ["is still pending", PENDING],
      ["cannot be reached", { throws: "socket hang up" }],
    ])("fast: reports the pending settlement once when the retry %s", async (_name, retry) => {
      const { order, settled, failures } = await payOnce([PENDING, retry], { mode: "fast" });

      await waitUntil(() => failures.length === 1 && order.length === 4);
      expect(failures).toEqual([{ reason: "settlement_pending", payer: PAYER, digest: DIGEST }]);
      expect(settled).toEqual([]);
    });

    it("relays a payment whose accepted terms name another network — the facilitator decides, not the seller", async () => {
      const document = paymentDocument("sui:mainnet");
      const { server, calls } = await start({
        verify: jsonReply({ isValid: false, invalidReason: "invalid_payment_requirements" }),
      });
      const response = await server.request("/paid/whales", {
        headers: { [HEADER_PAYMENT_SIGNATURE]: encodeHeader(document) },
      });

      expect(calls).toEqual([{ path: "/verify", body: facilitatorBody(document) }]);
      expect(response.status).toBe(402);
      expect((await expectTerms(response, "/paid/whales")).error).toBe("invalid_payment_requirements");
      expect(server.handlerCalls()).toBe(0);
    });
  });
}
