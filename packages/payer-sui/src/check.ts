import { parseArgs } from "node:util";
import { normalizeStructTag, normalizeSuiAddress } from "@mysten/sui/utils";
import {
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  PAYMENT_IDENTIFIER,
  PaymentPayload,
  PaymentRequired,
  SettleResponse,
  decodeHeader,
  decodeHeaderVerbatim,
  encodeHeader,
  type PaymentRequirements,
} from "@sui-x402/core";
import { SuiX402Payer } from "./payer.js";
import type { PayerSigner } from "./signer.js";
import type { PaymentClient } from "./tx.js";

const USAGE = "usage: sui-x402-check <url> [--other-url <url>] [--max-amount <atomic units>] [--yes]";
const DEFAULT_MAX_AMOUNT = "10000";
const REQUEST_TIMEOUT_MS = 120_000;
const REFUSAL_STATUSES = new Set([400, 402, 403, 409]);

export interface CheckDeps {
  client: PaymentClient;
  signer: () => PayerSigner;
  fetch: typeof globalThis.fetch;
  print: (line: string) => void;
  waitForSettlement: (digest: string) => Promise<void>;
}

interface Answer {
  verdict: "delivered" | "refused" | "unclear";
  status: number | null;
  body: Buffer;
  summary: string;
}

