import { afterEach, expect, test } from "bun:test";
import { MAX_IMAGE_TOKENS, MAX_TEXT_BYTES, imageSize, promptSize, toAtomic, withAffinity, x402, x402Config } from "./x402";

// A PNG of the given size whose base64 is padded to about `bytes` (the pixels are not read).
function png(width: number, height: number, bytes = 0) {
  const head = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head);
  head.writeUInt32BE(13, 8);
  head.write("IHDR", 12, "latin1");
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return "data:image/png;base64," + Buffer.concat([head, Buffer.alloc(Math.max(0, Math.floor((bytes * 3) / 4) - 33))]).toString("base64");
}
// An agent turn that resends `count` screenshots of 800x757, like DeepSeek Harness checking a page.
function withImages(count: number, bytes: number) {
  const shot = { type: "image_url", image_url: { url: png(800, 757, bytes) } };
  return { ...body, messages: [{ role: "user", content: [{ type: "text", text: "look" }, ...Array(count).fill(shot)] }] };
}

const PAY_TO = "0x232B6cE9f88bD9542748e54E516AC7f1CFE514eB";
const config = x402Config({ X402_ENABLED: "true", X402_PAY_TO: PAY_TO, X402_PUBLIC_URL: "https://api.test" });
const realFetch = globalThis.fetch;
afterEach(() => (globalThis.fetch = realFetch));

// A stand-in for Bun's SQL tag: records statements and answers the few queries x402.ts runs.
function fakeSql(opts: { used?: Set<string>; marks?: any[]; usedQuota?: number } = {}) {
  const used = opts.used ?? new Set<string>();
  const log: { text: string; values: unknown[] }[] = [];
  const marks: { state: unknown; tx: unknown; reason: unknown; delivered: unknown; charged?: unknown }[] = opts.marks ?? [];
  const issued: number[] = [];
  const retired: number[] = [];
  const tag: any = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?");
    log.push({ text, values });
    if (text.includes("insert into tokenjet.x402_payments")) {
      const nonce = values[0] as string;
      if (used.has(nonce)) return [];
      used.add(nonce);
      return [{ id: 1 }];
    }
    if (text.includes("update tokenjet.x402_payments set state=?")) marks.push({ state: values[0], tx: values[1], reason: values[2], delivered: values[3], charged: values[4] });
    if (text.includes("delivered and state='settle_failed'"))
      return marks.some((m) => m.state === "settle_failed" && m.delivered) ? [{ owed: 1 }] : [];
    if (text.includes("from public.options"))
      return [
        { key: "ModelRatio", value: JSON.stringify({ "deepseek-v4.1-flash": 0.4, "gpt-image-2": 1, "pricey-x": 15 }) },
        { key: "CompletionRatio", value: JSON.stringify({ "deepseek-v4.1-flash": 4, "pricey-x": 5 }) },
        { key: "GroupRatio", value: JSON.stringify({ default: 1 }) },
        { key: "ModelPrice", value: JSON.stringify({ "gpt-image-2": 0.03 }) },
      ];
    if (text.includes("from public.abilities"))
      return [{ model: "deepseek-v4.1-flash" }, { model: "gpt-image-2" }, { model: "pricey-x" }];
    if (text.includes("insert into public.tokens")) {
      issued.push(values.at(-1) as number);
      return [{ id: 7, key: "reqkey" }];
    }
    if (text.includes("select used_quota")) return [{ used_quota: opts.usedQuota ?? 955, logged: 1 }];
    if (text.includes("update public.tokens set status=2")) retired.push(values[0] as number);
    if (text.includes("from public.users")) return [{ id: 99 }];
    if (text.includes("from public.tokens")) return [{ key: "poolkey" }];
    return [];
  };
  tag.begin = (cb: (tx: any) => unknown) => cb(tag);
  return { sql: tag, log, used, marks, issued, retired };
}

