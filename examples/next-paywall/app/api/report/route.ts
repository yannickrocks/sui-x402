import { paid } from "../../../lib/seller";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = paid(async () =>
  Response.json({ symbol: "SUI", report: "synthetic", paidAt: new Date().toISOString() }),
);
