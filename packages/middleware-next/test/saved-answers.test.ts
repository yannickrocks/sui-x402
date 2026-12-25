import { ExactSuiScheme } from "@mysten-incubation/x402-sui/exact/server";
import { x402ResourceServer } from "@x402/core/server";
import { withX402 as withOfficialX402 } from "@x402/next";
import { NextRequest, NextResponse } from "next/server.js";
import {
  accepts,
  runSavedAnswersConformance,
  sellerOptions,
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
  serve: async ({ paywall, store, handler, outer }) => {
    const route = withSavedAnswers({ store })(paywall(handler));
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