const body = { model: "deepseek-v4.1-flash", max_tokens: 50, messages: [{ role: "user", content: "hi" }] };
function payment(over: Record<string, unknown> = {}) {
  return {
    x402Version: 2,
    accepted: {
      scheme: "exact",
      network: "eip155:84532",
      amount: "10000",
      asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      payTo: PAY_TO.toLowerCase(),
      maxTimeoutSeconds: 120,
      extra: { name: "USDC", version: "2" },
      ...over,
    },
    payload: { signature: "0xsig", authorization: { from: "0xpayer", nonce: "0x" + "ab".repeat(32) } },
  };
}
const req = (p?: unknown, b: unknown = body) =>
  new Request("http://local/x402/v1/chat/completions", {
    method: "POST",
    headers: p ? { "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify(p)).toString("base64") } : {},
    body: JSON.stringify(b),
  });
const call = (r: Request, sql: any) => x402(r, new URL(r.url), sql, "http://gateway", config);
const decode = (h: string | null) => JSON.parse(Buffer.from(h!, "base64").toString());

function mockNetwork(upstream: () => Response, settle = { success: true, transaction: "0xtx", network: "eip155:84532", payer: "0xpayer" }) {
  const calls: string[] = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/verify")) return Response.json({ isValid: true, payer: "0xPayer" });
    if (url.endsWith("/settle")) return Response.json(settle);
    if (url === "http://gateway/v1/chat/completions") {
      expect(init.headers.Authorization).toBe("Bearer sk-poolkey");
      expect(JSON.parse(init.body).max_tokens).toBe(50);
      return upstream();
    }
    throw Error("unexpected fetch " + url);
  }) as typeof fetch;
  return calls;
}

test("disabled endpoint is not found", async () => {
  const off = x402Config({});
  const r = req();
  await expect(x402(r, new URL(r.url), fakeSql().sql, "http://gateway", off)).rejects.toMatchObject({ status: 404 });
});

test("unpaid request gets a 402 challenge with the price", async () => {
  const res = await call(req(), fakeSql().sql);
  expect(res.status).toBe(402);
  const challenge = decode(res.headers.get("payment-required"));
  expect(challenge.x402Version).toBe(2);
  expect(challenge.resource.url).toBe("https://api.test/x402/v1/chat/completions");
  expect(challenge.accepts[0]).toMatchObject({ scheme: "exact", network: "eip155:84532", amount: "10000", payTo: PAY_TO });
});

test("request bounds are checked before payment", async () => {
  expect((await call(req(undefined, { ...body, model: "other" }), fakeSql().sql)).status).toBe(400);
  expect((await call(req(undefined, { ...body, stream: "yes" }), fakeSql().sql)).status).toBe(400);
  expect((await call(req(undefined, { ...body, max_tokens: 5000 }), fakeSql().sql)).status).toBe(400);
});

test("text is limited to 8 MB in bytes, the whole body with images to 32 MB", async () => {
  const padded = (bytes: number, ch: string) => {
    const base = JSON.stringify({ ...body, messages: [{ role: "user", content: "" }] });
    const n = Math.floor((bytes - Buffer.byteLength(base)) / Buffer.byteLength(ch));
    return { ...body, messages: [{ role: "user", content: ch.repeat(n) }] };
  };
  const big = padded(MAX_TEXT_BYTES - 100, "a");
  expect(Buffer.byteLength(JSON.stringify(big))).toBeGreaterThan(256_000);
  expect((await call(req(undefined, big), fakeSql().sql)).status).toBe(402);
  expect((await call(req(undefined, padded(MAX_TEXT_BYTES + 10, "a")), fakeSql().sql)).status).toBe(413);
  // Three bytes per character: under the limit in characters, over it in bytes.
  expect((await call(req(undefined, padded(MAX_TEXT_BYTES + 10, "中")), fakeSql().sql)).status).toBe(413);
  // 12 MB of screenshots next to a little text is accepted; past 32 MB in all it is not.
  expect((await call(req(undefined, withImages(30, 400_000)), fakeSql().sql)).status).toBe(402);
  expect((await call(req(undefined, withImages(90, 400_000)), fakeSql().sql)).status).toBe(413);
  // A data URL pasted into text counts as text.
  const pasted = { ...body, messages: [{ role: "user", content: "data:image/png;base64," + "A".repeat(MAX_TEXT_BYTES) }] };
  expect((await call(req(undefined, pasted), fakeSql().sql)).status).toBe(413);
});

