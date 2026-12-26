import { afterEach, expect, test } from "bun:test";
import { abilityRows, optionRows, ratioOf } from "./catalog.fixture";
import { DEFAULT_OUTPUT, MAX_OUTPUT } from "./x402-models";
import { SOLANA_DEVNET, resetFeePayerCache, x402, x402Config } from "./x402";

// Solana x402: exact payments settled before the model runs, the unused part kept as wallet credit.
const EVM_PAY_TO = "0x232B6cE9f88bD9542748e54E516AC7f1CFE514eB";
const SOL_PAY_TO = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const FEE_PAYER = "CKPKJWNdJEqa81x7CkZ14BVPiY6y16Sxs7owznqtWYp5";
const PAYER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const USDC = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const env = {
  X402_ENABLED: "true", X402_PAY_TO: EVM_PAY_TO, X402_SCHEME: "upto", X402_CNY_PER_USDC: "7", X402_PUBLIC_URL: "https://api.test",
  X402_SOLANA_ENABLED: "true", X402_SOLANA_PAY_TO: SOL_PAY_TO,
};
const config = x402Config({ ...env, X402_SOLANA_FEE_PAYER: FEE_PAYER });
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  resetFeePayerCache();
});

// In-memory stand-in for the tables x402.ts touches on the Solana path.
function fakeSql(opts: { credit?: number; usedQuota?: number } = {}) {
  const credits = new Map<string, number>();
  if (opts.credit) credits.set(SOLANA_DEVNET + " " + PAYER, opts.credit);
  const rows: Record<string, any>[] = [];
  const used = new Set<string>();
  const tag: any = async (strings: TemplateStringsArray, ...v: any[]) => {
    const text = strings.join("?");
    if (text.includes("insert into tokenjet.x402_payments")) {
      if (used.has(v[0])) return [];
      used.add(v[0]);
      rows.push({ nonce: v[0], network: v[1], payer: v[2], amount: v[3], state: "verified" });
      return [{ id: rows.length }];
    }
    if (text.includes("update tokenjet.x402_payments set")) {
      const row = rows[v.at(-1) - 1];
      const sets = [...text.matchAll(/(\w+)=\?/g)].map((m) => m[1]);
      sets.forEach((col, i) => (row[col] = v[i]));
      for (const m of text.matchAll(/(\w+)='([^']*)'/g)) row[m[1]] = m[2];
      return [];
    }
    if (text.includes("select balance from tokenjet.x402_credits")) {
      const b = credits.get(v[0] + " " + v[1]);
      return b == null ? [] : [{ balance: String(b) }];
    }
    if (text.includes("update tokenjet.x402_credits set balance=balance-")) {
      const [drawn, , network, payer, min] = v;
      const k = network + " " + payer;
      if ((credits.get(k) ?? 0) < min) return [];
      credits.set(k, credits.get(k)! - drawn);
      return [{ balance: String(credits.get(k)) }];
    }
    if (text.includes("insert into tokenjet.x402_credits")) {
      const k = v[0] + " " + v[1];
      credits.set(k, (credits.get(k) ?? 0) + v[2]);
      return [{ balance: String(credits.get(k)) }];
    }
    if (text.includes("from public.options"))
      return optionRows;
    if (text.includes("from public.abilities"))
      return abilityRows;
    if (text.includes("insert into public.tokens")) return [{ id: 7, key: "reqkey" }];
    if (text.includes("select used_quota")) return [{ used_quota: opts.usedQuota ?? 35, logged: 1 }];
    if (text.includes("from public.users")) return [{ id: 99 }];
    // The pool key is cached for the module, so it matches the one x402.test.ts expects.
    if (text.includes("from public.tokens")) return [{ key: "poolkey" }];
    return [];
  };
  tag.begin = (cb: (tx: any) => unknown) => cb(tag);
  return { sql: tag, credits, rows, balance: () => credits.get(SOLANA_DEVNET + " " + PAYER) ?? 0 };
}

