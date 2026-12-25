import { readFileSync } from "node:fs";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { SUI_TYPE_ARG } from "@mysten/sui/utils";
import {
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_SIGNATURE,
  PaymentPayload,
  PaymentRequired,
  createSavedAnswers,
  createSeller,
  decodeHeader,
  HEADER_PAYMENT_RESPONSE,
  encodeHeader,
  type PaymentRequirements,
} from "@sui-x402/core";
import { describe, expect, it } from "vitest";
import { runCheck } from "../src/check.js";
import { KeypairSigner, type PayerSigner } from "../src/signer.js";
import { CHAIN_IDENTIFIERS, type PaymentClient } from "../src/tx.js";

const live = PaymentRequired.parse(
  JSON.parse(readFileSync(new URL("../../core/fixtures/demo-402.payment-required.json", import.meta.url), "utf8")),
).accepts[0];
const PRICE = "10000";
const OTHER_PAYEE = `0x${"1".padStart(64, "0")}`;
const URL_A = "http://seller.test/paid/a";
const URL_B = "http://seller.test/paid/b";

const coin = (n: number, balance: string, inner: string) => ({
  objectId: `0x${String(n).padStart(64, "0")}`,
  version: "1",
  digest: "11111111111111111111111111111111",
  type: `0x2::coin::Coin<${inner}>`,
  balance,
});

const client: PaymentClient = {
  listCoins: async ({ coinType }) => ({
    objects: [coinType === SUI_TYPE_ARG ? coin(1, "100000000", "0x2::sui::SUI") : coin(2, "1000000", live.asset)],
    hasNextPage: false,
    cursor: null,
  }),
  getCurrentSystemState: async () => ({ systemState: { epoch: "1199", referenceGasPrice: "1000" } }),
  getChainIdentifier: async () => ({ chainIdentifier: CHAIN_IDENTIFIERS["sui:testnet"] ?? "" }),
  getObject: async () => ({ object: { version: "1" } }),
  simulateTransaction: async () => ({
    $kind: "Transaction",
    Transaction: {
      effects: { gasUsed: { computationCost: "1000000", storageCost: "2000000", storageRebate: "500000" } },
      balanceChanges: [live.payTo, OTHER_PAYEE].map((address) => ({ coinType: live.asset, address, amount: PRICE })),
    },
  }),
};

const facilitator = (isRefusingAll: boolean): typeof globalThis.fetch => {
  const executed = new Set<string>();
  return async (input, init) => {
    const { paymentPayload } = JSON.parse(String(init?.body));
    const transaction: string = paymentPayload.payload.transaction;
    if (String(input).endsWith("/verify"))
      return Response.json(
        isRefusingAll
          ? { isValid: false, invalidReason: "insufficient_funds" }
          : executed.has(transaction)
            ? { isValid: false, invalidReason: "invalid_exact_sui_payload_already_executed" }
            : { isValid: true },
      );
    const isDuplicate = executed.has(transaction);
    executed.add(transaction);
    return Response.json(
      isDuplicate
        ? { success: false, errorReason: "duplicate_settlement", transaction: "d", network: "sui:testnet" }
        : { success: true, transaction: "d", network: "sui:testnet", amount: PRICE },
    );
  };
};

interface SellerFlaws {
  isWithoutSavedAnswers?: boolean;
  isRefusingAll?: boolean;
  offer?: Partial<Pick<PaymentRequirements, "amount" | "network">>;
  override?: (header: string, url: string, answer: () => Promise<Response>) => Promise<Response> | undefined;
}

