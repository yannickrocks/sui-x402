import { ExactSuiScheme } from "@mysten-incubation/x402-sui/exact/server";
import {
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  MemoryAnswerStore,
  encodeHeader,
} from "@sui-x402/core";
import { type FacilitatorClient, x402ResourceServer } from "@x402/core/server";
import { paymentMiddleware } from "@x402/hono";
import { Hono, type MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import { describe, expect, it } from "vitest";
import { savedAnswers, x402 } from "../src/index.js";

const NETWORK = "sui:testnet";
const PAY_TO = "0x43a5782881f7ae4584fb7a3d9d9b3cd3440ed634a67301de5e45f734505e8e7d";
const ASSET = "0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC";
const ID = "pay_7d5d747be160e280504c099d984bcfe0";
const OTHER_ID = "pay_00000000000000000000000000000000";
const ORIGIN = "https://seller.test";

type Settlement = "success" | "settlement_pending";

const createFacilitator = (script: Settlement[] = []) => {
  const executed = new Set<string>();
  const answered = new Set<string>();
  let settleCalls = 0;
  const transactionOf = (payload: { payload: Record<string, unknown> }) => String(payload.payload["transaction"]);
  const client: FacilitatorClient = {
    getSupported: async () => ({
      kinds: [{ x402Version: 2, scheme: "exact", network: NETWORK }],
      extensions: [],
      signers: {},
    }),
    verify: async (payload) =>
      executed.has(transactionOf(payload))
        ? { isValid: false, invalidReason: "invalid_exact_sui_payload_already_executed" }
        : { isValid: true, payer: PAY_TO },
    settle: async (payload) => {
      settleCalls += 1;
      const transaction = transactionOf(payload);
      const next = script.shift() ?? "success";
      executed.add(transaction);
      if (next === "settlement_pending")
        return { success: false, errorReason: next, transaction, network: NETWORK };
      if (answered.has(transaction))
        return { success: false, errorReason: "duplicate_settlement", transaction, network: NETWORK };
      answered.add(transaction);
      return { success: true, transaction, network: NETWORK, payer: PAY_TO };
    },
  };
  const overHttp: typeof globalThis.fetch = async (input, init) => {
    const { paymentPayload, paymentRequirements } = JSON.parse(String(init?.body));
    const answer = String(input).endsWith("/verify")
      ? await client.verify(paymentPayload, paymentRequirements)
      : await client.settle(paymentPayload, paymentRequirements);
    return Response.json(answer);
  };
  return { client, overHttp, settleCalls: () => settleCalls };
};

type Facilitator = ReturnType<typeof createFacilitator>;

const accepts = { scheme: "exact", network: NETWORK, payTo: PAY_TO, price: { amount: "10000", asset: ASSET } } as const;

const paywalls = {
  "@x402/hono": ({ client }: Facilitator): MiddlewareHandler =>
    paymentMiddleware(
      { "GET /paid/a": { accepts }, "GET /paid/b": { accepts }, "POST /paid/echo": { accepts } },
      new x402ResourceServer(client).register("sui:*", new ExactSuiScheme())
    ),
  "@sui-x402/hono": ({ overHttp }: Facilitator): MiddlewareHandler =>
    x402({ payTo: PAY_TO, amount: "10000", asset: ASSET, network: NETWORK, facilitator: "https://facilitator.test", fetch: overHttp }),
};

describe.each(Object.entries(paywalls))("savedAnswers in front of %s", (name, createPaywall) => {
  const setup = (script: Settlement[] = []) => {
    const facilitator = createFacilitator(script);
    const store = new MemoryAnswerStore();
    let handlerRuns = 0;
    const app = new Hono();
    app.use("/paid/*", savedAnswers({ store }));
    app.use("/paid/*", createPaywall(facilitator));
    app.get("/paid/:page", (c) => {
      handlerRuns += 1;
      return c.json({ page: c.req.param("page"), run: handlerRuns });
    });
    app.post("/paid/echo", async (c) => c.json(await c.req.json()));
    const send = (path: string, header?: string, init: RequestInit = {}) =>
      app.request(`${ORIGIN}${path}`, {
        ...init,
        headers: header === undefined ? {} : { [HEADER_PAYMENT_SIGNATURE]: header },
      });
    const pay = async (id: string | null = ID, transaction = "dHJhbnNhY3Rpb24=") => {
      const answer = await send("/paid/a");
      const terms = JSON.parse(Buffer.from(answer.headers.get(HEADER_PAYMENT_REQUIRED) ?? "", "base64").toString());
      const declared = terms.extensions["payment-identifier"];
      return encodeHeader({
        x402Version: 2,
        resource: terms.resource,
        accepted: terms.accepts[0],
        payload: { transaction, signature: "c2lnbmF0dXJl" },
        ...(id === null
          ? {}
          : { extensions: { "payment-identifier": { ...declared, info: { ...declared.info, id } } } }),
      });
    };
    return { send, pay, store, settleCalls: facilitator.settleCalls, handlerRuns: () => handlerRuns };
  };

  it("returns the same answer to every resend and runs the handler once", async () => {
    const { send, pay, settleCalls, handlerRuns } = setup();
    const header = await pay();
    const first = await send("/paid/a", header);
    const expected = await first.text();
    expect(first.status).toBe(200);
    for (let n = 0; n < 3; n++) {
      const again = await send("/paid/a", header);
      expect(again.status).toBe(200);
      expect(await again.text()).toBe(expected);
      expect(again.headers.get(HEADER_PAYMENT_RESPONSE)).toBe(first.headers.get(HEADER_PAYMENT_RESPONSE));
      expect(again.headers.get("cache-control")).toBe("private, no-store");
    }
    expect([handlerRuns(), settleCalls()]).toEqual([1, 1]);
  });

  it("answers both of two simultaneous requests from one run", async () => {
    const { send, pay, settleCalls, handlerRuns } = setup();
    const header = await pay();
    const both = await Promise.all([send("/paid/a", header), send("/paid/a", header)]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect([handlerRuns(), settleCalls()]).toEqual([1, 1]);
  });

  it("refuses the same payment on another page", async () => {
    const { send, pay, handlerRuns } = setup();
    const header = await pay();
    await send("/paid/a", header);
    expect((await send("/paid/b", header)).status).toBe(409);
    expect(handlerRuns()).toBe(1);
  });

  it.each([["no ID", null], ["a guessed ID", OTHER_ID]])(
    "does not give the answer to a payment copied from chain with %s",
    async (_, copiedId) => {
      const { send, pay, handlerRuns } = setup();
      await send("/paid/a", await pay());
      const answer = await send("/paid/a", await pay(copiedId));
      expect(answer.status).toBe(402);
      expect(await answer.text()).not.toContain("page");
      expect(handlerRuns()).toBe(1);
    }
  );

  it("records a payment whose settlement stays pending", async () => {
    const { send, pay, store } = setup(["settlement_pending", "settlement_pending"]);
    const header = await pay();
    expect((await send("/paid/a", header)).status).toBe(402);
    expect(store.unresolved()).toMatchObject([{ state: "unresolved", path: "/paid/a", expiresAt: null }]);
    const isDelivered = name === "@sui-x402/hono";
    expect((await send("/paid/a", header)).status).toBe(isDelivered ? 200 : 402);
    expect(store.unresolved()).toHaveLength(isDelivered ? 0 : 1);
  });

  it("does not fill the unresolved list with one settled payment under many IDs", async () => {
    const { send, pay, store } = setup();
    await send("/paid/a", await pay());
    for (const n of [1, 2, 3]) {
      const copy = await pay(`pay_${String(n).padStart(16, "0")}`);
      expect((await send("/paid/a", copy)).status).toBe(402);
    }
    for (const { expiresAt } of store.unresolved()) expect(expiresAt).not.toBeNull();
  });
});

const header = encodeHeader({
  x402Version: 2,
  accepted: { scheme: "exact", network: NETWORK, amount: "10000", asset: ASSET, payTo: PAY_TO, maxTimeoutSeconds: 60 },
  payload: { transaction: "dHJhbnNhY3Rpb24=", signature: "c2lnbmF0dXJl" },
  extensions: { "payment-identifier": { info: { required: false, id: ID }, schema: {} } },
});

describe("savedAnswers and Hono", () => {
  const setup = (...outer: MiddlewareHandler[]) => {
    const store = new MemoryAnswerStore();
    const facilitator = createFacilitator();
    const app = new Hono();
    for (const middleware of outer) app.use("/paid/*", middleware);
    app.use("/paid/*", savedAnswers({ store }));
    app.use("/paid/*", paywalls["@sui-x402/hono"](facilitator));
    const send = (init: RequestInit = {}) =>
      app.request(`${ORIGIN}/paid/a`, { ...init, headers: { ...init.headers, [HEADER_PAYMENT_SIGNATURE]: header } });
    return { app, store, send, settleCalls: facilitator.settleCalls };
  };
  const post = { method: "POST", body: JSON.stringify({ a: 1 }) };

  it("leaves the request body readable for the handler", async () => {
    const { app, send } = setup();
    app.post("/paid/a", async (c) => c.json(await c.req.json()));
    expect(await (await send(post)).json()).toEqual({ a: 1 });
  });

  it("leaves the raw request readable for a handler that forwards it", async () => {
    const { app, send } = setup();
    app.post("/paid/a", async (c) => c.json(await new Request(c.req.raw).json()));
    expect(await (await send(post)).json()).toEqual({ a: 1 });
  });

  it("works behind a middleware that already read the body", async () => {
    const { app, send } = setup(async (c, next) => {
      await c.req.json();
      await next();
    });
    app.post("/paid/a", async (c) => c.json(await c.req.json()));
    expect(await (await send(post)).json()).toEqual({ a: 1 });
  });

  it("keeps a payment on record when the handler throws after settlement", async () => {
    const { app, store, send } = setup();
    app.onError((_, c) => c.text("failed", 500));
    app.get("/paid/a", () => {
      throw new Error("boom");
    });
    expect((await send()).status).toBe(500);
    expect(store.unresolved()).toMatchObject([{ expiresAt: null }]);
  });

  it.each([
    ["a new Response", () => new Response("raw"), 200],
    ["a redirect with fixed headers", () => Response.redirect(`${ORIGIN}/file`), 302],
  ])("saves a handler answer that is %s", async (_, respond, status) => {
    const { app, store, send, settleCalls } = setup();
    app.get("/paid/a", respond);
    const answers = [await send(), await send()];
    expect(answers.map((answer) => answer.status)).toEqual([status, status]);
    for (const answer of answers) expect(answer.headers.get(HEADER_PAYMENT_RESPONSE)).not.toBeNull();
    expect(settleCalls()).toBe(1);
    expect(store.unresolved()).toEqual([]);
  });

  it("keeps the headers of outer middleware on a saved answer, for the origin that asks", async () => {
    const { app, send } = setup(cors({ origin: (origin) => origin }), async (c, next) => {
      c.header("x-request-id", c.req.header("x-id") ?? "");
      c.header("cache-control", "public");
      await next();
    });
    app.get("/paid/a", (c) => c.json({ page: "a" }));
    await send({ headers: { origin: "https://one.test", "x-id": "1" } });
    const again = await send({ headers: { origin: "https://two.test", "x-id": "2" } });
    expect(again.headers.get("access-control-allow-origin")).toBe("https://two.test");
    expect(again.headers.get("x-request-id")).toBe("2");
    expect(again.headers.get("cache-control")).toBe("private, no-store");
    expect(again.headers.get("content-type")).toBe("application/json");
  });

  it("returns the cookies of the handler and the current ones of outer middleware", async () => {
    const { app, send } = setup(async (c, next) => {
      c.header("set-cookie", `session=${c.req.header("x-id")}`, { append: true });
      await next();
    });
    app.get("/paid/a", (c) => {
      c.header("set-cookie", "ticket=abc", { append: true });
      return c.json({ page: "a" });
    });
    await send({ headers: { "x-id": "1" } });
    const again = await send({ headers: { "x-id": "2" } });
    expect(again.headers.getSetCookie().sort()).toEqual(["session=2", "ticket=abc"]);
  });

  it("keeps the headers of outer middleware when it refuses a reused ID", async () => {
    const { app, send } = setup(cors());
    app.on(["GET", "POST"], "/paid/a", (c) => c.json({ page: "a" }));
    await send();
    const answer = await send(post);
    expect(answer.status).toBe(409);
    expect(answer.headers.get("access-control-allow-origin")).toBe("*");
  });
});