test("a payment for another amount or recipient is refused without calling the facilitator", async () => {
  const calls = mockNetwork(() => Response.json({}));
  for (const p of [payment({ amount: "1" }), payment({ payTo: "0x0000000000000000000000000000000000000001" })]) {
    const res = await call(req(p), fakeSql().sql);
    expect(res.status).toBe(402);
  }
  expect(calls).toEqual([]);
});

test("paid request is verified, answered, settled and receipted", async () => {
  const calls = mockNetwork(() => Response.json({ choices: [{ message: { content: "hello" } }] }));
  const { sql, log } = fakeSql();
  const res = await call(req(payment()), sql);
  expect(res.status).toBe(200);
  expect(((await res.json()) as any).choices[0].message.content).toBe("hello");
  expect(decode(res.headers.get("payment-response"))).toMatchObject({ success: true, transaction: "0xtx" });
  expect(calls).toEqual([
    "https://x402.org/facilitator/verify",
    "http://gateway/v1/chat/completions",
    "https://x402.org/facilitator/settle",
  ]);
  expect(log.at(-1)!.values.slice(0, 2)).toEqual(["settled", "0xtx"]);
});

test("a replayed authorization is refused before the model runs", async () => {
  const calls = mockNetwork(() => Response.json({}));
  const used = new Set(["0x" + "ab".repeat(32)]);
  const res = await call(req(payment()), fakeSql({ used }).sql);
  expect(res.status).toBe(402);
  expect(decode(res.headers.get("payment-required")).error).toContain("already used");
  expect(calls).toEqual(["https://x402.org/facilitator/verify"]);
});

test("a failed model call is not settled and does not leak the upstream error", async () => {
  const calls = mockNetwork(() => Response.json({ error: { message: "channel secret-upstream down" } }, { status: 503 }));
  const res = await call(req(payment()), fakeSql().sql);
  expect(res.status).toBe(502);
  expect(await res.text()).not.toContain("secret-upstream");
  expect(calls.some((u) => u.endsWith("/settle"))).toBe(false);
});

test("the answer is withheld when settlement fails", async () => {
  mockNetwork(
    () => Response.json({ choices: [{ message: { content: "paid content" } }] }),
    { success: false, errorReason: "insufficient_funds", transaction: "", network: "eip155:84532", payer: "0xpayer" } as any,
  );
  const res = await call(req(payment()), fakeSql().sql);
  expect(res.status).toBe(402);
  expect(await res.text()).not.toContain("paid content");
  expect(decode(res.headers.get("payment-response"))).toMatchObject({ success: false, errorReason: "insufficient_funds" });
});

test("a dropped connection to the facilitator is retried", async () => {
  let failures = 1;
  const inner = mockNetwork(() => Response.json({ choices: [{ message: { content: "ok" } }] }));
  const wrapped = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    if (String(input).endsWith("/verify") && failures-- > 0) throw Object.assign(Error("tls"), { code: "UNKNOWN_CERTIFICATE_VERIFICATION_ERROR" });
    return wrapped(input, init);
  }) as typeof fetch;
  const res = await call(req(payment()), fakeSql().sql);
  expect(res.status).toBe(200);
  expect(inner.filter((u) => u.endsWith("/verify")).length).toBe(1);
});

test("an unreachable facilitator answers 503 without running the model", async () => {
  const calls: string[] = [];
  globalThis.fetch = (async (input: any) => {
    calls.push(String(input));
    throw Error("down");
  }) as typeof fetch;
  const res = await call(req(payment()), fakeSql().sql);
  expect(res.status).toBe(503);
  expect(calls.every((u) => u.endsWith("/verify"))).toBe(true);
});

