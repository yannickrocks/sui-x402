import {
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HeaderError,
  PAYMENT_IDENTIFIER,
  PaymentPayload,
  PaymentRequired,
  SettleResponse,
  decodeHeader,
  decodeHeaderVerbatim,
  encodeHeader,
  type Seller,
  type SellerDecision,
  type SellerRequest,
} from "./index.js";
import { z } from "zod";

const PAYMENT_ID_PATTERN = /^[a-zA-Z0-9_-]{16,128}$/;
const PaymentIdentifier = z.object({
  info: z.object({ id: z.string().regex(PAYMENT_ID_PATTERN) }),
});
const DEFAULT_TTL_MS = 60 * 60 * 1000;
const DEFAULT_MAX_ANSWER_BYTES = 256 * 1024;
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_MAX_RECORDS = 1000;
const MAX_HANDLER_RUNS = 3;
const RETRY_AFTER_SECONDS = "5";
const NOT_CHARGED_REASONS = new Set([
  "insufficient_funds",
  "invalid_network",
  "network_mismatch",
  "invalid_payload",
  "invalid_payment_requirements",
  "unsupported_scheme",
  "invalid_x402_version",
  "invalid_exact_sui_payload_signature",
  "invalid_exact_sui_payload_invalid_signature",
  "invalid_exact_sui_payload_recipient_mismatch",
  "invalid_exact_sui_payload_value_mismatch",
  "invalid_exact_sui_payload_transfer_mismatch",
  "invalid_exact_sui_payload_transaction_could_not_be_decoded",
  "invalid_exact_sui_payload_missing_sender",
  "invalid_exact_sui_payload_missing_nonce",
  "invalid_exact_sui_payload_invalid_expiration",
]);
const UNLIKELY_CHARGE_REASONS = new Set([
  "duplicate_settlement",
  "invalid_transaction_state",
  "invalid_exact_sui_payload_already_executed",
  "invalid_exact_sui_payload_simulation_failed",
  "transaction_failed",
]);

const PAYMENT_IDENTIFIER_DECLARATION = {
  info: { required: false },
  schema: {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      required: { type: "boolean" },
      id: { type: "string", pattern: PAYMENT_ID_PATTERN.source },
    },
    required: ["required"],
  },
};

/** A paid response as it was sent to the buyer. */
export interface SavedAnswer {
  status: number;
  headers: [string, string][];
  body: Uint8Array<ArrayBuffer>;
}

/** A handler that failed after its payment settled, and may run again. */
export interface FailedRun {
  /** The `PAYMENT-RESPONSE` header of the settlement. */
  settlement: string;
  /** The terms it settled under. Only a seller with the same ones runs the handler again. */
  terms: string;
  /** How often the handler has run. */
  runs: number;
  /** No run starts from this time on, in milliseconds since the epoch. */
  deadline: number;
}

/** What a store keeps about one payment. */
export interface PaymentRecord {
  /** Hash of the buyer's payment ID. */
  key: string;
  /** Hash of the method, URL, body and transaction the ID was first used with. */
  fingerprint: string;
  /**
   * - `started`: the request runs. If it stays this way the process stopped midway.
   * - `unresolved`: the buyer may have paid without getting an answer. Kept until the seller deletes it
   *   (`expiresAt` is null) when this request may have settled it. Otherwise, including when the
   *   facilitator reports an earlier settlement, it expires.
   * - `saved`: paid and delivered, `answer` is set.
   * - `not_saved`: paid and delivered, but the answer was over the size limit.
   */
  state: "started" | "unresolved" | "saved" | "not_saved";
  method: string;
  path: string;
  /** The buyer's transaction, base64. Its digest finds the payment on chain. */
  transaction: string;
  /** When the latest attempt started, in milliseconds since the epoch. */
  startedAt: number;
  /** When the record may be dropped, or null to keep it until the seller deletes it. */
  expiresAt: number | null;
  answer: SavedAnswer | null;
  /** Set only with `shouldRerunFailedHandler`, on an `unresolved` record. A store must keep it. */
  rerun: FailedRun | null;
}

/** The answer to a `claim`. */
export interface Claim {
  /** Whether the caller may run this payment now. */
  isClaimed: boolean;
  /** The record that was stored before, if any. */
  previous: PaymentRecord | null;
}

