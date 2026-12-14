import { SQL } from "bun";
import { ApiError } from "./shared";
import { x402, x402Config } from "./x402";

const config = x402Config();
if (!config.enabled) throw Error("Set X402_ENABLED=true and X402_PAY_TO to the recipient EVM address.");
if (!process.env.DATABASE_URL) throw Error("DATABASE_URL is required");
const sql = new SQL(process.env.DATABASE_URL);
const origin = new URL(process.env.GATEWAY_ORIGIN || "http://127.0.0.1:3000").origin;
const server = Bun.serve({
  hostname: process.env.HOST_BIND || "127.0.0.1",
  port: Number(process.env.PORT || 4020),
  idleTimeout: 255,
  maxRequestBodySize: 32 * 1024 * 1024,
  async fetch(req) {
    try {
      if (req.method === "GET" && new URL(req.url).pathname === "/health") {
        await sql`select 1 from tokenjet.x402_payments limit 0`;
        await sql`select 1 from tokenjet.x402_credits limit 0`;
        return Response.json({ ok: true, version: process.env.RELEASE_SHA || "local" });
      }
      return await x402(req, new URL(req.url), sql, origin, config);
    } catch (err) {
      if (err instanceof ApiError) return Response.json({ error: { message: err.message } }, { status: err.status });
      console.error("Request failed", err instanceof Error ? err.name : "unknown error");
      return Response.json({ error: { message: "Internal gateway error" } }, { status: 500 });
    }
  },
});
console.log(`x402 gateway listening at ${server.url}`);