test("with a CDP key every facilitator call carries a fresh CDP JWT for its own path", async () => {
  const { generateKeyPairSync, verify } = await import("node:crypto");
  const ed = generateKeyPairSync("ed25519");
  const jwk = ed.privateKey.export({ format: "jwk" }) as any;
  const secret = Buffer.concat([Buffer.from(jwk.d, "base64url"), Buffer.from(jwk.x, "base64url")]).toString("base64");
  const cdp = x402Config({
    X402_ENABLED: "true", X402_PAY_TO: PAY_TO, X402_NETWORK: "eip155:8453",
    X402_ASSET: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", X402_ASSET_NAME: "USD Coin",
    X402_FACILITATOR_URL: "https://api.cdp.coinbase.com/platform/v2/x402",
    CDP_API_KEY_ID: "kid-1", CDP_API_KEY_SECRET: secret,
  });
  const seen: { url: string; claims: any; header: any; ok: boolean }[] = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    if (url.startsWith("https://api.cdp.coinbase.com")) {
      const [h, c, s] = init.headers.Authorization.replace("Bearer ", "").split(".");
      const ok = verify(null, Buffer.from(`${h}.${c}`), ed.publicKey, Buffer.from(s, "base64url"));
      seen.push({ url, header: JSON.parse(Buffer.from(h, "base64url").toString()), claims: JSON.parse(Buffer.from(c, "base64url").toString()), ok });
      return Response.json(url.endsWith("/verify") ? { isValid: true, payer: "0xpayer" } : { success: true, transaction: "0xtx", network: "eip155:8453" });
    }
    return Response.json({ choices: [] });
  }) as typeof fetch;
  const p = payment({ network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", extra: { name: "USD Coin", version: "2" } });
  const r = req(p);
  const res = await x402(r, new URL(r.url), fakeSql().sql, "http://gateway", cdp);
  expect(res.status).toBe(200);
  expect(seen.map((s) => s.claims.uris[0])).toEqual([
    "POST api.cdp.coinbase.com/platform/v2/x402/verify",
    "POST api.cdp.coinbase.com/platform/v2/x402/settle",
  ]);
  for (const s of seen) {
    expect(s.ok).toBe(true);
    expect(s.header).toMatchObject({ alg: "EdDSA", kid: "kid-1", typ: "JWT" });
    expect(s.claims).toMatchObject({ sub: "kid-1", iss: "cdp" });
    expect(s.claims.exp - s.claims.iat).toBe(120);
  }
});

test("a facilitator answer without a verdict (e.g. 401) is an outage, not a refusal", async () => {
  globalThis.fetch = (async () => Response.json({ errorMessage: "unauthorized" }, { status: 401 })) as typeof fetch;
  const res = await call(req(payment()), fakeSql().sql);
  expect(res.status).toBe(503);
});

// --- streaming ---
function sse(chunks: string[]) {
  const enc = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(c) {
        for (const x of chunks) c.enqueue(enc.encode(x));
        c.close();
      },
    }),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}
const chunk = (content: string) =>
  `data: ${JSON.stringify({ model: "upstream-build-123", choices: [{ delta: { content } }] })}\n\n`;
const streamBody = { ...body, stream: true };

test("a streamed answer is passed through, renamed, and settled before [DONE]", async () => {
  const order: string[] = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    order.push(url.split("/").pop()!);
    if (url.endsWith("/verify")) return Response.json({ isValid: true, payer: "0xPayer" });
    if (url.endsWith("/settle")) return Response.json({ success: true, transaction: "0xtx", network: "eip155:84532" });
    expect(JSON.parse(init.body).stream).toBe(true);
    // An event split across two reads must still be parsed whole.
    const first = chunk("你好");
    return sse([first.slice(0, 20), first.slice(20), chunk("!"), "data: [DONE]\n\n"]);
  }) as typeof fetch;
  const { sql, marks } = fakeSql();
  const res = await call(req(payment(), streamBody), sql);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  const text = await res.text();
  expect(text).not.toContain("upstream-build-123");
  expect(text).toContain('"model":"deepseek-v4.1-flash"');
  expect(text).toContain("你好");
  const comment = text.match(/^: x402-payment-response (\S+)$/m)![1];
  expect(decode(comment)).toMatchObject({ success: true, transaction: "0xtx" });
  expect(text.indexOf(": x402-payment-response")).toBeLessThan(text.indexOf("data: [DONE]"));
  expect(order).toEqual(["verify", "completions", "settle"]);
  expect(marks.at(-1)).toMatchObject({ state: "settled", tx: "0xtx", delivered: true });
});

