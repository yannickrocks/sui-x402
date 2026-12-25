import { ExactSuiScheme } from "@mysten-incubation/x402-sui/exact/server";
import {
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  MemoryAnswerStore,
  PaymentPayload,
  PaymentRequired,
  decodeHeader,
  encodeHeader,
  type SavedAnswersOptions,
} from "@sui-x402/core";
import { x402ResourceServer } from "@x402/core/server";
import { paymentMiddleware } from "@x402/express";
import express, { type ErrorRequestHandler, type Request, type RequestHandler } from "express";
import { createReadStream } from "node:fs";
import { createServer, request as httpRequest, type ClientRequest } from "node:http";
import { PassThrough, Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  accepts,
  createFacilitator,
  runSavedAnswersConformance,
  sellerOptions,
  signedHeader,
  type SavedAnswersTarget,
} from "../../core/test/saved-answers-conformance.js";
import { savedAnswers, x402 } from "../src/index.js";

const quiet: ErrorRequestHandler = (_error, _req, res, _next) => {
  res.status(500).send("failed");
};

const listen = async (app: express.Express) => {
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected a TCP address");
  const close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return { port: address.port, origin: `http://127.0.0.1:${address.port}`, close };
};

const toRequest = (req: Request): globalThis.Request =>
  new globalThis.Request(`http://seller.test${req.originalUrl}`, {
    method: req.method,
    headers: req.headers as Record<string, string>,
    ...(req.method === "POST" && { body: Readable.toWeb(req) as ReadableStream, duplex: "half" }),
  });

const expressTarget: SavedAnswersTarget<RequestHandler> = {
  name: "@sui-x402/express",
  paywalls: [
    {
      name: "@x402/express",
      isOurs: false,
      isThrowKeptForGood: false,
      create: ({ client }) =>
        paymentMiddleware({ "/paid/*": { accepts } }, new x402ResourceServer(client).register("sui:*", new ExactSuiScheme())),
    },
    { name: "@sui-x402/express", isOurs: true, isThrowKeptForGood: true, create: (facilitator) => x402(sellerOptions(facilitator)) },
  ],
  serve: async ({ paywall, store, handler, outer, options }) => {
    const app = express();
    if (outer)
      app.use((req, res, next) => {
        for (const [name, value] of outer(new globalThis.Request("http://seller.test", { headers: req.headers as Record<string, string> })))
          res.append(name, value);
        next();
      });
    app.use(savedAnswers({ store, ...options }));
    app.use(paywall);
    app.use(async (req, res) => {
      const answer = await handler(toRequest(req));
      res.status(answer.status);
      for (const [name, value] of answer.headers) res.appendHeader(name, value);
      res.end(Buffer.from(await answer.arrayBuffer()));
    });
    app.use(quiet);
    const { origin, close } = await listen(app);
    return { send: (path, init) => fetch(`${origin}${path}`, { ...init, redirect: "manual" }), close };
  },
};

runSavedAnswersConformance(expressTarget);

const header = signedHeader();
const paidHeaders = { [HEADER_PAYMENT_SIGNATURE]: header };

const serving = async (
  route: (app: express.Express) => void,
  options: SavedAnswersOptions = {},
  before: RequestHandler[] = [],
  paywall = expressTarget.paywalls[1]!,
  facilitator = createFacilitator(),
  errorHandlers: ErrorRequestHandler[] = [quiet]
) => {
  const store = options.store ?? new MemoryAnswerStore();
  const app = express();
  for (const middleware of before) app.use(middleware);
  app.use(savedAnswers({ store, ...options }));
  app.use(paywall.create(facilitator));
  route(app);
  for (const handler of errorHandlers) app.use(handler);
  const server = await listen(app);
  onTestFinished(server.close);
  const send = (init: RequestInit = {}) =>
    fetch(`${server.origin}/paid/a`, {
      ...init,
      headers: { ...paidHeaders, ...(init.headers as Record<string, string>) },
    });
  return { ...server, send, store: store as MemoryAnswerStore, settleCalls: facilitator.settleCalls };
};

const signal = () => {
  let resolve = (): void => {};
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve: () => resolve() };
};

const large = { text: "x".repeat(90_000) };
const json = (body: unknown) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

