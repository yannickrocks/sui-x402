import { HEADER_PAYMENT_SIGNATURE, MemoryAnswerStore } from "@sui-x402/core";
import { ExactSuiScheme } from "@mysten-incubation/x402-sui/exact/server";
import { x402ResourceServer } from "@x402/core/server";
import { withX402 as withOfficialX402 } from "@x402/next";
import { NextRequest, NextResponse } from "next/server.js";
import { describe, expect, it } from "vitest";
import {
  accepts,
  createFacilitator,
  runSavedAnswersConformance,
  sellerOptions,
  signedHeader,
  type SavedAnswersTarget,
} from "../../core/test/saved-answers-conformance.js";
import { type RouteHandler, withSavedAnswers, withX402 } from "../src/index.js";

type Handler = (request: Request) => Response | Promise<Response>;

const nextTarget: SavedAnswersTarget<(handler: Handler) => RouteHandler<unknown, NextRequest>> = {
  name: "@sui-x402/next",
  paywalls: [
    {
      name: "@x402/next",
      isOurs: false,
      isThrowKeptForGood: true,
      create: ({ client }) => {
        const server = new x402ResourceServer(client).register("sui:*", new ExactSuiScheme());
        return (handler) =>
          withOfficialX402(
            async (request: NextRequest) => {
              const answer = await handler(request);
              return new NextResponse(answer.body, answer);
            },
            { accepts },
            server
          );
      },
    },
    { name: "@sui-x402/next", isOurs: true, isThrowKeptForGood: true, create: (facilitator) => (handler) => withX402(sellerOptions(facilitator))(handler) },
  ],
  serve: async ({ paywall, store, handler, outer, options }) => {
    const route = withSavedAnswers({ store, ...options })(paywall(handler));
    return {
      send: async (path, init) => {
        const request = new NextRequest(`https://seller.test${path}`, init as ConstructorParameters<typeof NextRequest>[1]);
        let response: Response;
        try {
          response = await route(request, {});
        } catch {
          return new Response("failed", { status: 500 });
        }
        for (const [name, value] of outer?.(request) ?? []) response.headers.append(name, value);
        return response;
      },
    };
  },
};

runSavedAnswersConformance(nextTarget);

describe("savedAnswers and Next navigation errors", () => {
  it.each(["NEXT_REDIRECT;replace;/file;307;", "NEXT_HTTP_ERROR_FALLBACK;404", "NEXT_NOT_FOUND"])(
    "does not rerun a handler that ended with %s",
    async (digest) => {
      const facilitator = createFacilitator();
      let runs = 0;
      const route = withSavedAnswers({ shouldRerunFailedHandler: true })(
        withX402(sellerOptions(facilitator))(() => {
          runs += 1;
          throw Object.assign(new Error("navigation"), { digest });
        })
      );
      const header = signedHeader();
      const send = () =>
        route(new Request("https://seller.test/paid/a", { headers: { [HEADER_PAYMENT_SIGNATURE]: header } }), {});
      await expect(Promise.resolve(send())).rejects.toThrow("navigation");
      expect((await send()).status).toBe(402);
      expect(runs).toBe(1);
    }
  );

  it("ends the reruns of a handler whose rerun ended with one", async () => {
    const facilitator = createFacilitator();
    const store = new MemoryAnswerStore();
    let runs = 0;
    const route = withSavedAnswers({ store, shouldRerunFailedHandler: true })(
      withX402(sellerOptions(facilitator))(() => {
        if (++runs === 1) throw new Error("boom");
        throw Object.assign(new Error("navigation"), { digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
      })
    );
    const header = signedHeader();
    const send = () =>
      route(new Request("https://seller.test/paid/a", { headers: { [HEADER_PAYMENT_SIGNATURE]: header } }), {});
    await expect(Promise.resolve(send())).rejects.toThrow("boom");
    await expect(Promise.resolve(send())).rejects.toThrow("navigation");
    expect((await send()).status).toBe(402);
    expect(runs).toBe(2);
    expect(store.unresolved()).toMatchObject([{ expiresAt: null, rerun: null }]);
  });
});