test("a stream that errors or breaks off is not charged", async () => {
  for (const chunks of [
    [chunk("a"), `data: ${JSON.stringify({ error: { message: "upstream exploded" } })}\n\n`, "data: [DONE]\n\n"],
    [chunk("a"), chunk("b")],
  ]) {
    const calls = mockNetwork(() => sse(chunks));
    const { sql, marks } = fakeSql();
    const res = await call(req(payment(), streamBody), sql);
    await res.text();
    expect(calls.some((u) => u.endsWith("/settle"))).toBe(false);
    expect(marks.at(-1)!.state).toBe("upstream_failed");
  }
});

test("a payer whose delivered stream failed to settle is refused afterwards", async () => {
  mockNetwork(() => sse([chunk("a"), "data: [DONE]\n\n"]), {
    success: false, errorReason: "insufficient_funds", transaction: "", network: "eip155:84532", payer: "0xpayer",
  } as any);
  const marks: any[] = [];
  const first = await call(req(payment(), streamBody), fakeSql({ marks }).sql);
  const text = await first.text();
  expect(decode(text.match(/^: x402-payment-response (\S+)$/m)![1])).toMatchObject({ success: false });
  expect(marks.at(-1)).toMatchObject({ state: "settle_failed", delivered: true });
  const again = payment();
  again.payload.authorization.nonce = "0x" + "cd".repeat(32);
  const second = await call(req(again, streamBody), fakeSql({ marks }).sql);
  expect(second.status).toBe(402);
  expect(decode(second.headers.get("payment-required")).error).toContain("did not settle");
});

// --- upto: pay for tokens used ---
const upto = x402Config({
  X402_ENABLED: "true", X402_PAY_TO: PAY_TO, X402_SCHEME: "upto", X402_CNY_PER_USDC: "7", X402_PUBLIC_URL: "https://api.test",
});
function uptoPayment(amount: string, over: Record<string, unknown> = {}) {
  return {
    x402Version: 2,
    accepted: {
      scheme: "upto", network: "eip155:84532", amount, asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", payTo: PAY_TO,
      maxTimeoutSeconds: 300,
      extra: { assetTransferMethod: "permit2", name: "USDC", version: "2", facilitatorAddress: "0xB87E1A2cc2B4643F2892768e80e41167F17C5860" },
      ...over,
    },
    payload: { signature: "0xsig", permit2Authorization: { from: "0xpayer", nonce: "123456789" } },
    extensions: { eip2612GasSponsoring: { info: {} } },
  };
}
const uptoCall = (r: Request, sql: any) => x402(r, new URL(r.url), sql, "http://gateway", upto);

test("upto: the 402 asks for a maximum derived from the request size and max_tokens", async () => {
  const r1 = await uptoCall(req(), fakeSql().sql);
  const r2 = await uptoCall(req(), fakeSql().sql);
  expect(r1.status).toBe(402);
  const challenge = decode(r1.headers.get("payment-required"));
  const a = challenge.accepts[0];
  expect(a).toMatchObject({ scheme: "upto", network: "eip155:84532", payTo: PAY_TO, extra: { assetTransferMethod: "permit2", facilitatorAddress: "0xB87E1A2cc2B4643F2892768e80e41167F17C5860" } });
  expect(challenge.extensions.eip2612GasSponsoring.info.version).toBe("1");
  // Same body, same maximum, so the signed retry matches.
  expect(decode(r2.headers.get("payment-required")).accepts[0].amount).toBe(a.amount);
  // (bytes/2 + 64 + 50 * 4) * 0.4 * 1.2 quota, at 500000 quota per CNY and 7 CNY per USDC, floored at 1000.
  expect(Number(a.amount)).toBe(1000);
  const big = await uptoCall(req(undefined, { ...body, max_tokens: 1024 }), fakeSql().sql);
  expect(Number(decode(big.headers.get("payment-required")).accepts[0].amount)).toBe(1000);
});

