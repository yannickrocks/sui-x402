import type { Request, RequestHandler, Response as ExpressResponse } from "express";
import {
  HEADER_PAYMENT_SIGNATURE,
  cookiesToAdd,
  createSavedAnswers,
  ruleOutRerun,
  type SavedAnswersOptions,
} from "@sui-x402/core";
import { urlOf } from "./url.js";

const GIVE_UP_AFTER_DISCONNECT_MS = 10 * 60 * 1000;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/**
 * Gives a buyer who resends a payment the answer they already paid for. Mount
 * it before the paywall, either `x402()` in strict mode or `paymentMiddleware`
 * from `@x402/express`, on the same routes. The response is held back until the
 * answer is saved. The README lists its limits.
 */
export function savedAnswers(options?: SavedAnswersOptions): RequestHandler {
  const answers = createSavedAnswers(options);

  return (req, res, next) => {
    let restore: (() => void) | null = null;
    answers
      .handle(
        {
          origin: req,
          method: req.method,
          url: urlOf(req),
          paymentSignature: req.get(HEADER_PAYMENT_SIGNATURE) ?? null,
          readBody: (maxBytes) => readBody(req, maxBytes),
        },
        () => {
          const capture = captureResponse(res, () => ruleOutRerun(req));
          restore = capture.restore;
          next();
          return capture.response;
        }
      )
      .then(async (answer) => {
        const body = Buffer.from(await answer.arrayBuffer());
        if (res.destroyed) return;
        if (restore !== null) {
          restore();
          for (const name of res.getHeaderNames()) res.removeHeader(name);
        }
        send(res, answer, body);
      })
      .catch((error) => {
        if (res.destroyed) return;
        restore?.();
        next(error);
      });
  };
}

const send = (res: ExpressResponse, answer: Response, body: Buffer): void => {
  const current = [res.getHeader("set-cookie") ?? []].flat().map(String);
  const saved = cookiesToAdd(answer.headers.getSetCookie(), current);
  for (const [name, value] of answer.headers) {
    const isFromAnswer = name === "content-type" || name === "cache-control" || !res.hasHeader(name);
    if (name !== "set-cookie" && isFromAnswer) res.setHeader(name, value);
  }
  if (saved.length > 0) res.setHeader("set-cookie", [...current, ...saved]);
  res.statusCode = answer.status;
  res.end(body);
};

const captureResponse = (res: ExpressResponse, onGiveUp: () => void) => {
  const { writeHead, write, end, flushHeaders } = res;
  const chunks: Buffer[] = [];
  let isHeadWritten = false;
  let isEnded = false;
  let timer: NodeJS.Timeout | undefined;

  const push = (chunk: unknown, encoding: unknown): void => {
    if (typeof chunk === "string")
      chunks.push(Buffer.from(chunk, typeof encoding === "string" ? (encoding as BufferEncoding) : "utf8"));
    else if (chunk instanceof Uint8Array) chunks.push(Buffer.from(chunk));
  };
  const writeImplicitHead = (): void => {
    if (!isHeadWritten) res.writeHead(res.statusCode);
  };

  const response = new Promise<Response>((resolve, reject) => {
    res.writeHead = ((status: number, ...rest: unknown[]) => {
      isHeadWritten = true;
      res.statusCode = status;
      setHeaders(res, typeof rest[0] === "object" && rest[0] !== null ? rest[0] : rest[1]);
      return res;
    }) as ExpressResponse["writeHead"];

    res.write = ((chunk: unknown, encoding?: unknown, callback?: unknown) => {
      writeImplicitHead();
      if (!isEnded) push(chunk, encoding);
      const done = typeof encoding === "function" ? encoding : callback;
      if (typeof done === "function") process.nextTick(done as () => void);
      return true;
    }) as ExpressResponse["write"];

    res.end = ((...args: unknown[]) => {
      const callback = args.find((arg) => typeof arg === "function");
      if (callback !== undefined) res.once("finish", callback as () => void);
      if (isEnded) return res;
      writeImplicitHead();
      push(args[0], args[1]);
      isEnded = true;
      clearTimeout(timer);
      try {
        resolve(toResponse(res, Buffer.concat(chunks)));
      } catch (error) {
        reject(error);
      }
      return res;
    }) as ExpressResponse["end"];

    res.flushHeaders = () => {};

    const giveUpLater = (): void => {
      if (isEnded) return;
      timer = setTimeout(() => {
        isEnded = true;
        onGiveUp();
        reject(new Error("saved answers: the client disconnected and the response never ended"));
      }, GIVE_UP_AFTER_DISCONNECT_MS).unref();
    };
    if (res.destroyed) giveUpLater();
    else res.once("close", giveUpLater);
  });

  const restore = (): void => {
    Object.assign(res, { writeHead, write, end, flushHeaders });
  };
  return { response, restore };
};

const setHeaders = (res: ExpressResponse, headers: unknown): void => {
  if (typeof headers !== "object" || headers === null) return;
  const entries: [string, unknown][] = Array.isArray(headers)
    ? headers.flatMap((name, i) => (i % 2 === 0 ? [[String(name), headers[i + 1]] as [string, unknown]] : []))
    : Object.entries(headers);
  for (const [name] of entries) res.removeHeader(name);
  for (const [name, value] of entries)
    if (value !== undefined) res.appendHeader(name, Array.isArray(value) ? value.map(String) : String(value));
};

const toResponse = (res: ExpressResponse, body: Buffer): Response => {
  const headers = new Headers();
  for (const [name, value] of Object.entries(res.getHeaders()))
    for (const item of [value ?? []].flat()) headers.append(name, String(item));
  if (body.byteLength > 0) headers.delete("content-length");
  const hasNoBody = body.byteLength === 0 || NULL_BODY_STATUSES.has(res.statusCode);
  return new Response(hasNoBody ? null : new Uint8Array(body), { status: res.statusCode, headers });
};

const readBody = async (req: Request, maxBytes: number): Promise<Uint8Array<ArrayBuffer> | null> => {
  const hasNoBody = req.headers["transfer-encoding"] === undefined && !Number(req.headers["content-length"]);
  if (hasNoBody) return new Uint8Array();
  if (req.readableDidRead) {
    const body: unknown = req.body;
    if (body === undefined)
      throw new Error("saved answers: the request body was read before savedAnswers() and req.body is not set");
    return new Uint8Array(Buffer.from(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body)));
  }
  if (Number(req.headers["content-length"]) > maxBytes) return null;
  const hasArrivedEmpty = (): boolean => req.complete && req.readableLength === 0;
  if (hasArrivedEmpty()) return new Uint8Array();
  const cutOff = () => new Error("saved answers: the request ended before its body arrived");
  if (req.destroyed) throw cutOff();
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const stop = () => req.off("readable", take).off("end", take).off("aborted", fail).off("error", fail);
    const fail = () => {
      stop();
      reject(cutOff());
    };
    const take = () => {
      while (req.readableLength > 0) {
        const chunk = req.read() as Buffer;
        size += chunk.byteLength;
        if (size > maxBytes) {
          stop();
          req.resume();
          resolve(null);
          return;
        }
        chunks.push(chunk);
      }
      if (!req.complete) return;
      const body = Buffer.concat(chunks);
      if (body.byteLength > 0) req.unshift(body);
      stop();
      resolve(new Uint8Array(body));
    };
    req.on("readable", take).once("end", take).once("aborted", fail).once("error", fail);
  });
};