interface Result {
  outcome: "PASS" | "FAIL" | "NOT CHECKED";
  detail: string;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const isSettled = (response: Response): boolean => {
  const header = response.headers.get(HEADER_PAYMENT_RESPONSE);
  if (header === null) return false;
  try {
    return decodeHeader(header, SettleResponse).success;
  } catch {
    return false;
  }
};

const send = async (deps: CheckDeps, url: string, payment: string): Promise<Answer> => {
  try {
    const response = await deps.fetch(url, {
      headers: { [HEADER_PAYMENT_SIGNATURE]: payment },
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const { status } = response;
    const body = Buffer.from(await response.arrayBuffer());
    const hasSettled = isSettled(response);
    const isDelivered = response.ok || (hasSettled && status < 400);
    const isRefused = !hasSettled && REFUSAL_STATUSES.has(status);
    return {
      verdict: isDelivered ? "delivered" : isRefused ? "refused" : "unclear",
      status,
      body,
      summary: `HTTP ${status}`,
    };
  } catch (error) {
    return { verdict: "unclear", status: null, body: Buffer.alloc(0), summary: messageOf(error) };
  }
};

const unpaidTerms = async (deps: CheckDeps, url: string): Promise<PaymentRequired> => {
  const response = await deps.fetch(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (response.status !== 402) throw new Error(`${url} answered ${response.status} without a payment, expected 402`);
  const header = response.headers.get(HEADER_PAYMENT_REQUIRED);
  try {
    return header === null ? PaymentRequired.parse(await response.json()) : decodeHeader(header, PaymentRequired);
  } catch {
    throw new Error(`${url}: cannot read the payment terms (only x402 v2 offers on Sui networks are supported)`);
  }
};

const signPayment = async (
  deps: CheckDeps,
  signer: PayerSigner,
  url: string,
  offer: PaymentRequirements
): Promise<{ payment: string; digest: string }> => {
  let payment = "";
  const payer = new SuiX402Payer({
    client: deps.client,
    signer,
    select: { assets: [offer.asset], maxAmount: { [offer.asset]: BigInt(offer.amount) } },
    fetch: async (input, init) => {
      const header = new Headers(init?.headers).get(HEADER_PAYMENT_SIGNATURE);
      if (header === null) return deps.fetch(input, init);
      payment = header;
      return new Response(null, { status: 400 });
    },
  });
  const { sent } = await payer.fetchWithReceipt(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (sent === null) throw new Error(`${url} stopped asking for a payment`);
  if (sent.accepted.payTo !== offer.payTo) throw new Error("the seller changed payTo after it was shown");
  return { payment, digest: sent.digest };
};

const withoutId = (payment: string): { copy: string; hasId: boolean } => {
  const { raw, value } = decodeHeaderVerbatim(payment, PaymentPayload);
  const { [PAYMENT_IDENTIFIER]: id, ...extensions } = value.extensions ?? {};
  return { copy: encodeHeader(Object.assign({}, raw, { extensions })), hasId: id !== undefined };
};

const withNewId = (payment: string): string => {
  const { raw, value } = decodeHeaderVerbatim(payment, PaymentPayload);
  const id = `pay_${crypto.randomUUID().replaceAll("-", "")}`;
  const extensions = { ...value.extensions, [PAYMENT_IDENTIFIER]: { info: { required: false, id } } };
  return encodeHeader(Object.assign({}, raw, { extensions }));
};

const resendResult = (first: Answer, again: Answer, hasId: boolean): Result => {
  if (again.verdict === "delivered") {
    return again.status === first.status && again.body.equals(first.body)
      ? { outcome: "PASS", detail: "the buyer got the same answer again" }
      : { outcome: "FAIL", detail: `the resend got a different answer (${again.summary}): one payment, two answers` };
  }
  if (again.verdict === "unclear") return { outcome: "FAIL", detail: `no clear answer (${again.summary})` };
  const why = hasId ? "" : "; the seller does not declare payment-identifier";
  return { outcome: "FAIL", detail: `paid answer is lost on resend (${again.summary}, no second charge${why})` };
};

const refusalResult = (answers: Answer[], refused: string, delivered: string): Result => {
  const summary = [...new Set(answers.map((answer) => answer.summary))].join(", ");
  if (answers.some((answer) => answer.verdict === "delivered"))
    return { outcome: "FAIL", detail: `${delivered} (${summary})` };
  if (answers.some((answer) => answer.verdict === "unclear"))
    return { outcome: "FAIL", detail: `no clear refusal (${summary})` };
  return { outcome: "PASS", detail: `${refused} (${summary})` };
};

const concurrentResult = (answers: [Answer, Answer]): Result => {
  const summary = answers.map((answer) => answer.summary).join(", ");
  const delivered = answers.filter((answer) => answer.verdict === "delivered").length;
  if (delivered === 2) return { outcome: "FAIL", detail: `one payment delivered twice (${summary})` };
  if (delivered === 0) return { outcome: "FAIL", detail: `neither request got the content (${summary})` };
  if (answers.some((answer) => answer.verdict === "unclear"))
    return { outcome: "FAIL", detail: `one delivered, the other got no clear refusal (${summary})` };
  return { outcome: "PASS", detail: `delivered once, the other refused (${summary})` };
};

const isSameOffer = (a: PaymentRequirements, b: PaymentRequirements): boolean =>
  a.network === b.network &&
  normalizeStructTag(a.asset) === normalizeStructTag(b.asset) &&
  a.amount === b.amount &&
  normalizeSuiAddress(a.payTo) === normalizeSuiAddress(b.payTo);

const requiresId = ({ extensions }: PaymentRequired): boolean => {
  const declared = extensions?.[PAYMENT_IDENTIFIER];
  if (typeof declared !== "object" || declared === null || !("info" in declared)) return false;
  const { info } = declared;
  return typeof info === "object" && info !== null && "required" in info && info.required === true;
};

const pageOf = (url: string): URL => Object.assign(new URL(url), { hash: "" });

const parse = (argv: string[]) => {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      "other-url": { type: "string" },
      "max-amount": { type: "string", default: DEFAULT_MAX_AMOUNT },
      yes: { type: "boolean", default: false },
    },
  });
  const [url, ...extra] = positionals;
  if (url === undefined || extra.length > 0) throw new Error("expected exactly one <url>");
  const maxAmount = values["max-amount"];
  if (!/^[1-9][0-9]*$/.test(maxAmount)) throw new Error("--max-amount must be a whole number of atomic units");
  return { url, otherUrl: values["other-url"], maxAmount: BigInt(maxAmount), isConfirmed: values.yes };
};

const check = async (deps: CheckDeps, args: ReturnType<typeof parse>): Promise<number> => {
  const { url, otherUrl, maxAmount, isConfirmed } = args;
  const { print } = deps;
  const terms = await unpaidTerms(deps, url);
  const { accepts } = terms;
  const offer = accepts.find((o) => o.network === "sui:testnet" && BigInt(o.amount) <= maxAmount);
  if (offer === undefined) {
    const offers = accepts.map((o) => `${o.amount} on ${o.network}`).join(", ");
    throw new Error(`no sui:testnet offer at or under the limit of ${maxAmount} atomic units (offered: ${offers})`);
  }
  let isOtherComparable = false;
  if (otherUrl !== undefined) {
    const [page, other] = [pageOf(url), pageOf(otherUrl)];
    if (other.origin !== page.origin) throw new Error("--other-url must be on the same origin as <url>");
    if (other.href === page.href) throw new Error("--other-url must be a different page");
    isOtherComparable = (await unpaidTerms(deps, otherUrl)).accepts.some((o) => isSameOffer(o, offer));
  }
  const isIdRequired = requiresId(terms);
  const payments = isIdRequired ? 1n : 2n;

  print(`network   sui:testnet`);
  print(`asset     ${offer.asset}`);
  print(`price     ${offer.amount} atomic units, to ${offer.payTo}`);
  print(`limit     ${maxAmount} atomic units per payment`);
  print(`payments  ${payments}`);
  print(`maximum   ${BigInt(offer.amount) * payments} atomic units, plus testnet gas`);
  if (!isConfirmed) {
    print("Nothing was paid or checked. Add --yes to run the checks.");
    return 2;
  }

  const signer = deps.signer();
  const results: Result["outcome"][] = [];
  const report = (name: string, { outcome, detail }: Result): void => {
    results.push(outcome);
    print(`${outcome.padEnd(4)}  ${name}: ${detail}`);
  };
  const summarize = (): number => {
    const failed = results.filter((outcome) => outcome === "FAIL").length;
    const skipped = results.filter((outcome) => outcome === "NOT CHECKED").length;
    print(`${results.length - failed - skipped} passed, ${failed} failed, ${skipped} not checked`);
    return failed === 0 ? 0 : 1;
  };

  const { payment, digest } = await signPayment(deps, signer, url, offer);
  print(`payment 1 ${digest}`);
  const first = await send(deps, url, payment);
  if (first.verdict !== "delivered") {
    report("paying", { outcome: "FAIL", detail: `no content for the payment (${first.summary}), stopped` });
    return summarize();
  }
  const { copy, hasId } = withoutId(payment);
  report("resend", resendResult(first, await send(deps, url, payment), hasId));
  const copies = [await send(deps, url, copy), await send(deps, url, withNewId(payment))];
  report(
    "copied payment",
    refusalResult(copies, "refused without an ID and with a new one", "delivered to someone who copied the payment")
  );
  if (otherUrl === undefined) {
    report("other page", { outcome: "NOT CHECKED", detail: "pass --other-url with a second paid page" });
  } else if (!isOtherComparable) {
    const detail = "--other-url has no offer with the same network, asset, price and payee";
    report("other page", { outcome: "NOT CHECKED", detail });
  } else {
    const answers = [await send(deps, otherUrl, payment), await send(deps, otherUrl, copy)];
    report("other page", refusalResult(answers, "stayed locked", "unlocked by a payment used on another page"));
  }

  if (isIdRequired) {
    const detail = "the seller requires a payment ID, so copies sent without it prove nothing";
    report("twice at once", { outcome: "NOT CHECKED", detail });
    return summarize();
  }
  try {
    await deps.waitForSettlement(digest);
    const second = await signPayment(deps, signer, url, offer);
    print(`payment 2 ${second.digest}`);
    const twin = withoutId(second.payment).copy;
    report("twice at once", concurrentResult(await Promise.all([send(deps, url, twin), send(deps, url, twin)])));
  } catch (error) {
    report("twice at once", { outcome: "FAIL", detail: `could not run: ${messageOf(error)}` });
  }
  return summarize();
};

export const runCheck = async (argv: string[], deps: CheckDeps): Promise<number> => {
  let args: ReturnType<typeof parse>;
  try {
    args = parse(argv);
  } catch (error) {
    deps.print(messageOf(error));
    deps.print(USAGE);
    return 2;
  }
  try {
    return await check(deps, args);
  } catch (error) {
    deps.print(`error: ${messageOf(error)}`);
    return 2;
  }
};
