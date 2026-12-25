import { describe, expect, it, vi } from "vitest";
import {
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  MemoryAnswerStore,
  PaymentPayload,
  cookiesToAdd,
  createSavedAnswers,
  decodeHeader,
  createSeller,
  encodeHeader,
  handlePayment,
  type PaymentRecord,
  type SavedAnswerRequest,
  type SavedAnswersOptions,
  type SellerOptions,
  type SettleResponse,
} from "../src/index.js";
import { createFacilitator, sellerOptions, signedHeader } from "./saved-answers-conformance.js";

const ID = "pay_7d5d747be160e280504c099d984bcfe0";
const OTHER_ID = "pay_00000000000000000000000000000000";
const TRANSACTION = Buffer.from("signed transaction bytes").toString("base64");
const OTHER_TRANSACTION = Buffer.from("another transaction").toString("base64");
const DIGEST = "H92fjFyJdeB9hPZc3MDYWW962faJLXpGWsyG1oGqRmF4";
const ACCEPTED = {
  scheme: "exact",
  network: "sui:testnet",
  amount: "10000",
  asset: "0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC",
  payTo: "0x43a5782881f7ae4584fb7a3d9d9b3cd3440ed634a67301de5e45f734505e8e7d",
  maxTimeoutSeconds: 60,
};

const payment = (id: string | null = ID, transaction = TRANSACTION): string =>
  encodeHeader({
    x402Version: 2,
    accepted: ACCEPTED,
    payload: { transaction, signature: "YnV5ZXI=" },
    ...(id === null
      ? {}
      : { extensions: { "payment-identifier": { info: { required: false, id }, schema: {} } } }),
  });

const request = (overrides: Partial<SavedAnswerRequest> & { body?: string } = {}): SavedAnswerRequest => ({
  method: "GET",
  url: "https://seller.test/paid/a",
  paymentSignature: payment(),
  readBody: async () => new TextEncoder().encode(overrides.body ?? ""),
  ...overrides,
});

const settleHeader = (settle: Record<string, unknown>) => ({
  [HEADER_PAYMENT_RESPONSE]: encodeHeader({ transaction: DIGEST, network: "sui:testnet", ...settle }),
});
const paid = (body = "content", headers: Record<string, string> = {}): Response =>
  new Response(body, { status: 200, headers: { ...settleHeader({ success: true }), ...headers } });
const refused = (error: string): Response =>
  new Response("{}", {
    status: 402,
    headers: {
      [HEADER_PAYMENT_REQUIRED]: encodeHeader({
        x402Version: 2,
        error,
        resource: { url: "https://seller.test/paid/a" },
        accepts: [ACCEPTED],
      }),
    },
  });
const settleFailed = (errorReason: string, transaction = DIGEST): Response =>
  new Response("{}", { status: 402, headers: settleHeader({ success: false, errorReason, transaction }) });
const PERMANENT = { state: "unresolved", expiresAt: null };
const TEMPORARY = { state: "unresolved", expiresAt: expect.any(Number) };

const setup = (options: SavedAnswersOptions = {}) => {
  const store = new MemoryAnswerStore();
  const answers = createSavedAnswers({ store, ...options });
  const unresolved = () => store.unresolved();
  return { store, answers, unresolved };
};