/**
 * Where payment records live. Several server instances need one shared store,
 * and both writes must be atomic across them.
 */
export interface SavedAnswerStore {
  /**
   * Stores the `started` record and returns `isClaimed: true` when no unexpired
   * record has its key, or when that record is `unresolved` with the same
   * fingerprint. Otherwise changes nothing. Must not remove a saved answer to
   * make room.
   */
  claim(record: PaymentRecord): Promise<Claim>;
  /** Stores the outcome of a claimed payment. Changes nothing if the stored record is not `started`. */
  finish(record: PaymentRecord): Promise<void>;
  /** Removes the record with this key, if any. */
  delete(key: string): Promise<void>;
}

/**
 * The saved cookies to send with the current ones: those the current response does not set.
 * @internal
 */
export const cookiesToAdd = (saved: string[], current: string[]): string[] => {
  const currentNames = new Set(current.map(cookieName));
  return saved.filter((cookie) => !currentNames.has(cookieName(cookie)));
};

type Settled = Pick<FailedRun, "settlement" | "terms">;

interface Payment {
  earlier: Settled | null;
  settled: Settled | null;
  hasSettleFirstPaywall: boolean;
  isRerunRuledOut: boolean;
}

const payments = new WeakMap<object, Payment>();

/**
 * `seller.handle` for the adapters' paywalls: a payment that `savedAnswers`
 * marked for a rerun is neither verified nor settled again.
 * @internal
 */
export const handlePayment = async (
  seller: Seller,
  request: SellerRequest,
  origin: object
): Promise<SellerDecision> => {
  const payment = payments.get(origin);
  if (payment === undefined) return seller.handle(request);
  payment.hasSettleFirstPaywall ||= seller.mode === "strict";
  const { payTo, amount, asset, network } = seller.requirements;
  const terms = JSON.stringify([network, payTo, asset, amount]);
  const earlier = payment.earlier;
  payment.earlier = null;
  if (seller.mode === "strict" && earlier?.terms === terms) {
    payment.settled = earlier;
    return { kind: "fulfill", headers: { [HEADER_PAYMENT_RESPONSE]: earlier.settlement }, settleAfter: null };
  }
  const decision = await seller.handle(request);
  if (decision.kind === "fulfill" && decision.settleAfter === null) {
    const settlement = decision.headers[HEADER_PAYMENT_RESPONSE];
    if (settlement !== undefined) payment.settled = { settlement, terms };
  }
  return decision;
};

/** @internal */
export const ruleOutRerun = (origin: object): void => {
  const payment = payments.get(origin);
  if (payment !== undefined) payment.isRerunRuledOut = true;
};

const cookieName = (cookie: string): string => cookie.slice(0, cookie.indexOf("="));

const isPermanent = ({ state, expiresAt }: PaymentRecord): boolean =>
  state === "unresolved" && expiresAt === null;

/**
 * Keeps records in memory, for a single process. Everything is lost on a
 * restart, unresolved payments included.
 *
 * `maxRecords` applies to each kind of record on its own: when full, the oldest
 * expiring one makes room for a newer one of the same state, and new payments
 * are refused while that many are running, or that many need the seller. A
 * transaction that needs the seller is kept under the first ID whose request
 * ended, and under one more if that one's handler may run again.
 */
export class MemoryAnswerStore implements SavedAnswerStore {
  readonly #records = new Map<string, PaymentRecord>();
  readonly #maxRecords: number;
  readonly #now: () => number;

  constructor(options: { maxRecords?: number; now?: () => number } = {}) {
    this.#maxRecords = options.maxRecords ?? DEFAULT_MAX_RECORDS;
    this.#now = options.now ?? Date.now;
  }

