import { describe, expect, it, onTestFinished } from "vitest";
import {
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  MemoryAnswerStore,
  encodeHeader,
} from "../src/index.js";

const NETWORK = "sui:testnet" as const;
const PAY_TO = "0x43a5782881f7ae4584fb7a3d9d9b3cd3440ed634a67301de5e45f734505e8e7d";
const ASSET = "0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC";
const ID = "pay_7d5d747be160e280504c099d984bcfe0";
const OTHER_ID = "pay_00000000000000000000000000000000";
export const ORIGIN = "https://seller.test";

type Settlement = "success" | "settlement_pending";

export const createFacilitator = (script: Settlement[] = []) => {
  const executed = new Set<string>();
  const answered = new Set<string>();
  let settleCalls = 0;
  const transactionOf = (payload: { payload: Record<string, unknown> }) => String(payload.payload["transaction"]);
  const client = {
    getSupported: async () => ({
      kinds: [{ x402Version: 2, scheme: "exact", network: NETWORK }],
      extensions: [],
      signers: {},
    }),
    verify: async (payload: Signed) =>
      executed.has(transactionOf(payload))
        ? { isValid: false, invalidReason: "invalid_exact_sui_payload_already_executed" }
        : { isValid: true, payer: PAY_TO },
    settle: async (payload: Signed) => {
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
    const { paymentPayload } = JSON.parse(String(init?.body));
    const answer = String(input).endsWith("/verify")
      ? await client.verify(paymentPayload)
      : await client.settle(paymentPayload);
    return Response.json(answer);
  };
  return { client, overHttp, settleCalls: () => settleCalls };
};

type Facilitator = ReturnType<typeof createFacilitator>;
type Signed = { payload: Record<string, unknown> };

export const accepts = {
  scheme: "exact",
  network: NETWORK,
  payTo: PAY_TO,
  price: { amount: "10000", asset: ASSET },
} as const;

export const sellerOptions = ({ overHttp }: Facilitator) => ({
  payTo: PAY_TO,
  amount: "10000",
  asset: ASSET,
  network: NETWORK,
  facilitator: "https://facilitator.test",
  fetch: overHttp,
}) as const;

export const signedHeader = () =>
  encodeHeader({
    x402Version: 2,
    accepted: { scheme: "exact", network: NETWORK, amount: "10000", asset: ASSET, payTo: PAY_TO, maxTimeoutSeconds: 60 },
    payload: { transaction: "dHJhbnNhY3Rpb24=", signature: "c2lnbmF0dXJl" },
    extensions: { "payment-identifier": { info: { required: false, id: ID }, schema: {} } },
  });

interface SavedAnswersServer {
  send(path: string, init?: RequestInit): Promise<Response>;
  close?(): Promise<void>;
}

export interface SavedAnswersTarget<Paywall> {
  name: string;
  paywalls: {
    name: string;
    isOurs: boolean;
    isThrowKeptForGood: boolean;
    create(facilitator: Facilitator): Paywall;
  }[];
  serve(setup: {
    paywall: Paywall;
    store: MemoryAnswerStore;
    handler: (request: Request) => Response | Promise<Response>;
    outer?: (request: Request) => [string, string][];
  }): Promise<SavedAnswersServer>;
}

export function runSavedAnswersConformance<Paywall>(target: SavedAnswersTarget<Paywall>): void {
  describe.each(target.paywalls)(`${target.name} savedAnswers in front of $name`, ({ isOurs, isThrowKeptForGood, create }) => {
    const setup = async (
      options: {
        script?: Settlement[];
        respond?: (request: Request) => Response | Promise<Response>;
        outer?: (request: Request) => [string, string][];
      } = {}
    ) => {
      const facilitator = createFacilitator(options.script);
      const store = new MemoryAnswerStore();
      let handlerRuns = 0;
      const server = await target.serve({
        paywall: create(facilitator),
        store,
        ...(options.outer && { outer: options.outer }),
        handler: (request) => {
          handlerRuns += 1;
          if (options.respond) return options.respond(request);
          return Response.json({ page: new URL(request.url).pathname, run: handlerRuns });
        },
      });
      onTestFinished(() => server.close?.());
      const send = (path: string, header?: string, init: RequestInit = {}) => {
        const headers = new Headers(init.headers);
        if (header !== undefined) headers.set(HEADER_PAYMENT_SIGNATURE, header);
        return server.send(path, { ...init, headers });
      };
      const pay = async (id: string | null = ID) => {
        const answer = await send("/paid/a");
        const terms = JSON.parse(Buffer.from(answer.headers.get(HEADER_PAYMENT_REQUIRED) ?? "", "base64").toString());
        const declared = terms.extensions["payment-identifier"];
        return encodeHeader({
          x402Version: 2,
          resource: terms.resource,
          accepted: terms.accepts[0],
          payload: { transaction: "dHJhbnNhY3Rpb24=", signature: "c2lnbmF0dXJl" },
          ...(id === null
            ? {}
            : { extensions: { "payment-identifier": { ...declared, info: { ...declared.info, id } } } }),
        });
      };
      return { send, pay, store, settleCalls: facilitator.settleCalls, handlerRuns: () => handlerRuns };
    };
    const post = { method: "POST", body: JSON.stringify({ a: 1 }), headers: { "content-type": "application/json" } };
    const echo = async (request: Request) => Response.json(await request.json());
  it("returns the same answer to every resend and runs the handler once", async () => {
    const { send, pay, settleCalls, handlerRuns } = await setup();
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
    const { send, pay, settleCalls, handlerRuns } = await setup();
    const header = await pay();
    const both = await Promise.all([send("/paid/a", header), send("/paid/a", header)]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect([handlerRuns(), settleCalls()]).toEqual([1, 1]);
  });

  it("refuses the same payment on another page", async () => {
    const { send, pay, handlerRuns } = await setup();
    const header = await pay();
    await send("/paid/a", header);
    expect((await send("/paid/b", header)).status).toBe(409);
    expect(handlerRuns()).toBe(1);
  });

  it.each([["no ID", null], ["a guessed ID", OTHER_ID]])(
    "does not give the answer to a payment copied from chain with %s",
    async (_, copiedId) => {
      const { send, pay, handlerRuns } = await setup();
      await send("/paid/a", await pay());
      const answer = await send("/paid/a", await pay(copiedId));
      expect(answer.status).toBe(402);
      expect(await answer.text()).not.toContain('"run"');
      expect(handlerRuns()).toBe(1);
    }
  );

  it("records a payment whose settlement stays pending", async () => {
    const { send, pay, store } = await setup({ script: ["settlement_pending", "settlement_pending"] });
    const header = await pay();
    expect((await send("/paid/a", header)).status).toBe(402);
    expect(store.unresolved()).toMatchObject([{ state: "unresolved", path: "/paid/a", expiresAt: null }]);
    expect((await send("/paid/a", header)).status).toBe(isOurs ? 200 : 402);
    expect(store.unresolved()).toHaveLength(isOurs ? 0 : 1);
  });

  it("does not fill the unresolved list with one settled payment under many IDs", async () => {
    const { send, pay, store } = await setup();
    await send("/paid/a", await pay());
    for (const n of [1, 2, 3]) {
      const copy = await pay(`pay_${String(n).padStart(16, "0")}`);
      expect((await send("/paid/a", copy)).status).toBe(402);
    }
    for (const { expiresAt } of store.unresolved()) expect(expiresAt).not.toBeNull();
  });

  const LIMIT = 1024 * 1024;
  const streamed = (size: number): RequestInit => {
    const body = new ReadableStream({
      start(controller) {
        for (let sent = 0; sent < size; sent += 65536)
          controller.enqueue(new Uint8Array(Math.min(65536, size - sent)));
        controller.close();
      },
    });
    return Object.assign({ method: "POST", body }, { duplex: "half" });
  };

  it.each<[string, () => RequestInit]>([
    ["with a declared length", () => ({ method: "POST", body: new Uint8Array(LIMIT + 1) })],
    ["sent in chunks", () => streamed(LIMIT + 1)],
  ])("answers 413 to a body over the limit %s, before the payment is taken", async (_, init) => {
    const { send, pay, store, settleCalls, handlerRuns } = await setup();
    const header = await pay();
    expect((await send("/paid/a", header, init())).status).toBe(413);
    expect([handlerRuns(), settleCalls()]).toEqual([0, 0]);
    expect(store.unresolved()).toEqual([]);
    expect((await send("/paid/a", header)).status).toBe(200);
  });

  it.each<[string, () => RequestInit]>([
    ["with a declared length", () => ({ method: "POST", body: new Uint8Array(LIMIT) })],
    ["sent in chunks", () => streamed(LIMIT)],
  ])("accepts a body of exactly the limit %s and leaves all of it to the handler", async (_, init) => {
    const respond = async (request: Request) => new Response(String((await request.arrayBuffer()).byteLength));
    const { send, pay } = await setup({ respond });
    const answer = await send("/paid/a", await pay(), init());
    expect([answer.status, await answer.text()]).toEqual([200, String(LIMIT)]);
  });

  it("leaves the request body readable for the handler", async () => {
    const { send, pay } = await setup({ respond: echo });
    const header = await pay();
    for (let n = 0; n < 2; n++) expect(await (await send("/paid/a", header, post)).json()).toEqual({ a: 1 });
  });

  it("keeps a payment on record when the handler throws", async () => {
    const { send, pay, store } = await setup({
      respond: () => {
        throw new Error("boom");
      },
    });
    expect((await send("/paid/a", await pay())).status).toBe(500);
    await expect.poll(() => store.unresolved()).toMatchObject([{ expiresAt: isThrowKeptForGood ? null : expect.any(Number) }]);
  });

  it.each([
    ["a new Response", () => new Response("raw"), 200],
    ["a redirect with fixed headers", () => Response.redirect(`${ORIGIN}/file`), 302],
  ])("saves a handler answer that is %s", async (_, respond, status) => {
    const { send, pay, store, settleCalls } = await setup({ respond });
    const header = await pay();
    const answers = [await send("/paid/a", header), await send("/paid/a", header)];
    expect(answers.map((answer) => answer.status)).toEqual([status, status]);
    for (const answer of answers) {
      expect(answer.headers.get(HEADER_PAYMENT_RESPONSE)).not.toBeNull();
      if (status === 302) expect(answer.headers.get("location")).toBe(`${ORIGIN}/file`);
    }
    expect(settleCalls()).toBe(1);
    expect(store.unresolved()).toEqual([]);
  });

  const outer = (request: Request): [string, string][] => [
    ["access-control-allow-origin", request.headers.get("origin") ?? "*"],
    ["x-request-id", request.headers.get("x-id") ?? ""],
    ["set-cookie", `session=${request.headers.get("x-id")}`],
  ];

  it("keeps the current headers and cookies of outer middleware on a saved answer", async () => {
    const { send, pay } = await setup({
      outer,
      respond: () => Response.json({ page: "a" }, { headers: { "set-cookie": "ticket=abc" } }),
    });
    const header = await pay();
    await send("/paid/a", header, { headers: { origin: "https://one.test", "x-id": "1" } });
    const again = await send("/paid/a", header, { headers: { origin: "https://two.test", "x-id": "2" } });
    expect(again.headers.get("access-control-allow-origin")).toBe("https://two.test");
    expect(again.headers.get("x-request-id")).toBe("2");
    expect(again.headers.get("content-type")).toBe("application/json");
    expect(again.headers.getSetCookie().sort()).toEqual(["session=2", "ticket=abc"]);
    expect(await again.json()).toEqual({ page: "a" });
  });

  it("keeps the headers of outer middleware when it refuses a reused ID", async () => {
    const { send, pay } = await setup({ outer });
    const header = await pay();
    await send("/paid/a", header);
    const answer = await send("/paid/a", header, post);
    expect(answer.status).toBe(409);
    expect(answer.headers.get("access-control-allow-origin")).toBe("*");
  });
  });
}