const body = { model: "pricey-x", max_tokens: 1024, messages: [{ role: "user", content: "hi" }] };
function solPayment(amount: string, over: Record<string, unknown> = {}, tx = "AQID" + amount) {
  return {
    x402Version: 2,
    accepted: {
      scheme: "exact", network: SOLANA_DEVNET, amount, asset: USDC, payTo: SOL_PAY_TO, maxTimeoutSeconds: 60,
      extra: { feePayer: FEE_PAYER }, ...over,
    },
    payload: { transaction: tx },
  };
}
const req = (p?: unknown, b: unknown = body, headers: Record<string, string> = {}) =>
  new Request("http://local/x402/v1/chat/completions", {
    method: "POST",
    headers: { ...headers, ...(p ? { "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify(p)).toString("base64") } : {}) },
    body: JSON.stringify(b),
  });
const call = (r: Request, sql: any, c = config) => x402(r, new URL(r.url), sql, "http://gateway", c);
const decode = (h: string | null) => JSON.parse(Buffer.from(h!, "base64").toString());
async function quote(sql = fakeSql().sql, headers: Record<string, string> = {}, b: unknown = body) {
  const res = await call(req(undefined, b, headers), sql);
  return decode(res.headers.get("payment-required")).accepts as any[];
}

function mockNetwork(opts: { upstream?: () => Response; settle?: Record<string, unknown> } = {}) {
  const calls: { url: string; amount?: string }[] = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    if (url.endsWith("/verify") || url.endsWith("/settle")) {
      calls.push({ url: url.split("/").pop()!, amount: JSON.parse(init.body).paymentRequirements.amount });
      if (url.endsWith("/verify")) return Response.json({ isValid: true, payer: PAYER });
      return Response.json(opts.settle ?? { success: true, transaction: "5solTx", network: SOLANA_DEVNET, payer: PAYER });
    }
    calls.push({ url: "model" });
    expect(init.headers.Authorization).toBe("Bearer sk-reqkey");
    return opts.upstream ? opts.upstream() : Response.json({ model: "build-7", choices: [{ message: { content: "hi" } }] });
  }) as typeof fetch;
  return calls;
}

test("the 402 offers Solana next to the EVM payment, for the same maximum", async () => {
  const [evm, sol] = await quote();
  expect(evm).toMatchObject({ scheme: "upto", network: "eip155:84532" });
  expect(sol).toMatchObject({ scheme: "exact", network: SOLANA_DEVNET, asset: USDC, payTo: SOL_PAY_TO, extra: { feePayer: FEE_PAYER } });
  expect(sol.amount).toBe(evm.amount);
  expect(Number(sol.amount)).toBeGreaterThan(20_000);
});

test("a wallet named in X402-Payer is quoted the maximum less its credit, at least the minimum charge", async () => {
  const [evm] = await quote();
  const most = Number(evm.amount);
  const some = await quote(fakeSql({ credit: 5000 }).sql, { "X402-Payer": PAYER });
  expect(Number(some[1].amount)).toBe(most - 5000);
  expect(some[0].amount).toBe(evm.amount);
  const plenty = await quote(fakeSql({ credit: 10_000_000 }).sql, { "X402-Payer": PAYER });
  expect(plenty[1].amount).toBe("1000");
  // Not a base58 address: no lookup, full maximum.
  expect((await quote(fakeSql({ credit: 5000 }).sql, { "X402-Payer": "0xabc" }))[1].amount).toBe(evm.amount);
});

test("without Solana configured, or before the fee payer is known, only EVM is offered", async () => {
  expect((await call(req(), fakeSql().sql, x402Config({ ...env, X402_SOLANA_ENABLED: "false" }))).status).toBe(402);
  const off = await call(req(), fakeSql().sql, x402Config({ ...env, X402_SOLANA_ENABLED: "false" }));
  expect(decode(off.headers.get("payment-required")).accepts.length).toBe(1);
  // Fee payer from the facilitator's /supported; an outage leaves Solana out instead of failing.
  const seen: string[] = [];
  globalThis.fetch = (async (input: any) => {
    seen.push(String(input));
    return Response.json({ kinds: [{ x402Version: 2, scheme: "exact", network: SOLANA_DEVNET, extra: { feePayer: FEE_PAYER } }] });
  }) as typeof fetch;
  const discovered = x402Config(env);
  const a = decode((await call(req(), fakeSql().sql, discovered)).headers.get("payment-required")).accepts;
  expect(a[1].extra.feePayer).toBe(FEE_PAYER);
  await call(req(), fakeSql().sql, discovered);
  expect(seen).toEqual(["https://x402.org/facilitator/supported"]);
  resetFeePayerCache();
  globalThis.fetch = (async () => new Response("down", { status: 502 })) as unknown as typeof fetch;
  const b = decode((await call(req(), fakeSql().sql, discovered)).headers.get("payment-required")).accepts;
  expect(b.length).toBe(1);
});

test("a Solana payment settles before the model runs and the unused part becomes credit", async () => {
  const [evm] = await quote();
  const most = Number(evm.amount);
  const calls = mockNetwork();
  const s = fakeSql({ usedQuota: 35_000 });
  const res = await call(req(solPayment(evm.amount)), s.sql);
  expect(res.status).toBe(200);
  expect(calls.map((c) => c.url)).toEqual(["verify", "settle", "model"]);
  expect(calls[1].amount).toBe(evm.amount);
  // 35,000 quota = 0.07 CNY = 0.01 USDC.
  const receipt = decode(res.headers.get("payment-response"));
  expect(receipt).toMatchObject({ success: true, transaction: "5solTx", network: SOLANA_DEVNET, payer: PAYER, amount: evm.amount, charged: "10000" });
  expect(receipt.credit).toBe(String(most - 10_000));
  expect(s.balance()).toBe(most - 10_000);
  expect(s.rows[0]).toMatchObject({ state: "settled", payer: PAYER, charged: "10000", credited: String(most - 10_000), credit_used: "0", tx: "5solTx" });
  expect(((await res.json()) as any).model).toBe("pricey-x");
});

test("credit covers the rest of the maximum and only the leftover goes back", async () => {
  const [evm] = await quote();
  const most = Number(evm.amount);
  const s = fakeSql({ credit: 20_000, usedQuota: 35_000 });
  const [, sol] = await quote(s.sql, { "X402-Payer": PAYER });
  expect(Number(sol.amount)).toBe(most - 20_000);
  mockNetwork();
  const res = await call(req(solPayment(sol.amount), body, { "X402-Payer": PAYER }), s.sql);
  expect(res.status).toBe(200);
  // 20,000 credit drawn, 10,000 charged out of the maximum, the rest back.
  expect(s.balance()).toBe(most - 10_000);
  expect(s.rows[0]).toMatchObject({ credit_used: "20000", charged: "10000" });
});

test("a Solana amount outside [minimum, maximum] is refused without calling the facilitator", async () => {
  const [evm] = await quote();
  const calls = mockNetwork();
  for (const p of [solPayment("999"), solPayment(String(Number(evm.amount) + 1)), solPayment(evm.amount, { payTo: EVM_PAY_TO }), solPayment(evm.amount, { extra: { feePayer: PAYER } })]) {
    expect((await call(req(p), fakeSql().sql)).status).toBe(402);
  }
  expect(calls).toEqual([]);
});

test("a reduced amount without the credit to back it is refused before settling", async () => {
  const calls = mockNetwork();
  const s = fakeSql({ credit: 100 });
  const res = await call(req(solPayment("5000")), s.sql);
  expect(res.status).toBe(402);
  expect(decode(res.headers.get("payment-required")).error).toContain("credit");
  expect(calls.map((c) => c.url)).toEqual(["verify"]);
  expect(s.balance()).toBe(100);
  expect(s.rows[0].state).toBe("refused");
});

test("a failed model call keeps the whole payment, and the credit drawn, as credit", async () => {
  const [evm] = await quote();
  const most = Number(evm.amount);
  mockNetwork({ upstream: () => Response.json({ error: { message: "secret-channel down" } }, { status: 503 }) });
  const s = fakeSql({ credit: 3000 });
  const res = await call(req(solPayment(String(most - 3000))), s.sql);
  expect(res.status).toBe(502);
  const text = await res.text();
  expect(text).not.toContain("secret-channel");
  expect(text).toContain("credit");
  expect(s.balance()).toBe(most);
  expect(s.rows[0]).toMatchObject({ state: "upstream_failed", charged: "0", credited: String(most) });
});

test("a failed settlement does not run the model and returns the credit drawn", async () => {
  const calls = mockNetwork({ settle: { success: false, errorReason: "insufficient_funds", transaction: "" } });
  const s = fakeSql({ credit: 9000 });
  const [evm] = await quote();
  const res = await call(req(solPayment(String(Number(evm.amount) - 9000))), s.sql);
  expect(res.status).toBe(402);
  expect(decode(res.headers.get("payment-response"))).toMatchObject({ success: false, errorReason: "insufficient_funds" });
  expect(calls.map((c) => c.url)).toEqual(["verify", "settle"]);
  expect(s.balance()).toBe(9000);
  expect(s.rows[0].state).toBe("settle_failed");
});

test("the same signed transaction is used once", async () => {
  const [evm] = await quote();
  mockNetwork();
  const s = fakeSql();
  expect((await call(req(solPayment(evm.amount)), s.sql)).status).toBe(200);
  const again = await call(req(solPayment(evm.amount)), s.sql);
  expect(again.status).toBe(402);
  expect(decode(again.headers.get("payment-required")).error).toContain("already used");
});

test("a Solana stream carries the receipt in its headers and the charge before [DONE]", async () => {
  const sse = 'data: {"model":"b","choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n';
  const [evm] = await quote(fakeSql().sql, {}, { ...body, stream: true });
  const most = Number(evm.amount);
  mockNetwork({ upstream: () => new Response(sse, { headers: { "Content-Type": "text/event-stream" } }) });
  const s = fakeSql({ usedQuota: 35_000 });
  const res = await call(req(solPayment(evm.amount), { ...body, stream: true }), s.sql);
  expect(decode(res.headers.get("payment-response"))).toMatchObject({ success: true, transaction: "5solTx" });
  const text = await res.text();
  const comment = text.match(/: x402-payment-response (\S+)/)![1];
  expect(decode(comment)).toMatchObject({ charged: "10000", credit: String(most - 10_000) });
  expect(text.indexOf("x402-payment-response")).toBeLessThan(text.indexOf("[DONE]"));
});

test("a Solana payment is found by its transaction signature", async () => {
  const sig = "5".repeat(88);
  const sql: any = async (strings: TemplateStringsArray, ...v: any[]) =>
    strings.join("?").includes("where tx=?") && v[0] === sig
      ? [{ state: "settled", tx: sig, network: SOLANA_DEVNET, amount: "27000", charged: "10000", credit_used: "0", credited: "17000", model: "pricey-x" }]
      : [];
  const r = new Request("http://local/x402/v1/payments/" + sig);
  const res = await x402(r, new URL(r.url), sql, "http://gateway", config);
  expect(await res.json()).toMatchObject({ state: "settled", charged: "10000", credited: "17000", creditUsed: "0" });
});

test("concurrent Solana quotes share a finalized blockhash, retry one read and never expose RPC credentials", async () => {
  const c = { ...config, solana: { ...config.solana, rpcUrl: "https://rpc.test/?key=example" } };
  let reads = 0;
  const bodies: any[] = [];
  globalThis.fetch = (async (_url: any, init: any) => {
    bodies.push(JSON.parse(init.body));
    if (++reads === 1) throw Error("connection reset");
    return Response.json({ result: { value: { blockhash: PAYER, lastValidBlockHeight: 1234 } } });
  }) as typeof fetch;
  await call(req(), fakeSql().sql, c);
  expect(reads).toBe(0);
  const get = () => call(req(undefined, body, { "x402-payer": PAYER }), fakeSql().sql, c);
  for (const r of await Promise.all([get(), get()])) {
    const challenge = decode(r.headers.get("payment-required"));
    expect(challenge.accepts[1].extra).toEqual({ feePayer: FEE_PAYER, recentBlockhash: PAYER, lastValidBlockHeight: "1234" });
    expect(JSON.stringify(challenge)).not.toContain("rpc.test");
  }
  expect(reads).toBe(2);
  for (const b of bodies) expect(b).toMatchObject({ method: "getLatestBlockhash", params: [{ commitment: "finalized" }] });
});

test("RPC outage preserves the original quote for client-side lookup", async () => {
  const c = { ...config, solana: { ...config.solana, rpcUrl: "https://offline.test" } };
  let reads = 0;
  globalThis.fetch = (async () => { reads++; return new Response("", { status: 503 }); }) as typeof fetch;
  const r = await call(req(undefined, body, { "x402-payer": PAYER }), fakeSql().sql, c);
  expect(decode(r.headers.get("payment-required")).accepts[1].extra).toEqual({ feePayer: FEE_PAYER });
  expect(reads).toBe(2);
});

test("BlockhashNotFound is reported without exposing facilitator diagnostics or settling", async () => {
  const [evm] = await quote();
  const calls: string[] = [];
  globalThis.fetch = (async (url: any) => {
    calls.push(String(url));
    return Response.json({ isValid: false, invalidReason: "simulation_failed", invalidMessage: "private detail BlockhashNotFound" });
  }) as typeof fetch;
  const r = await call(req(solPayment(evm.amount)), fakeSql().sql);
  expect(decode(r.headers.get("payment-required")).error).toBe("Payment invalid: solana_blockhash_not_found");
  expect(calls).toEqual(["https://x402.org/facilitator/verify"]);
});

// Models with a default sent when the caller sets no limit, then one that has none.
const LIMITS: [id: string, max: number, sentByDefault: number | undefined][] = [
  ["claude-opus-5-6", 128_000, 65_536], ["claude-sonnet-5-6", 128_000, 65_536],
  ["deepseek-v4.1-flash-1214", 131_072, 65_536], ["qwen4-max", 131_072, 65_536],
  ["kimi-k3.2-flash", 65_536, 65_536], ["qwen3.8-flash", 65_536, 65_536],
  ["qwen3.8-max", 65_536, 65_536], ["qwen4-35b-a3b", 65_536, 65_536],
  ["gpt-6.3-astra", 65_536, undefined],
];
for (const [model, max, sentByDefault] of LIMITS)
  for (const stream of [false, true])
    test(`${model}${stream ? ", streaming" : ""}: what is quoted on Base and Solana is what is sent`, async () => {
      const ask = { model, stream, messages: [{ role: "user", content: "hi" }] };
      // The quote for `output` tokens: a 20% margin, 500000 quota per CNY, 7 CNY per USDC, floored at 1000.
      const [ratio, completion] = ratioOf(model);
      const priceOf = (b: unknown, output: number) => {
        const prompt = Math.ceil(Buffer.byteLength(JSON.stringify(b)) / 2) + 64;
        return Math.max(1000, Math.ceil((Math.ceil((prompt + output * completion) * ratio * 1.2) * 1e6) / 500_000 / 7));
      };
      const sentFor = async (b: Record<string, unknown>, output: number, sent: Record<string, unknown>) => {
        const offers = await quote(undefined, {}, b);
        expect(offers.map((o) => o.network)).toEqual(["eip155:84532", SOLANA_DEVNET]);
        for (const o of offers) expect(Math.abs(Number(o.amount) - priceOf(b, output))).toBeLessThanOrEqual(1);
        let upstream: any;
        mockNetwork();
        const inner = globalThis.fetch;
        globalThis.fetch = (async (input: any, init?: any) => {
          if (String(input).startsWith("http://gateway")) {
            upstream = JSON.parse(init.body);
            if (stream) return new Response('data: {"choices":[]}\n\ndata: [DONE]\n\n', { headers: { "Content-Type": "text/event-stream" } });
          }
          return inner(input, init);
        }) as typeof fetch;
        const res = await call(req(solPayment(offers[1].amount), b), fakeSql().sql);
        expect(res.status).toBe(200);
        await res.text();
        const { max_tokens, max_completion_tokens } = upstream;
        expect({ max_tokens, max_completion_tokens }).toEqual({ max_tokens: undefined, max_completion_tokens: undefined, ...sent });
        globalThis.fetch = realFetch;
      };
      await sentFor(ask, 65_536, sentByDefault ? { max_tokens: sentByDefault } : {});
      for (const field of ["max_tokens", "max_completion_tokens"]) {
        await sentFor({ ...ask, [field]: 100 }, 100, { [field]: 100 });
        await sentFor({ ...ask, [field]: max }, max, { [field]: max });
        const over = await call(req(undefined, { ...ask, [field]: max + 1 }), fakeSql().sql);
        expect(over.status).toBe(400);
        expect((await over.json()).error.message).toContain(`between 1 and ${max} `);
      }
    });

test("a default never exceeds the model's own limit", () => {
  for (const [id, tokens] of Object.entries(DEFAULT_OUTPUT)) expect(tokens).toBeLessThanOrEqual(MAX_OUTPUT[id] ?? 65_536);
});
