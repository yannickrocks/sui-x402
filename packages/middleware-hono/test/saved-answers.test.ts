import { ExactSuiScheme } from "@mysten-incubation/x402-sui/exact/server";
import { HEADER_PAYMENT_SIGNATURE } from "@sui-x402/core";
import { x402ResourceServer } from "@x402/core/server";
import { paymentMiddleware } from "@x402/hono";
import { Hono, type MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import { describe, expect, it } from "vitest";
import {
  ORIGIN,
  accepts,
  createFacilitator,
  runSavedAnswersConformance,
  sellerOptions,
  signedHeader,
  type SavedAnswersTarget,
} from "../../core/test/saved-answers-conformance.js";
import { savedAnswers, x402 } from "../src/index.js";

const honoTarget: SavedAnswersTarget<MiddlewareHandler> = {
  name: "@sui-x402/hono",
  paywalls: [
    {
      name: "@x402/hono",
      isOurs: false,
      isThrowKeptForGood: false,
      create: ({ client }) =>
        paymentMiddleware({ "/paid/*": { accepts } }, new x402ResourceServer(client).register("sui:*", new ExactSuiScheme())),
    },
    { name: "@sui-x402/hono", isOurs: true, isThrowKeptForGood: true, create: (facilitator) => x402(sellerOptions(facilitator)) },
  ],
  serve: async ({ paywall, store, handler, outer, options }) => {
    const app = new Hono();
    app.onError((_, c) => c.text("failed", 500));
    if (outer)
      app.use("/paid/*", async (c, next) => {
        for (const [name, value] of outer(c.req.raw)) c.header(name, value, { append: name === "set-cookie" });
        await next();
      });
    app.use("/paid/*", savedAnswers({ store, ...options }));
    app.use("/paid/*", paywall);
    app.all("/paid/*", (c) => handler(c.req.raw));
    return { send: async (path, init) => app.request(`${ORIGIN}${path}`, init) };
  },
};

runSavedAnswersConformance(honoTarget);

const header = signedHeader();

describe("savedAnswers and Hono", () => {
  const setup = (...outer: MiddlewareHandler[]) => {
    const facilitator = createFacilitator();
    const app = new Hono();
    for (const middleware of outer) app.use("/paid/*", middleware);
    app.use("/paid/*", savedAnswers());
    app.use("/paid/*", x402(sellerOptions(facilitator)));
    const send = (init: RequestInit = {}) =>
      app.request(`${ORIGIN}/paid/a`, { ...init, headers: { ...init.headers, [HEADER_PAYMENT_SIGNATURE]: header } });
    return { app, send };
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

  it("reruns a handler that threw something other than an Error", async () => {
    const facilitator = createFacilitator();
    const app = new Hono();
    app.use("/paid/*", savedAnswers({ shouldRerunFailedHandler: true }));
    app.use("/paid/*", x402(sellerOptions(facilitator)));
    let runs = 0;
    app.get("/paid/a", (c) => {
      if (++runs === 1) throw "boom";
      return c.text("content");
    });
    const send = () => app.request(`${ORIGIN}/paid/a`, { headers: { [HEADER_PAYMENT_SIGNATURE]: header } });
    await expect(Promise.resolve(send())).rejects.toBe("boom");
    expect(await (await send()).text()).toBe("content");
    expect(facilitator.settleCalls()).toBe(1);
  });
});
