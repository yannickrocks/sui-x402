import { paid } from "../../../lib/seller";

// The header codec needs Buffer; the edge runtime has none.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = paid(async () =>
  Response.json({ symbol: "SUI", quote: "1.00", paidAt: new Date().toISOString() }),
);
