#!/usr/bin/env node
import { SuiGrpcClient } from "@mysten/sui/grpc";
import { runCheck } from "./check.js";
import { ed25519SignerFromEnv } from "./signer.js";

const client = new SuiGrpcClient({
  network: "testnet",
  baseUrl: process.env.SUI_GRPC_URL || "https://fullnode.testnet.sui.io:443",
});

process.exitCode = await runCheck(process.argv.slice(2), {
  client,
  signer: () => ed25519SignerFromEnv(),
  fetch: (input, init) => globalThis.fetch(input, init),
  print: (line) => console.log(line),
  waitForSettlement: async (digest) => {
    await client.waitForTransaction({ digest, timeout: 60_000 });
  },
});