const fakeSeller = (flaws: SellerFlaws = {}) => {
  const seller = createSeller({
    payTo: live.payTo,
    amount: PRICE,
    asset: live.asset,
    network: "sui:testnet",
    facilitator: "http://facilitator.test",
    fetch: facilitator(flaws.isRefusingAll ?? false),
  });
  const answers = createSavedAnswers();
  const sent: string[] = [];
  let runs = 0;
  const content = () => Response.json({ run: ++runs });
  const paywall = async (url: string, header: string | null): Promise<Response> => {
    const decision = await seller.handle({ url, paymentSignature: header });
    if (decision.kind === "respond") {
      return Response.json(decision.body, { status: decision.status, headers: decision.headers });
    }
    const response = content();
    for (const [name, value] of Object.entries(decision.headers)) response.headers.set(name, value);
    return response;
  };
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    const header = new Headers(init?.headers).get(HEADER_PAYMENT_SIGNATURE);
    if (header === null && flaws.offer !== undefined) {
      const terms = {
        x402Version: 2,
        resource: { url },
        accepts: [{ ...seller.requirements, ...flaws.offer }],
      };
      return new Response(null, { status: 402, headers: { [HEADER_PAYMENT_REQUIRED]: encodeHeader(terms) } });
    }
    const answer = () =>
      flaws.isWithoutSavedAnswers
        ? paywall(url, header)
        : answers.handle(
            { method: "GET", url, paymentSignature: header, readBody: async () => new Uint8Array() },
            () => paywall(url, header),
          );
    if (header === null) return answer();
    sent.push(header);
    return flaws.override?.(header, url, answer) ?? answer();
  };
  return { fetch: fetchImpl, sent, content };
};

const idOf = (header: string): string | undefined => {
  const extension = decodeHeader(header, PaymentPayload).extensions?.["payment-identifier"];
  return extension === undefined ? undefined : JSON.stringify(extension);
};

const hasId = (header: string): boolean => idOf(header) !== undefined;

type Wrap = (inner: typeof globalThis.fetch) => typeof globalThis.fetch;

const isUnpaid = (init: RequestInit | undefined): boolean => !new Headers(init?.headers).has(HEADER_PAYMENT_SIGNATURE);

const askFor = (url: string, offer: object = {}, extensions?: object): Response => {
  const accepts = [{ ...live, amount: PRICE, extra: {}, ...offer }];
  const terms = { x402Version: 2, resource: { url }, accepts, extensions };
  return new Response(null, { status: 402, headers: { [HEADER_PAYMENT_REQUIRED]: encodeHeader(terms) } });
};

const requiringId: Wrap = (inner) => async (input, init) => {
  const response = await inner(input, init);
  const header = response.headers.get(HEADER_PAYMENT_REQUIRED);
  if (!isUnpaid(init) || header === null) return response;
  const { extensions, accepts } = decodeHeader(header, PaymentRequired);
  const declared = Object.assign({}, extensions?.["payment-identifier"], { info: { required: true } });
  return askFor(String(input), accepts[0], { "payment-identifier": declared });
};

const check = async (argv: string[], flaws: SellerFlaws = {}, wrap: Wrap = (inner) => inner) => {
  const seller = fakeSeller(flaws);
  const inner = new KeypairSigner(Ed25519Keypair.generate());
  let signed = 0;
  let signersMade = 0;
  const signer: PayerSigner = {
    address: () => inner.address(),
    signTransaction: (bytes) => {
      signed++;
      return inner.signTransaction(bytes);
    },
  };
  const lines: string[] = [];
  const code = await runCheck(argv, {
    client,
    signer: () => {
      signersMade++;
      return signer;
    },
    fetch: wrap(seller.fetch),
    print: (line) => lines.push(line),
    waitForSettlement: async () => {},
  });
  return { code, output: lines.join("\n"), signed, signersMade, sent: seller.sent };
};

const PAID = [URL_A, "--other-url", URL_B, "--yes"];
const line = (output: string, name: string): string =>
  output.split("\n").find((text) => text.includes(name)) ?? "";