test("upto: runs on a one-off key capped at the maximum and settles what New API recorded", async () => {
  const probe = await uptoCall(req(), fakeSql().sql);
  const max = decode(probe.headers.get("payment-required")).accepts[0].amount;
  const seen: { op: string; amount: string }[] = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    if (url.endsWith("/verify") || url.endsWith("/settle")) {
      const b = JSON.parse(init.body);
      seen.push({ op: url.split("/").pop()!, amount: b.paymentRequirements.amount });
      return Response.json(url.endsWith("/verify") ? { isValid: true, payer: "0xpayer" } : { success: true, transaction: "0xtx", network: "eip155:84532", amount: b.paymentRequirements.amount });
    }
    expect(init.headers.Authorization).toBe("Bearer sk-reqkey");
    return Response.json({ choices: [{ message: { content: "hi" } }] });
  }) as typeof fetch;
  // 3,500,000 quota = 7 CNY = 1 USDC, more than the cap: the charge is held to the maximum.
  for (const [usedQuota, expected] of [[35, "1000"], [3_500_000, max]] as const) {
    seen.length = 0;
    const { sql, marks, issued, retired } = fakeSql({ usedQuota });
    const res = await uptoCall(req(uptoPayment(max)), sql);
    expect(res.status).toBe(200);
    expect(seen).toEqual([{ op: "verify", amount: max }, { op: "settle", amount: expected }]);
    expect(decode(res.headers.get("payment-response"))).toMatchObject({ success: true, amount: expected });
    expect(issued.length).toBe(1);
    expect(retired).toEqual([7]);
    expect(marks.at(-1)).toMatchObject({ state: "settled", charged: expected });
  }
});

test("upto: a signature for a different maximum or facilitator is refused", async () => {
  const calls = mockNetwork(() => Response.json({}));
  for (const p of [uptoPayment("999999"), uptoPayment("1000", { extra: { assetTransferMethod: "permit2", facilitatorAddress: "0x0000000000000000000000000000000000000001" } })]) {
    expect((await uptoCall(req(p), fakeSql().sql)).status).toBe(402);
  }
  expect(calls).toEqual([]);
});

test("upto: inline images are priced by their pixels, not by their base64 size", async () => {
  const quote = async (b: unknown) => Number(decode((await uptoCall(req(undefined, b), fakeSql().sql)).headers.get("payment-required")).accepts[0].amount);
  // 2026-12-11: 30 screenshots (6.7 MB) were quoted over 0.5 USDC, and the dsh plugin refused to sign.
  const shots = { ...withImages(30, 220_000), max_tokens: 32_768 };
  expect(Buffer.byteLength(JSON.stringify(shots))).toBeGreaterThan(6_500_000);
  expect(await quote(shots)).toBeLessThan(50_000);
  // Each image adds its pixel bound, however small its file.
  const one = await quote({ ...withImages(1, 0), max_tokens: 32_768 });
  const ten = await quote({ ...withImages(10, 0), max_tokens: 32_768 });
  const perImage = (800 * 757) / 512 + 1024;
  // quota = tokens * 0.4 * 1.2; 500000 quota per CNY, 7 CNY per USDC.
  expect(ten - one).toBeGreaterThanOrEqual(Math.floor((9 * perImage * 0.48 * 1e6) / 500_000 / 7));
});