  async claim(record: PaymentRecord): Promise<Claim> {
    this.#dropExpired();
    const previous = this.#records.get(record.key) ?? null;
    if (previous === null) {
      const records = [...this.#records.values()];
      const running = records.filter(({ state }) => state === "started");
      const permanent = records.filter(isPermanent);
      if (Math.max(running.length, permanent.length) >= this.#maxRecords)
        throw new Error("saved answers: the store is full of running or unresolved payments");
    } else if (previous.state !== "unresolved" || previous.fingerprint !== record.fingerprint)
      return { isClaimed: false, previous };
    this.#records.set(record.key, record);
    return { isClaimed: true, previous };
  }

  async finish(record: PaymentRecord): Promise<void> {
    if (this.#records.get(record.key)?.state !== "started") return;
    this.#records.delete(record.key);
    const isOnRecord = [...this.#records.values()].some(
      (other) =>
        isPermanent(other) && other.transaction === record.transaction && (!record.rerun || other.rerun)
    );
    if (isPermanent(record) && isOnRecord) return;
    this.#records.set(record.key, record);
    const expiring = [...this.#records.values()].filter(
      ({ state, expiresAt }) => state === record.state && expiresAt !== null
    );
    const [oldest] = expiring;
    if (oldest !== undefined && expiring.length > this.#maxRecords) this.#records.delete(oldest.key);
  }

  async delete(key: string): Promise<void> {
    this.#records.delete(key);
  }

  /** Payments that may have been taken without an answer. Check each on chain, then `delete` its key. */
  unresolved(): PaymentRecord[] {
    this.#dropExpired();
    return [...this.#records.values()].filter(({ state }) => state === "unresolved");
  }

  #dropExpired(): void {
    for (const [key, { expiresAt }] of this.#records)
      if (expiresAt !== null && expiresAt <= this.#now()) this.#records.delete(key);
  }
}

export interface SavedAnswersOptions {
  /** Defaults to a new `MemoryAnswerStore`. */
  store?: SavedAnswerStore;
  /** How long an answer can be collected again. Defaults to one hour. */
  ttlMs?: number;
  /** Larger answers are delivered but not saved. Defaults to 256 KiB. */
  maxAnswerBytes?: number;
  /**
   * Requests with a payment ID and a larger body get a `413`, before the
   * payment is taken. Defaults to 1 MiB.
   */
  maxBodyBytes?: number;
  /** Called when the store fails. Defaults to `console.error`. */
  onStoreError?: (error: unknown) => void;
  now?: () => number;
  /**
   * Runs the handler again when it threw or answered 5xx after this library's
   * paywall settled the payment and the buyer resends it: at most 3 runs in
   * total, within `ttlMs` of the first failed one. A handler with side effects
   * then does them more than once. Do not combine it with a middleware that
   * answers for a handler that is still running, such as a timeout: the next run
   * can then overlap it. Off by default.
   */
  shouldRerunFailedHandler?: boolean;
}

export interface SavedAnswerRequest {
  method: string;
  url: string;
  paymentSignature: string | null;
  /** Resolves to null, without reading further, when the body is larger than `maxBytes`. */
  readBody: (maxBytes: number) => Promise<Uint8Array<ArrayBuffer> | null>;
  /**
   * The object the paywall gives `handlePayment` for this request. Needed to
   * rerun a handler, and to tell whether a payment had settled when `run` throws:
   * without it, every payment whose `run` throws is kept until the seller deletes it.
   */
  origin?: object;
}

export interface SavedAnswers {
  /** Answers from the store, or calls `run` (the paywall and its handler) and saves a paid answer. */
  handle(request: SavedAnswerRequest, run: () => Promise<Response>): Promise<Response>;
}

/**
 * Gives a buyer who resends a payment the answer they already paid for. Works
 * in front of any x402 paywall that sends `PAYMENT-RESPONSE` whenever it
 * attempted a settlement; it never verifies or settles a payment.
 *
 * A settled transaction and its signature are public, so a payment alone does
 * not show who is asking. An answer is only returned to a request that also
 * carries the buyer's `payment-identifier`, which never goes on chain. Payments
 * without one pass straight through.
 */
export function createSavedAnswers(options: SavedAnswersOptions = {}): SavedAnswers {
  const now = options.now ?? Date.now;
  const store = options.store ?? new MemoryAnswerStore({ now });
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const maxAnswerBytes = options.maxAnswerBytes ?? DEFAULT_MAX_ANSWER_BYTES;
  const onStoreError =
    options.onStoreError ?? ((error) => console.error("saved answers: store failed", error));
  const running = new Map<string, { fingerprint: string; answer: Promise<Response> }>();

  const shouldRerun = options.shouldRerunFailedHandler ?? false;

  const attempt = async (
    record: PaymentRecord,
    run: () => Promise<Response>,
    origin: object | undefined
  ): Promise<Response> => {
    let claim: Claim;
    try {
      claim = await store.claim(record);
    } catch (error) {
      onStoreError(error);
      return unavailable("this payment could not be recorded and was not taken");
    }
    const { isClaimed, previous } = claim;
    if (!isClaimed) {
      if (previous !== null && previous.fingerprint !== record.fingerprint) return idConflict();
      if (previous !== null && previous.answer !== null) return toResponse(previous.answer);
      if (previous?.state === "not_saved")
        return problem(409, "this payment was already answered, and the answer was too large to save");
      return unavailable("this payment is still being processed; send the same one again, do not pay twice");
    }

    const update = async (write: () => Promise<void>): Promise<void> => {
      try {
        await write();
      } catch (error) {
        onStoreError(error);
      }
    };
    const failedBefore = previous?.rerun ?? null;
    const canRunAgain =
      shouldRerun && failedBefore !== null && failedBefore.runs < MAX_HANDLER_RUNS && now() < failedBefore.deadline;
    const payment: Payment = {
      earlier: canRunAgain ? failedBefore : null,
      settled: null,
      hasSettleFirstPaywall: false,
      isRerunRuledOut: false,
    };
    if (origin !== undefined) payments.set(origin, payment);
    const rerunAfter = (hasFailed: boolean): FailedRun | null => {
      if (!shouldRerun || payment.settled === null) return failedBefore;
      if (!hasFailed || payment.isRerunRuledOut) return null;
      const { settlement, terms } = payment.settled;
      return {
        settlement,
        terms,
        runs: (failedBefore?.runs ?? 0) + 1,
        deadline: failedBefore?.deadline ?? now() + ttlMs,
      };
    };
    const keepUnresolved = (expiresAt: number | null, rerun: FailedRun | null) =>
      update(() => store.finish({ ...record, state: "unresolved", expiresAt, rerun }));

    let response: Response;
    let settle: SettleResponse | null = null;
    let answer: SavedAnswer | null = null;
    try {
      response = await run();
      settle = readHeader(response, HEADER_PAYMENT_RESPONSE, SettleResponse);
      if (settle?.success && response.status < 400) answer = await toAnswer(response);
    } catch (error) {
      const canBeCharged =
        origin === undefined ||
        payment.hasSettleFirstPaywall ||
        payment.settled !== null ||
        settle !== null ||
        previous?.expiresAt === null;
      await keepUnresolved(canBeCharged ? null : now() + ttlMs, rerunAfter(true));
      throw error;
    }

    if (answer !== null) {
      const isSmallEnough = answer.body.byteLength <= maxAnswerBytes;
      await update(() =>
        store.finish({
          ...record,
          state: isSmallEnough ? "saved" : "not_saved",
          answer: isSmallEnough ? answer : null,
          expiresAt: now() + ttlMs,
        })
      );
      return toResponse(answer);
    }
    const charge = chargeOf(response, settle);
    const rerun = rerunAfter(response.status >= 500);
    if (payment.settled !== null || charge === "possible" || previous?.expiresAt === null)
      await keepUnresolved(null, rerun);
    else if (charge === "unlikely" || previous !== null) await keepUnresolved(now() + ttlMs, rerun);
    else await update(() => store.delete(record.key));
    return withIdentifierDeclared(response);
  };

  return {
    async handle(request, run) {
      const record = await recordOf(request, maxBodyBytes, now());
      if (record === "body_too_large") return problem(413, "the request body is too large");
      if (record === null) return withIdentifierDeclared(await run());
      for (;;) {
        const current = running.get(record.key);
        if (current === undefined) break;
        if (current.fingerprint !== record.fingerprint) return idConflict();
        await Promise.allSettled([current.answer]);
      }
      const answer = attempt(record, run, request.origin).finally(() => running.delete(record.key));
      running.set(record.key, { fingerprint: record.fingerprint, answer });
      return answer;
    },
  };
}

const chargeOf = (response: Response, settle: SettleResponse | null): "none" | "unlikely" | "possible" => {
  if (!response.headers.has(HEADER_PAYMENT_RESPONSE)) {
    const hasNoTerms = response.status === 402 && !response.headers.has(HEADER_PAYMENT_REQUIRED);
    return hasNoTerms || response.status >= 500 ? "unlikely" : "none";
  }
  const reason = settle?.errorReason;
  if (settle === null || settle.success || reason === undefined) return "possible";
  if (UNLIKELY_CHARGE_REASONS.has(reason)) return "unlikely";
  return settle.transaction === "" && NOT_CHARGED_REASONS.has(reason) ? "none" : "possible";
};

/**
 * Reads a body, or returns null and stops once it is larger than `maxBytes`.
 * @internal
 */
export const readBodyUpTo = async (
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number
): Promise<Uint8Array<ArrayBuffer> | null> => {
  if (stream === null) return new Uint8Array();
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new Uint8Array(Buffer.concat(chunks));
    size += value.byteLength;
    if (size > maxBytes) {
      void reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
};

const recordOf = async (
  request: SavedAnswerRequest,
  maxBodyBytes: number,
  startedAt: number
): Promise<PaymentRecord | "body_too_large" | null> => {
  if (request.paymentSignature === null) return null;
  const payment = parseHeader(request.paymentSignature, PaymentPayload);
  const identifier = PaymentIdentifier.safeParse(payment?.extensions?.[PAYMENT_IDENTIFIER]);
  if (payment === null || !identifier.success) return null;
  const requestBody = await request.readBody(maxBodyBytes);
  if (requestBody === null || requestBody.byteLength > maxBodyBytes) return "body_too_large";
  const transactionBytes = Uint8Array.from(Buffer.from(payment.payload.transaction, "base64"));
  const { pathname, search } = new URL(request.url);
  const path = pathname + search;
  const [key, body, bytes] = await Promise.all([
    sha256(new TextEncoder().encode(identifier.data.info.id)),
    sha256(requestBody),
    sha256(transactionBytes),
  ]);
  const fingerprint = await sha256(
    new TextEncoder().encode(JSON.stringify([request.method, path, body, bytes]))
  );
  return {
    key,
    fingerprint,
    state: "started",
    method: request.method,
    path,
    transaction: Buffer.from(transactionBytes).toString("base64"),
    startedAt,
    expiresAt: null,
    answer: null,
    rerun: null,
  };
};

const sha256 = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> =>
  Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");

const parseHeader = <T>(value: string, schema: z.ZodType<T>): T | null => {
  try {
    return decodeHeader(value, schema);
  } catch (error) {
    if (error instanceof HeaderError) return null;
    throw error;
  }
};

const readHeader = <T>(response: Response, name: string, schema: z.ZodType<T>): T | null => {
  const value = response.headers.get(name);
  return value === null ? null : parseHeader(value, schema);
};

const toAnswer = async (response: Response): Promise<SavedAnswer> => {
  const headers = new Headers(response.headers);
  headers.set("cache-control", "private, no-store");
  return {
    status: response.status,
    headers: [...headers],
    body: new Uint8Array(await response.arrayBuffer()),
  };
};

const toResponse = ({ status, headers, body }: SavedAnswer): Response =>
  new Response(body.byteLength === 0 ? null : body, { status, headers });

const withIdentifierDeclared = (response: Response): Response => {
  const header = response.headers.get(HEADER_PAYMENT_REQUIRED);
  if (response.status !== 402 || header === null) return response;
  let terms: { raw: unknown; value: PaymentRequired };
  try {
    terms = decodeHeaderVerbatim(header, PaymentRequired);
  } catch (error) {
    if (error instanceof HeaderError) return response;
    throw error;
  }
  const { extensions } = terms.value;
  if (extensions?.[PAYMENT_IDENTIFIER] !== undefined) return response;
  const headers = new Headers(response.headers);
  headers.set(
    HEADER_PAYMENT_REQUIRED,
    encodeHeader(
      Object.assign({}, terms.raw, {
        extensions: { ...extensions, [PAYMENT_IDENTIFIER]: PAYMENT_IDENTIFIER_DECLARATION },
      })
    )
  );
  return new Response(response.body, { status: response.status, headers });
};

const problem = (status: number, error: string, headers: Record<string, string> = {}): Response =>
  Response.json({ error }, { status, headers: { "cache-control": "no-store", ...headers } });

const unavailable = (error: string): Response =>
  problem(503, error, { "retry-after": RETRY_AFTER_SECONDS });

const idConflict = (): Response =>
  problem(409, "this payment ID was already used for a different request");