describe("savedAnswers and Express", () => {
  it.each([
    ["before", [express.json()], []],
    ["after", [], [express.json()]],
  ])("works with express.json() mounted %s it", async (_, before, after) => {
    let runs = 0;
    const { send } = await serving(
      (app) => {
        for (const middleware of after) app.use(middleware);
        app.post("/paid/a", (req, res) => {
          runs += 1;
          res.json(req.body);
        });
      },
      {},
      before
    );
    expect(await (await send(json(large))).json()).toEqual(large);
    expect(await (await send(json(large))).json()).toEqual(large);
    expect((await send(json({ text: "other" }))).status).toBe(409);
    expect(runs).toBe(1);
  });

  it("leaves a body that arrives in pieces readable as a stream", async () => {
    const { port } = await serving((app) => {
      app.post("/paid/a", async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        res.send(Buffer.concat(chunks).toString());
      });
    });
    const answer = await new Promise<string>((resolve, reject) => {
      const request = httpRequest({ port, method: "POST", path: "/paid/a", headers: paidHeaders }, async (response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of response) chunks.push(chunk);
        resolve(Buffer.concat(chunks).toString());
      });
      request.on("error", reject);
      request.write("one ");
      setTimeout(() => request.write("two"), 20);
      setTimeout(() => request.end(), 40);
    });
    expect(answer).toBe("one two");
  });

  const file = fileURLToPath(import.meta.url);
  const handlers: [string, RequestHandler][] = [
    [
      "written in pieces",
      (_req, res) => {
        res.writeHead(201, "Created", { "x-source": "stream" });
        res.write("one ");
        res.write(Buffer.from("two"), () => res.end());
      },
    ],
    ["a piped stream", (_req, res) => void createReadStream(file).pipe(res.status(201).set("x-source", "stream"))],
    ["a sent file", (_req, res) => res.status(201).set("x-source", "stream").sendFile(file, { dotfiles: "allow" })],
    ["empty with status 204", (_req, res) => void res.status(204).set("x-source", "stream").end()],
  ];

  it.each(handlers)("saves an answer that is %s", async (_, handler) => {
    const { send, settleCalls } = await serving((app) => app.get("/paid/a", handler));
    const [first, again] = [await send(), await send()];
    expect(again.status).toBe(first.status);
    expect(again.headers.get("x-source")).toBe("stream");
    expect(again.headers.get(HEADER_PAYMENT_RESPONSE)).not.toBeNull();
    expect(await again.text()).toBe(await first.text());
    expect(settleCalls()).toBe(1);
  });

  it("releases the response only once the answer is saved", async () => {
    const order: string[] = [];
    class SlowStore extends MemoryAnswerStore {
      override async finish(record: Parameters<MemoryAnswerStore["finish"]>[0]) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        order.push("saved");
        await super.finish(record);
      }
    }
    const { send } = await serving((app) => app.get("/paid/a", (_req, res) => void res.write("a", () => res.end("b"))), {
      store: new SlowStore(),
    });
    const answer = await send();
    order.push("answered");
    expect(await answer.text()).toBe("ab");
    expect(order).toEqual(["saved", "answered"]);
  });

  it("keeps the headers a later writeHead wrapper adds", async () => {
    const { send } = await serving((app) => {
      app.use((_req, res, next) => {
        const writeHead = res.writeHead.bind(res);
        res.writeHead = ((...args: Parameters<typeof writeHead>) => {
          res.setHeader("x-late", "yes");
          return writeHead(...args);
        }) as typeof res.writeHead;
        next();
      });
      app.get("/paid/a", (_req, res) => void res.send("a"));
    });
    expect((await send()).headers.get("x-late")).toBe("yes");
    expect((await send()).headers.get("x-late")).toBe("yes");
  });

  it.each([
    [
      "after writing part of the answer",
      (_req, res, next) => {
        res.write("part");
        next(new Error("boom"));
      },
    ],
    ["in an async handler", async () => Promise.reject(new Error("boom"))],
  ] satisfies [string, RequestHandler][])("keeps the payment on record when the handler fails %s", async (_, handler) => {
    const { send, store } = await serving((app) => app.get("/paid/a", handler));
    const answer = await send();
    expect(answer.status).toBe(500);
    if (_ === "after writing part of the answer") expect(await answer.text()).toBe("partfailed");
    expect((await send()).status).toBeGreaterThanOrEqual(402);
    await expect.poll(() => store.unresolved()).toMatchObject([{ state: "unresolved", expiresAt: null }]);
  });

  const afterSending: [string, RequestHandler][] = [
    ["calls next()", (_req, res, next) => (res.send("sent"), next())],
    [
      "throws",
      (_req, res) => {
        res.send("sent");
        throw new Error("boom");
      },
    ],
  ];

  const storeDelays: [string, (done: () => void) => void][] = [
    ["at once", (done) => done()],
    ["on the next turn", (done) => void setImmediate(done)],
    ["later", (done) => void setTimeout(done, 30)],
  ];

  it.each(
    afterSending.flatMap(([name, handler]) =>
      storeDelays.flatMap(([when, delay]) => [
        [name, "GET", when, handler, {}, delay] as const,
        [name, "POST", when, handler, json(large), delay] as const,
      ])
    )
  )("delivers the sent answer of a handler that then %s, on a %s saved %s", async (_, method, __, handler, init, delay) => {
    const uncaught: unknown[] = [];
    const record = (error: unknown) => uncaught.push(error);
    process.on("uncaughtException", record);
    onTestFinished(() => void process.off("uncaughtException", record));
    class DelayedStore extends MemoryAnswerStore {
      override async finish(record: Parameters<MemoryAnswerStore["finish"]>[0]) {
        await new Promise<void>(delay);
        await super.finish(record);
      }
    }
    const store = new DelayedStore();
    const { send } = await serving(
      (app) => app.all("/paid/a", handler),
      { store },
      [],
      expressTarget.paywalls[1]!,
      createFacilitator(),
      []
    );
    for (let n = 0; n < 2; n++) {
      const answer = await send({ method, ...init });
      expect([answer.status, await answer.text()]).toEqual([200, "sent"]);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(store.unresolved()).toEqual([]);
    expect(uncaught).toEqual([]);
  });

  const disconnecting = async (
    paywall: (typeof expressTarget.paywalls)[number],
    handler: RequestHandler,
    facilitator = createFacilitator(),
    options: SavedAnswersOptions = {}
  ) => {
    const gone = signal();
    const watch: RequestHandler = (_req, res, next) => {
      res.once("close", () => {
        if (!res.writableFinished) gone.resolve();
      });
      next();
    };
    const server = await serving((app) => app.get("/paid/a", handler), options, [watch], paywall, facilitator);
    const unpaid = await fetch(`${server.origin}/paid/a`);
    const terms = decodeHeader(unpaid.headers.get(HEADER_PAYMENT_REQUIRED) ?? "", PaymentRequired);
    const headers = {
      [HEADER_PAYMENT_SIGNATURE]: encodeHeader({ ...decodeHeader(header, PaymentPayload), accepted: terms.accepts[0]! }),
    };
    const abandon = async (isBusy: Promise<void>) => {
      const request = httpRequest({ port: server.port, path: "/paid/a", headers });
      request.on("error", () => {});
      request.end();
      await isBusy;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      onTestFinished(() => void vi.useRealTimers());
      request.destroy();
      await gone.promise;
    };
    return { ...server, abandon, resend: () => server.send({ headers }) };
  };

  it.each(expressTarget.paywalls)(
    "saves what finishes two minutes after a disconnect behind $name, and never runs the handler twice",
    async (paywall) => {
      const busy = signal();
      const release = signal();
      const facilitator = createFacilitator();
      const settle = facilitator.client.settle;
      facilitator.client.settle = async (payload) => {
        busy.resolve();
        await release.promise;
        return settle(payload);
      };
      let runs = 0;
      const { abandon, resend, store } = await disconnecting(
        paywall,
        async (_req, res) => {
          runs += 1;
          if (!paywall.isOurs) busy.resolve();
          await release.promise;
          res.send("done");
        },
        facilitator
      );
      await abandon(busy.promise);
      await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
      expect(store.unresolved()).toEqual([]);
      const between = resend();
      await new Promise((resolve) => setImmediate(resolve));
      expect(runs).toBe(paywall.isOurs ? 0 : 1);
      release.resolve();
      expect(await (await between).text()).toBe("done");
      expect(await (await resend()).text()).toBe("done");
      expect([runs, facilitator.settleCalls()]).toEqual([1, 1]);
    }
  );

  it("does not rerun a handler whose response never ended, as it may still run", async () => {
    const started = signal();
    let runs = 0;
    const ours = expressTarget.paywalls[1]!;
    const { abandon, resend, store } = await disconnecting(
      ours,
      (_req, res) => {
        runs += 1;
        res.write("one ");
        started.resolve();
      },
      createFacilitator(),
      { shouldRerunFailedHandler: true }
    );
    await abandon(started.promise);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    await expect.poll(() => store.unresolved()).toMatchObject([{ expiresAt: null, rerun: null }]);
    expect((await resend()).status).toBe(402);
    expect(runs).toBe(1);
  });

  it("ends the reruns of a handler whose rerun never ended", async () => {
    const started = signal();
    let runs = 0;
    const { abandon, resend, store } = await disconnecting(
      expressTarget.paywalls[1]!,
      (_req, res) => {
        if (++runs === 1) return void res.status(500).send("down");
        res.write("one ");
        started.resolve();
      },
      createFacilitator(),
      { shouldRerunFailedHandler: true }
    );
    expect((await resend()).status).toBe(500);
    await abandon(started.promise);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    await expect.poll(() => store.unresolved()).toMatchObject([{ expiresAt: null, rerun: null }]);
    expect((await resend()).status).toBe(402);
    expect(runs).toBe(2);
  });

  it.each(expressTarget.paywalls)(
    "keeps a permanent record ten minutes after a disconnect behind $name when the response never ends",
    async (paywall) => {
      const started = signal();
      let response: Parameters<RequestHandler>[1] | undefined;
      const { abandon, resend, store } = await disconnecting(paywall, (_req, res) => {
        response = res;
        const source = new PassThrough();
        source.pipe(res);
        source.write("one ");
        started.resolve();
      });
      await abandon(started.promise);
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000 - 1000);
      expect(store.unresolved()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1000);
      await expect.poll(() => store.unresolved()).toMatchObject([{ state: "unresolved", expiresAt: null }]);
      expect(() => {
        response!.status(201).set("x-late", "yes");
        response!.write("late", () => {});
        response!.json({ late: true });
        response!.end();
      }).not.toThrow();
      if (paywall.isOurs) expect((await resend()).status).toBe(402);
    }
  );

  it("fails a response it cannot save, and keeps the payment on record", async () => {
    const { send, store } = await serving((app) =>
      app.get("/paid/a", (_req, res) => {
        res.statusCode = 600;
        res.end("odd");
      })
    );
    expect((await send({ signal: AbortSignal.timeout(2000) })).status).toBe(500);
    expect(store.unresolved()).toMatchObject([{ state: "unresolved", expiresAt: null }]);
  });

  it("keeps the headers of a writeHead call with no status message", async () => {
    const { send } = await serving((app) =>
      app.get("/paid/a", (_req, res) => {
        res.writeHead(200, undefined, { "x-source": "head" });
        res.end("a");
      })
    );
    expect((await send()).headers.get("x-source")).toBe("head");
  });

  const behindAsyncMiddleware = async (
    requestHeaders: Record<string, string>,
    deliver: (request: ClientRequest) => void,
    ready: (req: Request) => boolean
  ) => {
    const listeners = signal();
    let count = -1;
    const waiting: RequestHandler = (req, res, next) => {
      const poll = () => {
        if (!ready(req)) return void setTimeout(poll, 5);
        next();
        count = req.listenerCount("readable");
        listeners.resolve();
      };
      poll();
    };
    const server = await serving((app) => app.post("/paid/a", (_req, res) => void res.send("ok")), {}, [waiting]);
    const request = httpRequest({
      port: server.port,
      method: "POST",
      path: "/paid/a",
      headers: { ...paidHeaders, ...requestHeaders },
    });
    request.on("error", () => {});
    deliver(request);
    return { request, listeners: listeners.promise.then(() => count) };
  };

  it("does not wait for the body of an upload that was aborted", async () => {
    let hasArrived = false;
    const { request, listeners } = await behindAsyncMiddleware(
      { "content-length": "10" },
      (upload) => upload.write("abc"),
      (req) => {
        hasArrived = true;
        return req.destroyed;
      }
    );
    await expect.poll(() => hasArrived).toBe(true);
    request.destroy();
    expect(await listeners).toBe(0);
  });

  it("does not wait for an empty chunked body", async () => {
    const { request, listeners } = await behindAsyncMiddleware(
      { "transfer-encoding": "chunked" },
      (upload) => upload.end(),
      (req) => req.complete
    );
    const status = new Promise((resolve) => request.on("response", (response) => resolve(response.statusCode)));
    expect(await listeners).toBe(0);
    expect(await status).toBe(200);
  });
});