test("image sizes are read from PNG, GIF, WebP and JPEG headers", () => {
  expect(imageSize(png(800, 757).split(",")[1])).toEqual({ width: 800, height: 757 });
  const gif = Buffer.from("GIF89a\x40\x01\xf0\x00", "latin1");
  expect(imageSize(gif.toString("base64"))).toEqual({ width: 320, height: 240 });
  const webp = Buffer.alloc(30);
  webp.write("RIFF", 0, "latin1"); webp.write("WEBPVP8X", 8, "latin1");
  webp.writeUIntLE(1919, 24, 3); webp.writeUIntLE(1079, 27, 3);
  expect(imageSize(webp.toString("base64"))).toEqual({ width: 1920, height: 1080 });
  // SOI, an APP0 segment, then SOF0 with height 600 and width 1000.
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0xe8, 0x03, 0, 0, 0, 0]);
  expect(imageSize(jpeg.toString("base64"))).toEqual({ width: 1000, height: 600 });
  expect(imageSize(Buffer.from("not an image").toString("base64"))).toBeNull();
  // An image that cannot be read, or a URL, is bounded by the ceiling.
  const unknown = { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }, { type: "image_url", image_url: "data:image/png;base64,AAAA" }] }] };
  expect(promptSize(JSON.stringify(unknown), unknown).imageTokens).toBe(2 * MAX_IMAGE_TOKENS);
});

test("upto charges per token at the configured rate", () => {
  // 955 quota = 0.00191 CNY = 0.000273 USDC at 7 CNY/USDC -> 273 atomic units.
  expect(toAtomic(955, upto)).toBe(273);
});

test("upto: every enabled per-token model is offered, with its output limit and price", async () => {
  const res = await x402(new Request("https://api.test/x402/v1/models"), new URL("https://api.test/x402/v1/models"), fakeSql().sql, "http://gateway", upto);
  const list = await res.json();
  expect(list.data.map((m: any) => m.id)).toEqual(["deepseek-v4.1-flash", "pricey-x"]);
  expect(list.data[0]).toMatchObject({ max_output_tokens: 384_000, pricing: { currency: "USDC" } });
  expect((await uptoCall(req(undefined, { ...body, model: "gpt-image-2" }), fakeSql().sql)).status).toBe(400);
});

test("upto: without max_tokens the quote covers the model's output limit, or the default quote's worth", async () => {
  const sent: any[] = [];
  const probe = async (b: Record<string, unknown>) => {
    const r = await uptoCall(req(undefined, b), fakeSql().sql);
    return { status: r.status, amount: Number(r.status === 402 ? decode(r.headers.get("payment-required")).accepts[0].amount : 0), r };
  };
  const { max_tokens: _, ...noLimit } = body as any;
  // deepseek: 384000 output fits well under the default quote, so nothing is injected.
  const cheap = await probe(noLimit);
  expect(cheap.amount).toBeGreaterThan(200_000);
  expect(cheap.amount).toBeLessThan(900_000);
  // pricey-x (unlisted, 65536 fallback): the full limit would cost more, so the quote stops at the default.
  const pricey = await probe({ ...noLimit, model: "pricey-x" });
  expect(pricey.amount).toBeLessThanOrEqual(900_000);
  expect(pricey.amount).toBeGreaterThan(850_000);
  // A caller's own max_tokens is allowed up to the model's limit and priced as asked.
  expect((await probe({ ...noLimit, model: "pricey-x", max_tokens: 65_536 })).amount).toBeGreaterThan(900_000);
  expect((await probe({ ...noLimit, model: "pricey-x", max_tokens: 65_537 })).status).toBe(400);
  // The injected max_tokens is what reaches New API.
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    if (url.endsWith("/verify")) return Response.json({ isValid: true, payer: "0xpayer" });
    if (url.endsWith("/settle")) return Response.json({ success: true, transaction: "0xtx", network: "eip155:84532" });
    sent.push(JSON.parse(init.body));
    return Response.json({ choices: [{ message: { content: "hi" } }] });
  }) as typeof fetch;
  const paid = await uptoCall(req(uptoPayment(String(pricey.amount)), { ...noLimit, model: "pricey-x" }), fakeSql().sql);
  expect(paid.status).toBe(200);
  expect(sent[0].max_tokens).toBeGreaterThan(4096);
  expect(sent[0].max_tokens).toBeLessThan(65_536);
  const cheapPaid = await uptoCall(req(uptoPayment(String(cheap.amount)), noLimit), fakeSql().sql);
  expect(cheapPaid.status).toBe(200);
  expect(sent[1].max_tokens).toBeUndefined();
});