describe("runCheck", () => {
  it("passes a seller that keeps paid answers, with two payments", async () => {
    const { code, output, signed } = await check(PAID);
    for (const name of ["resend", "copied payment", "other page", "twice at once"])
      expect(line(output, name)).toMatch(/^PASS/);
    expect(code).toBe(0);
    expect(signed).toBe(2);
    expect(output).toContain("20000");
  });

  it("fails a seller without saved answers as losing the paid answer", async () => {
    const { code, output } = await check(PAID, { isWithoutSavedAnswers: true });
    expect(line(output, "resend")).toMatch(/^FAIL.*paid answer is lost on resend/);
    expect(line(output, "copied payment")).toMatch(/^PASS/);
    expect(line(output, "twice at once")).toMatch(/^PASS/);
    expect(code).toBe(1);
  });

  it("fails a seller that delivers again to a copy without the ID", async () => {
    const seller = fakeSeller();
    const { code, output } = await check(PAID, {
      override: (header) => (hasId(header) ? undefined : Promise.resolve(seller.content())),
    });
    expect(line(output, "copied payment")).toMatch(/^FAIL/);
    expect(line(output, "twice at once")).toMatch(/^FAIL.*delivered twice/);
    expect(code).toBe(1);
  });

  it.each([false, true])("fails a seller that delivers to a copy with a new ID (ID required: %s)", async (isRequired) => {
    const seller = fakeSeller();
    let buyerId: string | undefined;
    const { code, output } = await check(
      PAID,
      {
        override: (header) => {
          const id = idOf(header);
          buyerId ??= id;
          return id !== undefined && id !== buyerId ? Promise.resolve(seller.content()) : undefined;
        },
      },
      isRequired ? requiringId : undefined,
    );
    expect(line(output, "copied payment")).toMatch(/^FAIL/);
    expect(code).toBe(1);
  });

  it("fails when the handler runs again on a resend", async () => {
    let paid = 0;
    const { output } = await check(PAID, {
      override: (header) => (hasId(header) && ++paid === 2 ? Promise.resolve(Response.json({ run: 99 })) : undefined),
    });
    expect(line(output, "resend")).toMatch(/^FAIL.*different answer/);
  });

  it("fails a seller whose other page accepts the same payment", async () => {
    const seller = fakeSeller();
    const { code, output } = await check(PAID, {
      override: (_header, url) => (url === URL_B ? Promise.resolve(seller.content()) : undefined),
    });
    expect(line(output, "other page")).toMatch(/^FAIL/);
    expect(code).toBe(1);
  });

  it.each([301, 404, 429, 503])("does not count a %i as a refusal", async (status) => {
    const { code, output } = await check(PAID, {
      override: (_header, url) => (url === URL_B ? Promise.resolve(new Response(null, { status })) : undefined),
    });
    expect(line(output, "other page")).toMatch(/^FAIL/);
    expect(code).toBe(1);
  });

  it("says the other page was not checked without --other-url", async () => {
    const { code, output } = await check([URL_A, "--yes"]);
    expect(line(output, "other page")).toMatch(/^NOT CHECKED/);
    expect(code).toBe(0);
  });

  it("shows the plan and pays nothing without --yes, without asking for a key", async () => {
    const { code, output, signersMade, sent } = await check([URL_A]);
    expect(output).toContain(live.asset);
    expect(output).toContain("10000");
    expect(output).toContain("20000");
    expect(output).toContain("--yes");
    expect(code).toBe(2);
    expect(signersMade).toBe(0);
    expect(sent).toEqual([]);
  });

  it.each<[string, SellerFlaws]>([
    ["on mainnet", { offer: { network: "sui:mainnet" } }],
    ["over the limit", { offer: { amount: "10001" } }],
  ])("refuses an offer %s", async (_name, flaws) => {
    const { code, signersMade, sent } = await check(PAID, flaws);
    expect(code).toBe(2);
    expect(signersMade).toBe(0);
    expect(sent).toEqual([]);
  });

  it("signs nothing when the price goes up after it was shown", async () => {
    let reads = 0;
    const { code, signed } = await check([...PAID, "--max-amount", "50000"], {}, (inner) => async (input, init) => {
      if (String(input) === URL_A && ++reads === 2) return askFor(URL_A, { amount: "20000" });
      return inner(input, init);
    });
    expect(code).toBe(2);
    expect(signed).toBe(0);
  });

  it("sends nothing when payTo changes after it was shown", async () => {
    let reads = 0;
    const { code, output, sent } = await check(PAID, {}, (inner) => async (input, init) => {
      if (String(input) === URL_A && ++reads === 2) return askFor(URL_A, { payTo: OTHER_PAYEE });
      return inner(input, init);
    });
    expect(output).toContain("changed payTo");
    expect(code).toBe(2);
    expect(sent).toEqual([]);
  });

  it("stops before paying when the page redirects", async () => {
    const { code, sent } = await check([URL_A, "--yes"], {}, (inner) => async (input, init) =>
      init?.redirect === "manual" && isUnpaid(init) ? new Response(null, { status: 301 }) : inner(input, init),
    );
    expect(code).toBe(2);
    expect(sent).toEqual([]);
  });

  it("never signs terms read through a redirect", async () => {
    let reads = 0;
    const { code, signed } = await check(PAID, {}, (inner) => async (input, init) => {
      if (String(input) === URL_A && isUnpaid(init) && ++reads === 2 && init?.redirect === "manual")
        return new Response(null, { status: 301 });
      return inner(input, init);
    });
    expect(code).toBe(2);
    expect(signed).toBe(0);
  });

  it("makes no second payment when the first one gets no content", async () => {
    const { code, output, signed } = await check(PAID, { isRefusingAll: true });
    expect(output).toMatch(/FAIL.*paying/);
    expect(code).toBe(1);
    expect(signed).toBe(1);
  });

  it.each([
    "http://seller.test/free",
    URL_A,
    `${URL_A}#x`,
    "http://elsewhere.test/paid/b",
    "https://seller.test/paid/b",
  ])("stops before paying when --other-url is %s", async (other) => {
    const { code, sent } = await check([URL_A, "--other-url", other, "--yes"], {}, (inner) => async (input, init) =>
      String(input).endsWith("/free") ? new Response("free") : inner(input, init),
    );
    expect(code).toBe(2);
    expect(sent).toEqual([]);
  });

  it.each<[string, object]>([
    ["network", { network: "sui:mainnet" }],
    ["asset", { asset: "0x2::sui::SUI" }],
    ["price", { amount: "20000" }],
    ["payee", { payTo: "0x1" }],
  ])("does not check another page with a different %s", async (_name, offer) => {
    const reached: string[] = [];
    const { code, output } = await check(PAID, {}, (inner) => async (input, init) => {
      if (String(input) !== URL_B) return inner(input, init);
      if (!isUnpaid(init)) reached.push(String(input));
      return askFor(URL_B, offer);
    });
    expect(line(output, "other page")).toMatch(/^NOT CHECKED.*same network, asset, price and payee/);
    expect(reached).toEqual([]);
    expect(code).toBe(0);
  });

  const paidWith = (status: number, isSettled: boolean): Wrap => (inner) => async (input, init) => {
    const response = await inner(input, init);
    if (isUnpaid(init) || response.status !== 200) return response;
    const headers = new Headers(response.headers);
    if (!isSettled) headers.delete(HEADER_PAYMENT_RESPONSE);
    return new Response(await response.arrayBuffer(), { status, headers });
  };

  it.each<[number, boolean]>([
    [302, false],
    [404, true],
  ])("stops when the first payment gets a %i (settled: %s)", async (status, isSettled) => {
    const { code, output, signed } = await check(PAID, {}, paidWith(status, isSettled));
    expect(output).toMatch(/FAIL.*paying/);
    expect(signed).toBe(1);
    expect(code).toBe(1);
  });

  it("counts a settled redirect as delivered", async () => {
    const { code, output } = await check(PAID, {}, paidWith(302, true));
    expect(line(output, "resend")).toMatch(/^PASS/);
    expect(code).toBe(0);
  });

  it("does not check twice at once when the seller requires a payment ID", async () => {
    const { output, signed } = await check(PAID, {}, requiringId);
    expect(line(output, "twice at once")).toMatch(/^NOT CHECKED.*requires a payment ID/);
    expect(output).toMatch(/payments +1\n/);
    expect(signed).toBe(1);
  });

  it.each([[[]], [[URL_A, "--max-amount", "0.5"]], [[URL_A, "--nope"]]])("rejects the arguments %j", async (argv) => {
    const { code, output } = await check(argv);
    expect(code).toBe(2);
    expect(output).toContain("usage:");
  });
});