describe("saved answers: resending a payment", () => {
  it("returns the same answer without running the seller again", async () => {
    const { answers } = setup();
    const run = vi.fn(async () => paid("content", { "content-type": "text/plain", "x-shop": "1" }));
    const first = await answers.handle(request(), run);
    const second = await answers.handle(request(), run);
    expect(run).toHaveBeenCalledTimes(1);
    expect(await first.text()).toBe("content");
    expect(second.status).toBe(200);
    expect(await second.text()).toBe("content");
    expect(second.headers.get("x-shop")).toBe("1");
    expect(second.headers.get(HEADER_PAYMENT_RESPONSE)).toBe(first.headers.get(HEADER_PAYMENT_RESPONSE));
  });

  it("marks both answers as private and not storable", async () => {
    const { answers } = setup();
    const run = async () => paid("content", { "cache-control": "public, max-age=60" });
    for (const answer of [await answers.handle(request(), run), await answers.handle(request(), run)])
      expect(answer.headers.get("cache-control")).toBe("private, no-store");
  });

  it("recognises the payment when its header is encoded differently", async () => {
    const { answers } = setup();
    const run = vi.fn(async () => paid());
    await answers.handle(request(), run);
    const document: Record<string, unknown> = JSON.parse(Buffer.from(payment(), "base64").toString());
    const reordered = encodeHeader(Object.fromEntries(Object.entries(document).reverse()));
    expect(reordered).not.toBe(payment());
    expect((await answers.handle(request({ paymentSignature: reordered }), run)).status).toBe(200);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("shares one run between two simultaneous requests", async () => {
    const { answers } = setup();
    const run = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return paid();
    });
    const both = await Promise.all([answers.handle(request(), run), answers.handle(request(), run)]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(await Promise.all(both.map((r) => r.text()))).toEqual(["content", "content"]);
  });

  it("keeps a paid redirect", async () => {
    const { answers, unresolved } = setup();
    const run = vi.fn(
      async () => new Response(null, { status: 302, headers: { location: "/file", ...settleHeader({ success: true }) } })
    );
    await answers.handle(request(), run);
    const again = await answers.handle(request(), run);
    expect([again.status, again.headers.get("location")]).toEqual([302, "/file"]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(unresolved()).toEqual([]);
  });

  it("keeps an answer without a body", async () => {
    const { answers } = setup();
    const run = vi.fn(async () => new Response(null, { status: 204, headers: settleHeader({ success: true }) }));
    await answers.handle(request(), run);
    expect((await answers.handle(request(), run)).status).toBe(204);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("saved answers: who may collect one", () => {
  it.each([
    ["without an ID", payment(null)],
    ["with another ID", payment(OTHER_ID)],
  ])("does not give the answer to a payment copied from chain %s", async (_, copied) => {
    const { answers } = setup();
    await answers.handle(request(), async () => paid("secret"));
    const run = vi.fn(async () => refused("invalid_exact_sui_payload_already_executed"));
    const answer = await answers.handle(request({ paymentSignature: copied }), run);
    expect(run).toHaveBeenCalledTimes(1);
    expect(answer.status).toBe(402);
    expect(await answer.text()).not.toContain("secret");
  });

  it.each([
    ["another page", { url: "https://seller.test/paid/b" }],
    ["another query", { url: "https://seller.test/paid/a?x=1" }],
    ["another method", { method: "POST" }],
    ["another body", { body: "changed" }],
    ["another transaction", { paymentSignature: payment(ID, OTHER_TRANSACTION) }],
  ])("refuses the same ID with %s", async (_, change) => {
    const { answers } = setup();
    await answers.handle(request(), async () => paid("secret"));
    const run = vi.fn(async () => paid("other"));
    const answer = await answers.handle(request(change), run);
    expect(answer.status).toBe(409);
    expect(await answer.text()).not.toContain("secret");
    expect(run).not.toHaveBeenCalled();
  });

  it("refuses another page while the first request still runs", async () => {
    const { answers } = setup();
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const first = answers.handle(request(), async () => {
      await gate;
      return paid();
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const run = vi.fn(async () => paid());
    const second = answers.handle(request({ url: "https://seller.test/paid/b" }), run);
    release();
    expect((await second).status).toBe(409);
    expect((await first).status).toBe(200);
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ["no payment", null],
    ["an unreadable payment", "%%%"],
    ["an ID that is too short", payment("short")],
    ["an ID with forbidden characters", payment("pay_7d5d747be160 e280504c")],
  ])("runs the seller and records nothing for %s", async (_, paymentSignature) => {
    const { answers, unresolved } = setup();
    const run = vi.fn(async () => paid());
    await answers.handle(request({ paymentSignature }), run);
    await answers.handle(request({ paymentSignature }), run);
    expect(run).toHaveBeenCalledTimes(2);
    expect(unresolved()).toEqual([]);
  });
});

describe("saved answers: payments with no clear outcome", () => {
  it.each([
    ["a pending settlement", async () => settleFailed("settlement_pending")],
    ["a settle call that failed on the way", async () => settleFailed("fetch failed", "")],
    ["an unexpected settle error", async () => settleFailed("unexpected_settle_error", "")],
    ["a refusal that names an executed transaction", async () => settleFailed("invalid_exact_sui_payload_value_mismatch")],
    ["a settlement header it cannot read", async () => new Response("{}", { status: 402, headers: { [HEADER_PAYMENT_RESPONSE]: "%%%" } })],
    ["a paid request whose handler failed", async () => new Response("", { status: 500, headers: settleHeader({ success: true }) })],
  ])("keeps a record of %s until the seller deletes it", async (_, run) => {
    const { answers, unresolved } = setup();
    await answers.handle(request(), run);
    expect(unresolved()).toMatchObject([{ ...PERMANENT, method: "GET", path: "/paid/a", transaction: TRANSACTION }]);
  });

  it.each([
    ["a duplicate settlement", async () => settleFailed("duplicate_settlement")],
    ["a payment settled before", async () => settleFailed("invalid_exact_sui_payload_already_executed", "")],
    ["a stale transaction", async () => settleFailed("invalid_transaction_state", "")],
    ["a transaction the chain refused", async () => settleFailed("transaction_failed")],
    ["a 402 without terms or settlement", async () => new Response("{}", { status: 402 })],
    ["a server error without a settlement", async () => new Response("{}", { status: 503 })],
  ])("keeps a record of %s for a limited time", async (_, run) => {
    const { answers, unresolved } = setup();
    await answers.handle(request(), run);
    expect(unresolved()).toMatchObject([TEMPORARY]);
  });

  it("keeps a permanent record permanent when the resend is less clear", async () => {
    const { answers, unresolved } = setup();
    await answers.handle(request(), async () => settleFailed("settlement_pending"));
    for (const run of [
      async () => settleFailed("duplicate_settlement"),
      async () => settleFailed("insufficient_funds", ""),
      async () => new Response("{}", { status: 503 }),
    ]) {
      await answers.handle(request(), run);
      expect(unresolved()).toMatchObject([PERMANENT]);
    }
  });

  it("lets only one of two instances retry an unresolved payment", async () => {
    const { store, answers, unresolved } = setup();
    await answers.handle(request(), async () => settleFailed("settlement_pending"));
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const first = answers.handle(request(), async () => {
      await gate;
      return paid();
    });
    await vi.waitFor(() => expect(unresolved()).toEqual([]));
    const run = vi.fn(async () => settleFailed("duplicate_settlement"));
    const other = createSavedAnswers({ store });
    expect((await other.handle(request(), run)).status).toBe(503);
    release();
    expect((await first).status).toBe(200);
    expect(await (await other.handle(request(), run)).text()).toBe("content");
    expect(run).not.toHaveBeenCalled();
  });

  it("does not list a payment whose request still runs", async () => {
    const { answers, unresolved } = setup();
    const run = vi.fn(() => new Promise<Response>(() => {}));
    void answers.handle(request(), run);
    await vi.waitFor(() => expect(run).toHaveBeenCalled());
    expect(unresolved()).toEqual([]);
  });

  it("keeps a record when the seller throws, and passes the error on", async () => {
    const { answers, unresolved } = setup();
    const run = async () => {
      throw new Error("boom");
    };
    await expect(answers.handle(request(), run)).rejects.toThrow("boom");
    expect(unresolved()).toHaveLength(1);
  });

  it("keeps a settled payment for good when its answer breaks off, whoever settled it", async () => {
    const { answers, unresolved } = setup();
    const body = new ReadableStream({ pull: (controller) => controller.error(new Error("cut off")) });
    const run = async () => new Response(body, { headers: settleHeader({ success: true }) });
    await expect(answers.handle(request({ origin: {} }), run)).rejects.toThrow("cut off");
    expect(unresolved()).toMatchObject([PERMANENT]);
  });

  it("lets a resend reach the seller and saves the answer if it succeeds", async () => {
    const { answers, unresolved } = setup();
    await answers.handle(request(), async () => settleFailed("settlement_pending"));
    const run = vi.fn(async () => paid());
    expect((await answers.handle(request(), run)).status).toBe(200);
    expect((await answers.handle(request(), run)).status).toBe(200);
    expect(run).toHaveBeenCalledTimes(1);
    expect(unresolved()).toEqual([]);
  });

  it("keeps the record when the resend is refused as already executed", async () => {
    const { answers, unresolved } = setup();
    await answers.handle(request(), async () => settleFailed("settlement_pending"));
    const answer = await answers.handle(request(), async () => refused("invalid_exact_sui_payload_already_executed"));
    expect(answer.status).toBe(402);
    expect(unresolved()).toHaveLength(1);
  });

  it.each([
    ["a payment refused before settlement", async () => refused("invalid_exact_sui_payload_signature")],
    ["a payment refused at settlement", async () => settleFailed("insufficient_funds", "")],
    ["a request the handler rejected unpaid", async () => new Response("", { status: 404 })],
    ["a free route", async () => new Response("free")],
  ])("forgets %s", async (_, run) => {
    const { answers, unresolved } = setup();
    await answers.handle(request(), run);
    expect(unresolved()).toEqual([]);
    const again = vi.fn(async () => paid());
    await answers.handle(request(), again);
    expect(again).toHaveBeenCalledTimes(1);
  });

  it("answers 503 for a payment another process started and never finished", async () => {
    const { store } = setup();
    const crashed = createSavedAnswers({ store });
    const crash = vi.fn(() => new Promise<Response>(() => {}));
    void crashed.handle(request(), crash);
    await vi.waitFor(() => expect(crash).toHaveBeenCalled());
    const run = vi.fn(async () => paid());
    const answer = await createSavedAnswers({ store }).handle(request(), run);
    expect(answer.status).toBe(503);
    expect(answer.headers.get("retry-after")).toBe("5");
    expect(run).not.toHaveBeenCalled();
  });
});

describe("saved answers: storage", () => {
  it("delivers the paid answer and keeps the record when saving fails", async () => {
    const store = new MemoryAnswerStore();
    store.finish = async () => {
      throw new Error("disk full");
    };
    const onStoreError = vi.fn();
    const answers = createSavedAnswers({ store, onStoreError });
    const answer = await answers.handle(request(), async () => paid());
    expect(await answer.text()).toBe("content");
    expect(onStoreError).toHaveBeenCalledTimes(1);
    const run = vi.fn(async () => paid());
    expect((await answers.handle(request(), run)).status).toBe(503);
    expect(run).not.toHaveBeenCalled();
  });

  it("does not take a payment it cannot record", async () => {
    const store = new MemoryAnswerStore();
    store.claim = async () => {
      throw new Error("offline");
    };
    const run = vi.fn(async () => paid());
    const answer = await createSavedAnswers({ store, onStoreError: () => {} }).handle(request(), run);
    expect(answer.status).toBe(503);
    expect(run).not.toHaveBeenCalled();
  });

  it("delivers an answer over the size limit once, without saving it", async () => {
    const { answers, unresolved } = setup({ maxAnswerBytes: 4 });
    const run = vi.fn(async () => paid("too large"));
    expect(await (await answers.handle(request(), run)).text()).toBe("too large");
    expect((await answers.handle(request(), run)).status).toBe(409);
    expect(run).toHaveBeenCalledTimes(1);
    expect(unresolved()).toEqual([]);
  });

  it("forgets a saved answer after it expires", async () => {
    let now = 1_000;
    const store = new MemoryAnswerStore({ now: () => now });
    const answers = createSavedAnswers({ store, ttlMs: 100, now: () => now });
    const run = vi.fn(async () => paid());
    await answers.handle(request(), run);
    now += 99;
    await answers.handle(request(), run);
    expect(run).toHaveBeenCalledTimes(1);
    now += 1;
    await answers.handle(request(), run);
    expect(run).toHaveBeenCalledTimes(2);
  });

  const transactionOf = (n: number) => Buffer.from(`transaction ${n}`).toString("base64");
  const sender = (maxRecords: number) => {
    const store = new MemoryAnswerStore({ maxRecords });
    const answers = createSavedAnswers({ store, onStoreError: () => {} });
    const send = (n: number, run: () => Promise<Response>, transaction = transactionOf(n)) =>
      answers.handle(request({ paymentSignature: payment(`pay_${String(n).padStart(16, "0")}`, transaction) }), run);
    return { store, send };
  };

  it("drops the oldest saved answer only for a newer one", async () => {
    const { send } = sender(2);
    const run = vi.fn(async () => paid());
    for (const n of [1, 2]) await send(n, run);
    await send(3, async () => refused("invalid_payload"));
    await send(4, async () => new Response("{}", { status: 503 }));
    await send(1, run);
    await send(2, run);
    expect(run).toHaveBeenCalledTimes(2);
    await send(5, run);
    await send(2, run);
    expect(run).toHaveBeenCalledTimes(3);
    await send(1, run);
    expect(run).toHaveBeenCalledTimes(4);
  });

  it("refuses new payments when full of payments the seller must check, and keeps those", async () => {
    const { store, send } = sender(2);
    for (const n of [1, 2]) await send(n, async () => settleFailed("settlement_pending"));
    const run = vi.fn(async () => paid());
    expect((await send(3, run)).status).toBe(503);
    expect(run).not.toHaveBeenCalled();
    expect(store.unresolved()).toHaveLength(2);
    expect((await send(1, run)).status).toBe(200);
  });

  it.each([
    ["one settled payment under many IDs", async () => settleFailed("duplicate_settlement")],
    ["stale payments the chain refused", async () => settleFailed("transaction_failed")],
    ["payments sent while the facilitator is down", async () => new Response("{}", { status: 503 })],
  ])("does not fill up with %s", async (_, junk) => {
    const { store, send } = sender(2);
    for (const n of [1, 2, 3, 4, 5]) await send(n, junk);
    expect(store.unresolved()).toHaveLength(2);
    expect((await send(6, async () => paid())).status).toBe(200);
  });

  it("keeps one permanent record per transaction, whatever the ID", async () => {
    const { store, send } = sender(2);
    const sameTransaction = [TRANSACTION, `${TRANSACTION.slice(0, 4)}\n${TRANSACTION.slice(4)}`, TRANSACTION];
    for (const [n, transaction] of sameTransaction.entries())
      await send(n, async () => settleFailed("fetch failed", ""), transaction);
    expect(store.unresolved()).toMatchObject([{ ...PERMANENT, transaction: TRANSACTION }]);
    expect((await send(6, async () => paid())).status).toBe(200);
  });

  it("still accepts payments when running and unresolved ones together reach the limit", async () => {
    const { send } = sender(2);
    await send(1, async () => settleFailed("settlement_pending"));
    const run = vi.fn(() => new Promise<Response>(() => {}));
    void send(2, run);
    await vi.waitFor(() => expect(run).toHaveBeenCalled());
    expect((await send(3, async () => paid())).status).toBe(200);
  });

  it("never replaces a finished record", async () => {
    const { store, answers } = setup();
    const finish = vi.spyOn(store, "finish");
    await answers.handle(request(), async () => paid());
    const [saved] = finish.mock.calls[0] ?? [];
    if (saved === undefined) throw new Error("nothing was saved");
    await store.finish({ ...saved, state: "unresolved", answer: null, expiresAt: null });
    expect(store.unresolved()).toEqual([]);
    expect(await store.claim({ ...saved, state: "started", answer: null })).toMatchObject({
      isClaimed: false,
      previous: { state: "saved" },
    });
  });

  it("stores neither the payment ID nor the signature", async () => {
    const { answers, unresolved } = setup();
    await answers.handle(request(), async () => settleFailed("settlement_pending"));
    const stored = JSON.stringify(unresolved());
    expect(stored).not.toContain(ID);
    expect(stored).not.toContain("YnV5ZXI=");
  });
});

describe("saved answers: telling buyers to send an ID", () => {
  const extensionsOf = (response: Response): Record<string, unknown> =>
    JSON.parse(Buffer.from(response.headers.get(HEADER_PAYMENT_REQUIRED) ?? "", "base64").toString()).extensions;

  it("adds the payment-identifier extension to a 402 and leaves the terms alone", async () => {
    const { answers } = setup();
    const original = refused("PAYMENT-SIGNATURE header is required");
    const before = JSON.parse(Buffer.from(original.headers.get(HEADER_PAYMENT_REQUIRED) ?? "", "base64").toString());
    const answer = await answers.handle(request({ paymentSignature: null }), async () => original);
    expect(extensionsOf(answer)).toMatchObject({ "payment-identifier": { info: { required: false } } });
    const after = JSON.parse(Buffer.from(answer.headers.get(HEADER_PAYMENT_REQUIRED) ?? "", "base64").toString());
    expect({ ...after, extensions: undefined }).toEqual({ ...before, extensions: undefined });
  });

  it("keeps the declaration a seller already made", async () => {
    const { answers } = setup();
    const declared = { "payment-identifier": { info: { required: true }, schema: {} }, other: { a: 1 } };
    const original = new Response("{}", {
      status: 402,
      headers: {
        [HEADER_PAYMENT_REQUIRED]: encodeHeader({
          x402Version: 2,
          resource: { url: "https://seller.test/paid/a" },
          accepts: [ACCEPTED],
          extensions: declared,
        }),
      },
    });
    const answer = await answers.handle(request({ paymentSignature: null }), async () => original);
    expect(extensionsOf(answer)).toEqual(declared);
  });
});

describe("cookiesToAdd", () => {
  it("leaves out saved cookies that the current response sets again", () => {
    expect(cookiesToAdd(["session=1; Path=/", "ticket=abc"], ["session=2"])).toEqual(["ticket=abc"]);
  });
});

describe("saved answers: rerunning a failed handler", () => {
  const paymentSignature = signedHeader();
  const url = "https://seller.test/paid/a";
  const failed = () => new Response("down", { status: 503 });
  const done = () => new Response("content");

  const setup = (options: SavedAnswersOptions = {}) => {
    const facilitator = createFacilitator();
    const store = new MemoryAnswerStore();
    const answers = createSavedAnswers({ store, shouldRerunFailedHandler: true, ...options });
    const seller = createSeller(sellerOptions(facilitator));
    const handler = vi.fn<() => Response | Promise<Response>>(failed);
    const send = (terms: Partial<SellerOptions> = {}, header = paymentSignature) => {
      const origin = {};
      const paywall = Object.keys(terms).length === 0 ? seller : createSeller({ ...sellerOptions(facilitator), ...terms });
      return answers.handle(request({ paymentSignature: header, origin }), async () => {
        const decision = await handlePayment(paywall, { url, paymentSignature: header }, origin);
        if (decision.kind === "respond")
          return Response.json(decision.body, { status: decision.status, headers: decision.headers });
        const answer = await handler();
        for (const [name, value] of Object.entries(decision.headers)) answer.headers.set(name, value);
        return answer;
      });
    };
    return { store, answers, facilitator, handler, send };
  };

  it.each([
    ["payee", { payTo: `0x${"1".repeat(64)}` }],
    ["amount", { amount: "20000" }],
    ["coin", { asset: "0x2::sui::SUI" }],
  ])("does not rerun behind a seller with another %s", async (_, terms) => {
    const { send, store, handler } = setup();
    await send();
    handler.mockImplementation(done);
    expect((await send(terms)).status).toBe(402);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(store.unresolved()).toHaveLength(1);
    expect((await send()).status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("lets only one of two stacked paywalls skip the facilitator", async () => {
    const facilitator = createFacilitator();
    const seller = createSeller(sellerOptions(facilitator));
    const answers = createSavedAnswers({ shouldRerunFailedHandler: true });
    const decisions: string[] = [];
    const run = async () => {
      const origin = {};
      return answers.handle(request({ paymentSignature, origin }), async () => {
        const first = await handlePayment(seller, { url, paymentSignature }, origin);
        decisions.push(first.kind);
        if (decisions.length > 1)
          decisions.push((await handlePayment(seller, { url, paymentSignature }, origin)).kind);
        return new Response("down", { status: 503, headers: first.headers });
      });
    };
    await run();
    await run();
    expect(decisions).toEqual(["fulfill", "fulfill", "respond"]);
  });

  it("does not report a settlement again", async () => {
    const onSettled = vi.fn<(settle: SettleResponse) => void>();
    const { send, handler } = setup();
    await send({ onSettled });
    handler.mockImplementation(done);
    expect((await send({ onSettled })).status).toBe(200);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it("does not record a rerun in fast mode", async () => {
    const { send, handler, store } = setup();
    await send({ mode: "fast" });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(store.unresolved()).toMatchObject([{ rerun: null }]);
  });

  it("keeps the run count through a resend that never reaches the paywall", async () => {
    const { send, answers, store } = setup();
    await send();
    const before = store.unresolved()[0]?.rerun;
    expect(before).toMatchObject({ runs: 1 });
    await answers.handle(request({ paymentSignature, origin: {} }), async () => new Response("", { status: 401 }));
    await expect(
      answers.handle(request({ paymentSignature, origin: {} }), async () => {
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");
    expect(store.unresolved()).toMatchObject([{ expiresAt: null, rerun: before }]);
  });

  const copy = encodeHeader({
    ...decodeHeader(paymentSignature, PaymentPayload),
    extensions: { "payment-identifier": { info: { required: false, id: OTHER_ID }, schema: {} } },
  });

  it("keeps the right to rerun when another ID holds the same transaction", async () => {
    const { send, answers, store, handler } = setup();
    await answers.handle(request({ paymentSignature: copy }), async () => settleFailed("fetch failed", ""));
    await send();
    expect(store.unresolved()).toHaveLength(2);
    handler.mockImplementation(done);
    expect((await send()).status).toBe(200);
    expect(store.unresolved()).toHaveLength(1);
  });

  it("keeps a buyer who paid on the list when another ID gets the answer", async () => {
    const { answers, store } = setup();
    await answers.handle(request(), async () => settleFailed("settlement_pending"));
    const [buyer] = store.unresolved();
    const samePayment = payment(OTHER_ID);
    expect((await answers.handle(request({ paymentSignature: samePayment }), async () => paid())).status).toBe(200);
    expect(store.unresolved()).toEqual([buyer]);
  });

  it("lists a transaction once when several IDs were told it settled", async () => {
    const store = new MemoryAnswerStore();
    const rerun = { settlement: "s", terms: "t", runs: 1, deadline: Date.now() + 1000 };
    for (const key of ["first", "second", "third"]) {
      const record: PaymentRecord = {
        key,
        fingerprint: key,
        state: "started",
        method: "GET",
        path: "/paid/a",
        transaction: TRANSACTION,
        startedAt: 0,
        expiresAt: null,
        answer: null,
        rerun: null,
      };
      await store.claim(record);
      await store.finish({ ...record, state: "unresolved", rerun });
    }
    expect(store.unresolved()).toMatchObject([{ key: "first" }]);
  });
});