test("requests from one wallet share an affinity key unless the caller set one", () => {
  const a = withAffinity({ model: "m" }, "0xAbC");
  expect(a.user).toMatch(/^x402-[0-9a-f]{24}$/);
  expect(withAffinity({ model: "m" }, "0xabc").user).toBe(a.user);
  expect(withAffinity({ model: "m" }, "0xdef").user).not.toBe(a.user);
  expect(a.user).not.toContain("abc");
  expect(withAffinity({ model: "m", user: "mine" }, "0xabc").user).toBe("mine");
  expect(withAffinity({ model: "m", prompt_cache_key: "s1" }, "0xabc").user).toBeUndefined();
});

// A stream that sends each chunk after a delay, like a model reasoning at length.
function slowSse(chunks: string[], delayMs: number, signal?: AbortSignal) {
  const enc = new TextEncoder();
  return new Response(
    new ReadableStream({
      async start(c) {
        for (const x of chunks) {
          await new Promise((r) => setTimeout(r, delayMs));
          if (signal?.aborted) return c.error(signal.reason);
          c.enqueue(enc.encode(x));
        }
        c.close();
      },
    }),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}
function streamingFetch(make: (signal?: AbortSignal) => Response) {
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    if (url.endsWith("/verify")) return Response.json({ isValid: true, payer: "0xPayer" });
    if (url.endsWith("/settle")) return Response.json({ success: true, transaction: "0xtx", network: "eip155:84532" });
    return make(init?.signal);
  }) as typeof fetch;
}

test("a long stream that keeps sending is not cut off, however long it runs", async () => {
  // Every chunk arrives within the idle limit, but the stream outlasts the headers limit several times.
  const quick = x402Config({ X402_ENABLED: "true", X402_PAY_TO: PAY_TO, X402_PUBLIC_URL: "https://api.test", X402_HEADERS_TIMEOUT_MS: "40", X402_IDLE_TIMEOUT_MS: "80" });
  streamingFetch((signal) => slowSse([chunk("a"), chunk("b"), chunk("c"), chunk("d"), "data: [DONE]\n\n"], 30, signal));
  const { sql, marks } = fakeSql();
  const r = req(payment(), streamBody);
  const res = await x402(r, new URL(r.url), sql, "http://gateway", quick);
  const text = await res.text();
  expect(text).toContain(": x402-payment-response");
  expect(text).toContain("data: [DONE]");
  expect(marks.at(-1)).toMatchObject({ state: "settled", delivered: true });
});

test("a stream that goes silent past the idle limit is cut off and not charged", async () => {
  const quick = x402Config({ X402_ENABLED: "true", X402_PAY_TO: PAY_TO, X402_PUBLIC_URL: "https://api.test", X402_IDLE_TIMEOUT_MS: "50" });
  streamingFetch((signal) => slowSse([chunk("a"), chunk("b"), "data: [DONE]\n\n"], 120, signal));
  const { sql, marks } = fakeSql();
  const r = req(payment(), streamBody);
  const res = await x402(r, new URL(r.url), sql, "http://gateway", quick);
  await res.text().catch(() => "");
  expect(marks.some((m) => m.state === "settled")).toBe(false);
  expect(marks.at(-1)).toMatchObject({ state: "upstream_failed", reason: "TimeoutError" });
});

test("upto: an authorization stays valid for 30 minutes, long enough for a long answer to settle", async () => {
  const res = await uptoCall(req(), fakeSql().sql);
  expect(decode(res.headers.get("payment-required")).accepts[0].maxTimeoutSeconds).toBe(1800);
});
