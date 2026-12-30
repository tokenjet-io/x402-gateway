import type { SQL } from "bun";
import { createHash, randomBytes } from "node:crypto";
import { fail, now } from "./shared";
import { cdpJwt } from "./cdp-auth";
import { DEFAULT_OUTPUT, MAX_OUTPUT } from "./x402-models";

// Pay-per-request model calls over x402 (v2, scheme "exact", EIP-3009 USDC), no account needed.
// Flow ("authorization" in the x402 spec): verify -> run the request -> settle -> respond.
// Without streaming the answer is buffered: funds move only after it succeeded, and the caller
// receives it only after the payment settled. With "stream": true the answer streams as it is
// generated; the payment settles when the model finishes, just before the final [DONE], and the
// receipt is sent as an SSE comment (": x402-payment-response <base64>") that clients ignore.
// A stream that breaks or errors is not charged. A payer whose streamed answer was delivered
// but whose payment then failed to settle is refused from then on.
// Model calls run on native keys of one dedicated New API user (x402_pool), whose quota is the
// float the operator tops up. Each request is bounded by the model allowlist and max_tokens.
//
// X402_SCHEME picks the price model:
// - "exact" (default): a flat X402_PRICE per request, signed as EIP-3009 transferWithAuthorization.
// - "upto": pay for what the request used. The 402 asks for a maximum computed from the request
//   size and max_tokens with New API's own ratios; the caller signs a Permit2 authorization for it
//   (gasless through the eip2612GasSponsoring extension). The request runs on a one-off key
//   whose quota is that maximum, and the payment settles for the key's actual used_quota,
//   converted at X402_CNY_PER_USDC (New API quota: 500000 = 1 CNY), at least X402_MIN_CHARGE.
//   With X402_MODELS=auto (the upto default) every enabled per-token model is offered. A request
//   may set max_tokens up to the model's own output limit. Without it, the quote assumes the
//   model's whole output limit, unless that would cost more than X402_DEFAULT_QUOTE (kept under
//   the $1 per-payment limit the official x402 SDK applies by default): then the request is
//   sent with the max_tokens that budget buys.
//
// Solana (X402_SOLANA_ENABLED): the 402 also offers scheme "exact" on Solana, the only scheme
// facilitators support there. A signed Solana transfer expires with its blockhash (about a
// minute), so it cannot wait for the model: the order is verify -> settle -> run. The payer
// prepays the same maximum an EVM payer would authorize (or the flat price), and whatever the
// request did not use goes to a credit kept for that wallet (tokenjet.x402_credits). A failed
// request returns the whole amount as credit. A caller who names its wallet in the X402-Payer
// header gets a 402 for the maximum less its credit (at least X402_MIN_CHARGE); the signed
// payment proves the wallet, and only then is the credit drawn.

const POOL_USER = "x402_pool";
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const SOLANA_MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
export const SOLANA_DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const POOL_TOKEN = "x402";

export function x402Config(env = process.env) {
  const enabled = env.X402_ENABLED === "true";
  const payTo = env.X402_PAY_TO ?? "";
  return {
    enabled: enabled && /^0x[0-9a-fA-F]{40}$/.test(payTo),
    payTo,
    network: env.X402_NETWORK || "eip155:84532",
    // USDC on Base Sepolia. Base mainnet is 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913.
    asset: env.X402_ASSET || "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    assetName: env.X402_ASSET_NAME || "USDC",
    assetVersion: env.X402_ASSET_VERSION || "2",
    // Atomic units (USDC has 6 decimals): 10000 = $0.01 per request.
    price: env.X402_PRICE || "10000",
    facilitator: (env.X402_FACILITATOR_URL || "https://x402.org/facilitator").replace(/\/$/, ""),
    facilitatorAuth: env.X402_FACILITATOR_AUTH || "",
    // With a CDP API key, every facilitator call carries a fresh CDP JWT (cdp-auth.ts).
    cdpKeyId: env.CDP_API_KEY_ID || "",
    cdpKeySecret: env.CDP_API_KEY_SECRET || "",
    // "auto": every enabled per-token model (upto only). exact needs an explicit list.
    models: (env.X402_MODELS || (env.X402_SCHEME === "upto" ? "auto" : "deepseek-v4.1-flash"))
      .split(",").map((m) => m.trim()).filter(Boolean),
    // exact only: a flat price needs a fixed bound on each request.
    maxTokens: Number(env.X402_MAX_TOKENS || 1024),
    publicUrl: (env.X402_PUBLIC_URL || "http://127.0.0.1:4020").replace(/\/$/, ""),
    scheme: env.X402_SCHEME === "upto" ? ("upto" as const) : ("exact" as const),
    // The only address allowed to settle an upto payment; CDP publishes it in /supported.
    uptoFacilitator: env.X402_UPTO_FACILITATOR_ADDRESS || CDP_UPTO_FACILITATORS[env.X402_NETWORK || "eip155:84532"] || "",
    cnyPerUsdc: Number(env.X402_CNY_PER_USDC || 6.68),
    // Atomic USDC. The floor covers the facilitator's per-settlement fee; the ceiling bounds one request.
    minCharge: Number(env.X402_MIN_CHARGE || 1000),
    maxCharge: Number(env.X402_MAX_CHARGE || 20_000_000),
    // upto: the most a request without max_tokens is quoted, atomic USDC.
    defaultQuote: Number(env.X402_DEFAULT_QUOTE || 900_000),
    // Output limit for a model missing from x402-models.ts.
    fallbackMaxOutput: Number(env.X402_FALLBACK_MAX_OUTPUT || 65_536),
    // How long the model may take to send response headers, and to stay silent mid-stream (under
    // Bun.serve idleTimeout, 255 s, which would otherwise drop the caller first).
    headersTimeoutMs: Number(env.X402_HEADERS_TIMEOUT_MS || 180_000),
    idleTimeoutMs: Number(env.X402_IDLE_TIMEOUT_MS || 240_000),
    solana: {
      enabled: env.X402_SOLANA_ENABLED === "true" && BASE58.test(env.X402_SOLANA_PAY_TO ?? ""),
      payTo: env.X402_SOLANA_PAY_TO ?? "",
      network: env.X402_SOLANA_NETWORK || SOLANA_DEVNET,
      // USDC on Solana devnet. Mainnet is EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v.
      asset: env.X402_SOLANA_ASSET || "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
      // The facilitator's account that pays the transaction fee; read from its /supported if unset.
      feePayer: env.X402_SOLANA_FEE_PAYER || "",
      rpcUrl: env.X402_SOLANA_RPC_URL || "",
    },
  };
}
const CDP_UPTO_FACILITATORS: Record<string, string> = {
  "eip155:8453": "0x8CDA367232d78c067116e3260da881d2da8ffa39",
  "eip155:84532": "0xB87E1A2cc2B4643F2892768e80e41167F17C5860",
};
type Config = ReturnType<typeof x402Config>;
// How long an upto authorization stays valid. A reasoning model can stream for many minutes, and
// the payment is settled only after its answer ends, so the whole call must fit in this window.
const UPTO_VALIDITY_S = 1800;
// The most one model call may take, leaving time to settle before the authorization expires.
const callLimitMs = (c: Config) => (c.scheme === "upto" ? (UPTO_VALIDITY_S - 120) * 1000 : 180_000);
const timeoutError = (what: string) => new DOMException(what, "TimeoutError");

const ROUTE = "/x402/v1/chat/completions";

type Requirements = {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: Record<string, string>;
};
function requirements(c: Config, amount = c.price): Requirements {
  if (c.scheme === "upto")
    return {
      scheme: "upto",
      network: c.network,
      amount,
      asset: c.asset,
      payTo: c.payTo,
      maxTimeoutSeconds: UPTO_VALIDITY_S,
      extra: {
        assetTransferMethod: "permit2",
        name: c.assetName,
        version: c.assetVersion,
        facilitatorAddress: c.uptoFacilitator,
      } as Record<string, string>,
    };
  return {
    scheme: "exact",
    network: c.network,
    amount,
    asset: c.asset,
    payTo: c.payTo,
    maxTimeoutSeconds: 120,
    extra: { name: c.assetName, version: c.assetVersion } as Record<string, string>,
  };
}
// Share only the RPC read across concurrent quotes. Never cache wallet credit or a signed transaction.
type Blockhash = { recentBlockhash: string; lastValidBlockHeight: string };
let latest: { url: string; network: string; expires: number; read: Promise<Blockhash | undefined> } | undefined;
async function readBlockhash(url: string): Promise<Blockhash | undefined> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(url, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(attempt === 0 ? 3500 : 1500),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLatestBlockhash", params: [{ commitment: "finalized" }] }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status < 500) return;
        continue;
      }
      const value = (await response.json())?.result?.value;
      if (typeof value?.blockhash !== "string" || !BASE58.test(value.blockhash) ||
          !Number.isSafeInteger(value.lastValidBlockHeight) || value.lastValidBlockHeight <= 0) return;
      return { recentBlockhash: value.blockhash, lastValidBlockHeight: String(value.lastValidBlockHeight) };
    } catch {
      // Do not log RPC errors: the URL can contain credentials.
    }
  }
}
function quoteBlockhash({ rpcUrl: url, network }: Config["solana"]) {
  if (!url) return;
  if (!latest || latest.url !== url || latest.network !== network || latest.expires <= Date.now())
    latest = { url, network, expires: Date.now() + 5000, read: readBlockhash(url) };
  return latest.read;
}
function solanaRequirements(c: Config, amount: string, feePayer: string): Requirements {
  return {
    scheme: "exact",
    network: c.solana.network,
    amount,
    asset: c.solana.asset,
    payTo: c.solana.payTo,
    maxTimeoutSeconds: 60,
    extra: { feePayer },
  };
}
// Lets a payer without a Permit2 allowance sign an EIP-2612 permit instead; the facilitator pays the gas.
const EIP2612_GAS_SPONSORING = {
  info: { description: "The facilitator accepts EIP-2612 gasless Permit to `Permit2` canonical contract.", version: "1" },
  schema: {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      from: { type: "string", pattern: "^0x[a-fA-F0-9]{40}$" },
      asset: { type: "string", pattern: "^0x[a-fA-F0-9]{40}$" },
      spender: { type: "string", pattern: "^0x[a-fA-F0-9]{40}$" },
      amount: { type: "string", pattern: "^[0-9]+$" },
      nonce: { type: "string", pattern: "^[0-9]+$" },
      deadline: { type: "string", pattern: "^[0-9]+$" },
      signature: { type: "string", pattern: "^0x[a-fA-F0-9]+$" },
      version: { type: "string", pattern: "^[0-9]+(\\.[0-9]+)*$" },
    },
    required: ["from", "asset", "spender", "amount", "nonce", "deadline", "signature", "version"],
  },
};
function paymentRequired(c: Config, error: string, accepts: Requirements[] = [requirements(c)]) {
  return {
    x402Version: 2,
    error,
    resource: {
      url: c.publicUrl + ROUTE,
      description:
        c.scheme === "upto"
          ? `x402 chat completions (OpenAI format), billed by tokens used up to the amount; models at ${c.publicUrl}/x402/v1/models`
          : `x402 chat completions (OpenAI format), ${c.models.join(", ")}, max_tokens <= ${c.maxTokens}`,
      mimeType: "application/json",
      serviceName: "x402 Gateway",
      tags: ["llm", "chat-completions", "openai-compatible"],
    },
    accepts,
    ...(c.scheme === "upto" ? { extensions: { eip2612GasSponsoring: EIP2612_GAS_SPONSORING } } : {}),
  };
}
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64");
const noStore = { "Cache-Control": "private, no-store, no-transform" };

function openaiError(message: string, status: number, extra: HeadersInit = {}) {
  return Response.json(
    { error: { message, type: status === 429 ? "rate_limit_error" : "invalid_request_error" } },
    { status, headers: { ...noStore, ...extra } },
  );
}
function challenge(c: Config, error: string, accepts?: Requirements[]) {
  const body = paymentRequired(c, error, accepts);
  return Response.json(body, {
    status: 402,
    headers: { ...noStore, "PAYMENT-REQUIRED": b64(body) },
  });
}

const facilitatorAuth = (c: Config, method: string, url: string): Record<string, string> =>
  c.cdpKeyId && c.cdpKeySecret
    ? { Authorization: "Bearer " + cdpJwt(c.cdpKeyId, c.cdpKeySecret, method, url) }
    : c.facilitatorAuth
      ? { Authorization: c.facilitatorAuth }
      : {};

// The Solana fee payer the facilitator signs with, from its /supported list. Kept for an hour;
// a failed lookup is retried after a minute, and meanwhile Solana is left out of the 402.
let feePayerCache: { at: number; key: string; feePayer: string } | null = null;
export const resetFeePayerCache = () => (feePayerCache = null);
async function solanaFeePayer(c: Config) {
  if (!c.solana.enabled) return "";
  if (c.solana.feePayer) return c.solana.feePayer;
  const key = c.facilitator + " " + c.solana.network;
  if (feePayerCache?.key === key && Date.now() - feePayerCache.at < (feePayerCache.feePayer ? 3_600_000 : 60_000))
    return feePayerCache.feePayer;
  const url = `${c.facilitator}/supported`;
  let feePayer = "";
  try {
    const res = await fetch(url, { headers: facilitatorAuth(c, "GET", url), signal: AbortSignal.timeout(5000) });
    const data = (await res.json()) as any;
    const kind = (Array.isArray(data?.kinds) ? data.kinds : []).find(
      (k: any) => k?.x402Version === 2 && k?.scheme === "exact" && k?.network === c.solana.network,
    );
    if (typeof kind?.extra?.feePayer === "string" && BASE58.test(kind.extra.feePayer)) feePayer = kind.extra.feePayer;
    else console.error(`x402 facilitator does not offer exact on ${c.solana.network}`);
  } catch (e) {
    console.error("x402 facilitator /supported failed", e instanceof Error ? e.message : e);
  }
  feePayerCache = { at: Date.now(), key, feePayer };
  return feePayer;
}

async function facilitator(c: Config, op: "verify" | "settle", payload: unknown, reqs: Requirements = requirements(c)) {
  const url = `${c.facilitator}/${op}`;
  const request = () =>
    fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...facilitatorAuth(c, "POST", url) },
      body: JSON.stringify({ x402Version: 2, paymentPayload: payload, paymentRequirements: reqs }),
      signal: AbortSignal.timeout(op === "settle" ? 30000 : 15000),
    });
  // Retry when no answer arrived (connection, TLS or timeout). Verify is read-only, and a
  // repeated settle cannot charge twice: the signed nonce is spent on chain by the first transfer.
  let res: Response | undefined;
  for (let attempt = 1; !res; attempt++) {
    try {
      res = await request();
    } catch (e) {
      if (attempt >= 3) throw e;
      await Bun.sleep(300 * attempt);
    }
  }
  const text = await res.text();
  let parsed: Record<string, any> | null = null;
  try {
    parsed = JSON.parse(text);
  } catch {}
  // An answer without the protocol fields (401, 5xx, HTML) is the facilitator failing, not a verdict.
  if (!parsed || (op === "verify" ? typeof parsed.isValid !== "boolean" : typeof parsed.success !== "boolean")) {
    console.error(`x402 facilitator ${op} answered ${res.status}`, text.slice(0, 300));
    throw Error(`facilitator ${op} answered ${res.status}`);
  }
  return parsed;
}

// The pool user and its native key are created on first use; the operator tops up its quota.
let poolKey: { userId: number; key: string } | null = null;
async function pool(sql: SQL) {
  if (poolKey) return poolKey;
  poolKey = await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(27010,402)`;
    let [user] = await tx`select id from public.users where username=${POOL_USER} and deleted_at is null`;
    if (!user)
      [user] = await tx`insert into public.users(username,password,display_name,status,role,email,setting,aff_code,created_at)
        values (${POOL_USER},'!','x402 pool',1,1,'','{}',${randomBytes(12).toString("hex")},${now()}) returning id`;
    let [token] = await tx`select key from public.tokens where user_id=${user.id} and name=${POOL_TOKEN} and deleted_at is null`;
    if (!token)
      [token] = await tx`insert into public.tokens(user_id,key,name,status,created_time,accessed_time,expired_time,unlimited_quota,remain_quota)
        values(${user.id},${randomBytes(24).toString("hex")},${POOL_TOKEN},1,${now()},0,-1,true,0) returning key`;
    return { userId: Number(user.id), key: token.key as string };
  });
  return poolKey!;
}

// upto: a one-off key whose quota is the authorized maximum, so New API itself refuses to spend more.
async function requestKey(sql: SQL, quota: number) {
  const { userId } = await pool(sql);
  const [t] = await sql`insert into public.tokens(user_id,key,name,status,created_time,accessed_time,expired_time,unlimited_quota,remain_quota)
    values(${userId},${randomBytes(24).toString("hex")},'x402-request',1,${now()},0,-1,false,${quota}) returning id,key`;
  return { id: Number(t.id), key: t.key as string };
}
// What the request cost, from New API's own accounting (the consume log is written with the response).
async function usedQuota(sql: SQL, tokenId: number) {
  for (let i = 0; ; i++) {
    const [t] = await sql`select used_quota,(select count(*) from public.logs where token_id=${tokenId} and type=2)::int as logged
      from public.tokens where id=${tokenId}`;
    if (Number(t?.logged) > 0 || i >= 20) return Number(t?.used_quota ?? 0);
    await Bun.sleep(100);
  }
}
const retireKey = (sql: SQL, tokenId: number) =>
  sql`update public.tokens set status=2,deleted_at=now() where id=${tokenId}`.catch(() => {});

// New API bills (prompt + completion * CompletionRatio) * ModelRatio * GroupRatio quota.
type Priced = { modelRatio: number; completionRatio: number; maxOutput: number; defaultOutput?: number };
let ratioCache: { at: number; models: Map<string, Priced>; group: number } | null = null;
// Per-token models enabled for the default group, with their ratios. Models priced per call
// (ModelPrice: images, video) are left out.
async function catalog(sql: SQL, c: Config) {
  if (ratioCache && Date.now() - ratioCache.at < 60_000) return ratioCache;
  const rows = await sql`select key,value from public.options where key in ('ModelRatio','CompletionRatio','GroupRatio','ModelPrice')`;
  const enabled = await sql`select distinct model from public.abilities where enabled and "group"='default'`;
  const get = (k: string) => {
    try {
      return JSON.parse(rows.find((r: any) => r.key === k)?.value ?? "{}");
    } catch {
      return {};
    }
  };
  const [ratio, completion, perCall] = [get("ModelRatio"), get("CompletionRatio"), get("ModelPrice")];
  const wanted = c.models.includes("auto") ? null : new Set(c.models);
  const models = new Map<string, Priced>();
  for (const { model } of enabled as { model: string }[]) {
    const mr = Number(ratio[model]);
    if (!(mr > 0) || perCall[model] != null || (wanted && !wanted.has(model))) continue;
    models.set(model, {
      modelRatio: mr,
      completionRatio: Number(completion[model] ?? 1) || 1,
      maxOutput: MAX_OUTPUT[model] ?? c.fallbackMaxOutput,
      defaultOutput: DEFAULT_OUTPUT[model],
    });
  }
  ratioCache = { at: Date.now(), models, group: Number(get("GroupRatio").default ?? 1) || 1 };
  return ratioCache;
}
// Text: enough for a 1M-token prompt (about 4 bytes per token in agent traffic) with margin.
// Inline images (data URLs in image_url parts) do not count toward it: agents that look at
// screenshots resend every one on each step, a few hundred KB of base64 apiece. The whole body may
// reach MAX_BODY_BYTES, also enforced by the HTTP server.
export const MAX_TEXT_BYTES = 8_000_000;
const MAX_BODY_BYTES = 32_000_000;
const QUOTA_PER_CNY = 500_000;
export const toAtomic = (quota: number, c: Config) => Math.ceil((quota / QUOTA_PER_CNY / c.cnyPerUsdc) * 1e6);
const toQuota = (atomic: number, c: Config) => (atomic / 1e6) * c.cnyPerUsdc * QUOTA_PER_CNY;
// The most a request can cost. requested is the caller's max_tokens, if any. Without it the quote
// covers the model's whole output limit, or, if that would exceed defaultQuote, the output that
// defaultQuote buys, sent upstream as max_tokens (inject).
function uptoPrice(c: Config, m: Priced, group: number, prompt: PromptSize, requested: number | null) {
  const perToken = m.modelRatio * group * 1.2;
  // A token is at least two UTF-8 bytes on average, so half the text size bounds the text tokens.
  const promptBound = Math.ceil(prompt.textBytes / 2) + 64 + prompt.imageTokens;
  const unasked = Math.min(m.defaultOutput ?? m.maxOutput, m.maxOutput);
  let output = requested ?? unasked;
  let inject: number | null = null;
  if (requested == null) {
    // A default below the model's limit has to be sent, or the answer could outgrow the quote.
    if (m.defaultOutput != null) inject = unasked;
    const affordable = Math.floor((toQuota(c.defaultQuote, c) / perToken - promptBound) / m.completionRatio);
    if (affordable < unasked) output = inject = Math.max(Math.min(4096, unasked), affordable);
  }
  const quota = Math.ceil((promptBound + output * m.completionRatio) * perToken);
  return { quota, amount: Math.max(c.minCharge, toAtomic(quota, c)), inject };
}

// The most tokens one image can cost. Vendors bill images by their pixels, not by the size of the
// file: Claude about one token per 750 px (capped near 1.6K, or 4.8K for its high-resolution tier),
// patch-based GPT models one per 853 px up to 36K, DeepSeek and other unknown families 520 in New
// API's estimate. One token per 512 px plus 1024 covers all of them; an image whose size cannot be
// read, or a URL, gets the 36K ceiling. New API checks its own estimate against the request's key
// quota before the call, so a bound that came out too low would refuse the call, not underbill it.
export const MAX_IMAGE_TOKENS = 36_000;
function imageTokenBound(size: { width: number; height: number } | null) {
  if (!size) return MAX_IMAGE_TOKENS;
  return Math.min(MAX_IMAGE_TOKENS, Math.ceil((size.width * size.height) / 512) + 1024);
}
type PromptSize = { textBytes: number; imageTokens: number; images: number };
// Splits the body into text and inline images. Only image_url parts of chat messages count as
// images, so a data URL pasted into text is still priced as text.
export function promptSize(raw: string, body: Record<string, any>): PromptSize {
  let imageBytes = 0, imageTokens = 0, images = 0;
  for (const msg of Array.isArray(body.messages) ? body.messages : []) {
    if (!Array.isArray(msg?.content)) continue;
    for (const part of msg.content) {
      if (part?.type !== "image_url") continue;
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
      if (typeof url !== "string") continue;
      images++;
      const inline = /^data:image\/[\w.+-]+;base64,/i.exec(url);
      imageTokens += imageTokenBound(inline ? imageSize(url.slice(inline[0].length)) : null);
      // Base64 is ASCII, one byte per character. A body that escapes its slashes as \/ is a few
      // bytes longer than counted here, which only raises the text bound.
      if (inline) imageBytes += url.length;
    }
  }
  return { textBytes: Math.max(0, Buffer.byteLength(raw) - imageBytes), imageTokens, images };
}
// Width and height from a PNG, GIF, WebP or JPEG header, or null.
export function imageSize(base64: string): { width: number; height: number } | null {
  const b = Buffer.from(base64.slice(0, 350_000), "base64");
  const ok = (width: number, height: number) => (width > 0 && height > 0 ? { width, height } : null);
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47) return ok(b.readUInt32BE(16), b.readUInt32BE(20));
  if (b.length >= 10 && b.toString("latin1", 0, 3) === "GIF") return ok(b.readUInt16LE(6), b.readUInt16LE(8));
  if (b.length >= 30 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") {
    const kind = b.toString("latin1", 12, 16);
    if (kind === "VP8 ") return ok(b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff);
    if (kind === "VP8L") {
      const bits = b.readUInt32LE(21);
      return ok((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
    }
    if (kind === "VP8X") return ok(b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1);
    return null;
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    // Walk the JPEG segments to the first start-of-frame marker.
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      const marker = b[i + 1];
      if (marker === 0xff) { i++; continue; }
      const len = b.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
        return ok(b.readUInt16BE(i + 7), b.readUInt16BE(i + 5));
      i += 2 + len;
    }
  }
  return null;
}

function decodePayment(header: string) {
  try {
    const p = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
    if (p && typeof p === "object" && p.accepted && p.payload) return p as Record<string, any>;
  } catch {}
  return null;
}
// The signed payment must be for exactly what this endpoint asks; the facilitator checks the rest.
function matches(accepted: any, r: Requirements) {
  const same = (a: unknown, b: string) => String(a ?? "").toLowerCase() === b.toLowerCase();
  return (
    accepted?.scheme === r.scheme &&
    accepted?.network === r.network &&
    String(accepted?.amount) === r.amount &&
    same(accepted?.asset, r.asset) &&
    same(accepted?.payTo, r.payTo) &&
    (r.scheme === "upto"
      ? (accepted?.extra?.assetTransferMethod ?? "permit2") === "permit2" &&
        same(accepted?.extra?.facilitatorAddress, r.extra.facilitatorAddress)
      : (accepted?.extra?.assetTransferMethod ?? "eip3009") === "eip3009")
  );
}
// Base58 addresses are case-sensitive, so these compare exactly.
function matchesSolana(accepted: any, r: Requirements) {
  return (
    accepted?.scheme === r.scheme &&
    accepted?.network === r.network &&
    String(accepted?.amount) === r.amount &&
    accepted?.asset === r.asset &&
    accepted?.payTo === r.payTo &&
    accepted?.extra?.feePayer === r.extra.feePayer
  );
}
// The replay key: the EIP-3009 nonce (hex), the Permit2 nonce (decimal), or a hash of the
// partially signed Solana transaction (the chain refuses the same transaction twice anyway).
function paymentNonce(payment: Record<string, any>, scheme: string) {
  if (scheme === "solana") {
    const t = payment.payload?.transaction;
    return typeof t === "string" && t.length <= 8192 && /^[A-Za-z0-9+/]+=*$/.test(t)
      ? "svm:" + createHash("sha256").update(t).digest("hex")
      : null;
  }
  if (scheme === "upto") {
    const n = payment.payload?.permit2Authorization?.nonce;
    return typeof n === "string" && /^\d{1,80}$/.test(n) ? "permit2:" + n : null;
  }
  const n = payment.payload?.authorization?.nonce;
  return typeof n === "string" && /^0x[0-9a-fA-F]{64}$/.test(n) ? n.toLowerCase() : null;
}

// Session affinity: New API's "chat completions by key" rule pins a channel by prompt_cache_key,
// then user, then the key. Each upto request runs on its own key, so without this every call of
// an agent loop could land on another channel and miss the prompt cache. A caller's own
// prompt_cache_key or user wins; otherwise user is a hash of the paying wallet (not the address).
export function withAffinity(body: Record<string, any>, payer: string) {
  if (body.prompt_cache_key != null || body.user != null || !payer) return body;
  return { ...body, user: "x402-" + createHash("sha256").update("tokenjet-x402:" + payer.toLowerCase()).digest("hex").slice(0, 24) };
}

// Payments being worked on. A streamed answer goes on after the response was returned, and is settled
// even when the caller has left, so server.ts waits for these before it stops.
export const running = new Set<number>();
type Job = { id: number | null; streaming: boolean };
export async function x402(req: Request, url: URL, sql: SQL, origin: string, c = x402Config()) {
  const job: Job = { id: null, streaming: false };
  try {
    return await respond(req, url, sql, origin, c, job);
  } finally {
    if (job.id != null && !job.streaming) running.delete(job.id);
  }
}
async function respond(req: Request, url: URL, sql: SQL, origin: string, c: Config, job: Job) {
  if (!c.enabled) fail("Not found", 404);
  if (url.pathname === "/x402/v1/models" && req.method === "GET")
    return Response.json(
      {
        object: "list",
        data:
          c.scheme === "upto"
            ? [...(await catalog(sql, c)).models].sort(([a], [b]) => a.localeCompare(b)).map(([id, m]) => {
                const group = ratioCache!.group;
                // USDC per million tokens, before the 0.001 floor.
                const perMillion = (ratio: number) => Number(((ratio * group * 1e6) / QUOTA_PER_CNY / c.cnyPerUsdc).toFixed(6));
                return {
                  id, object: "model", owned_by: "x402-gateway", max_output_tokens: m.maxOutput,
                  ...(m.defaultOutput != null ? { default_max_tokens: Math.min(m.defaultOutput, m.maxOutput) } : {}),
                  pricing: { input_per_million: perMillion(m.modelRatio), output_per_million: perMillion(m.modelRatio * m.completionRatio), currency: "USDC" },
                };
              })
            : c.models.map((id) => ({ id, object: "model", owned_by: "x402-gateway" })),
        x402:
          c.scheme === "upto"
            ? { scheme: "upto", asset: c.asset, network: c.network, cnyPerUsdc: c.cnyPerUsdc, minCharge: String(c.minCharge), defaultQuote: String(c.defaultQuote), maxCharge: String(c.maxCharge) }
            : { scheme: "exact", price: c.price, asset: c.asset, network: c.network, maxTokens: c.maxTokens },
        ...(await solanaFeePayer(c).then((feePayer) =>
          feePayer
            ? { x402Solana: { scheme: "exact", network: c.solana.network, asset: c.solana.asset, payTo: c.solana.payTo, feePayer, prepaid: true } }
            : {},
        )),
      },
      { headers: noStore },
    );
  // By EIP-3009 nonce, Permit2 nonce, or (Solana) the transaction signature.
  const lookup = url.pathname.match(/^\/x402\/v1\/payments\/(0x[0-9a-fA-F]{64}|\d{1,80}|[1-9A-HJ-NP-Za-km-z]{64,90})$/);
  if (lookup && req.method === "GET") {
    const id = lookup[1];
    const [p] = /^\d{1,80}$/.test(id) || id.startsWith("0x")
      ? await sql`select state,tx,network,amount,charged,credit_used,credited,model from tokenjet.x402_payments
          where nonce=${id.startsWith("0x") ? id.toLowerCase() : "permit2:" + id}`
      : await sql`select state,tx,network,amount,charged,credit_used,credited,model from tokenjet.x402_payments
          where tx=${id} and network like 'solana:%' order by id desc limit 1`;
    if (!p) return openaiError("Payment not found", 404);
    return Response.json(
      {
        state: p.state, transaction: p.tx ?? "", network: p.network, authorized: p.amount, charged: p.charged ?? null, model: p.model,
        ...(String(p.network).startsWith("solana:") ? { creditUsed: p.credit_used ?? "0", credited: p.credited ?? null } : {}),
      },
      { headers: noStore },
    );
  }
  if (url.pathname !== ROUTE) return openaiError("Not found", 404);
  if (req.method !== "POST") return openaiError("Use POST", 405);

  const raw = await req.text();
  if (Buffer.byteLength(raw) > MAX_BODY_BYTES) return openaiError("Request body too large (limit 32 MB)", 413);
  let body: Record<string, any>;
  try {
    body = JSON.parse(raw);
  } catch {
    return openaiError("Request body must be JSON", 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return openaiError("Request body must be a JSON object", 400);
  if (body.stream != null && typeof body.stream !== "boolean") return openaiError("stream must be a boolean", 400);
  const streaming = body.stream === true;
  if (body.n != null && body.n !== 1) return openaiError("n must be 1", 400);
  const prompt = promptSize(raw, body);
  if (prompt.textBytes > MAX_TEXT_BYTES)
    return openaiError("Request too large: the text beyond images is limited to 8 MB", 413);
  // upto: the maximum this request can cost; the same body always gets the same maximum.
  let priced: ReturnType<typeof uptoPrice> | null = null;
  if (c.scheme === "upto") {
    const cat = await catalog(sql, c);
    const model = typeof body.model === "string" ? cat.models.get(body.model) : undefined;
    if (!model) return openaiError(`Unknown model; see ${c.publicUrl}/x402/v1/models`, 400);
    // The caller's own limit passes through in the field they used; New API maps both.
    const requested = body.max_completion_tokens ?? body.max_tokens ?? null;
    if (requested != null && (!Number.isSafeInteger(requested) || requested < 1 || requested > model.maxOutput))
      return openaiError(`max_tokens must be between 1 and ${model.maxOutput} for ${body.model}`, 400);
    // With both fields set, keep one so New API cannot pick the other.
    if (body.max_completion_tokens != null && body.max_tokens != null) delete body.max_tokens;
    priced = uptoPrice(c, model, cat.group, prompt, requested);
    if (priced.amount > c.maxCharge) return openaiError("Request too large: shorten the messages or lower max_tokens", 400);
    if (priced.inject != null) body.max_tokens = priced.inject;
  } else {
    if (!c.models.includes(body.model)) return openaiError(`model must be one of: ${c.models.join(", ")}`, 400);
    const maxTokens = body.max_tokens ?? body.max_completion_tokens ?? c.maxTokens;
    if (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > c.maxTokens)
      return openaiError(`max_tokens must be between 1 and ${c.maxTokens}`, 400);
    delete body.max_completion_tokens;
    body.max_tokens = maxTokens;
  }
  const evmReqs = requirements(c, priced ? String(priced.amount) : c.price);
  // The most this request costs (atomic USDC), and the least a Solana payment toward it may be.
  const most = Number(evmReqs.amount);
  const floor = Math.min(most, c.minCharge);
  const feePayer = await solanaFeePayer(c);
  const creditOf = async (network: string, payer: string) => {
    const [r] = await sql`select balance from tokenjet.x402_credits where network=${network} and payer=${payer}`;
    return Number(r?.balance ?? 0);
  };
  const addCredit = async (network: string, payer: string, amount: number) => {
    const [r] = await sql`insert into tokenjet.x402_credits(network,payer,balance,updated_at) values(${network},${payer},${amount},${now()})
      on conflict (network,payer) do update set balance=tokenjet.x402_credits.balance+excluded.balance,updated_at=excluded.updated_at
      returning balance`;
    return Number(r?.balance ?? 0);
  };
  // What the 402 offers: the EVM requirement, and on Solana the maximum less the named wallet's credit.
  const claimed = req.headers.get("x402-payer") ?? "";
  const offers = async (payer = claimed) => {
    if (!feePayer) return [evmReqs];
    const credit = BASE58.test(payer) ? await creditOf(c.solana.network, payer) : 0;
    const sol = solanaRequirements(c, String(Math.max(floor, most - credit)), feePayer);
    // Base-only callers should not wait on Solana RPC.
    if (BASE58.test(payer)) Object.assign(sol.extra, await quoteBlockhash(c.solana));
    return [evmReqs, sol];
  };
  const ask = async (error: string, payer?: string) => challenge(c, error, await offers(payer));

  const header = req.headers.get("payment-signature");
  if (!header) return ask("PAYMENT-SIGNATURE header is required");
  const payment = decodePayment(header);
  if (!payment) return openaiError("PAYMENT-SIGNATURE is not valid base64 JSON", 400);
  if (payment.x402Version !== 2) return ask("x402Version 2 is required");
  const onSolana = !!feePayer && payment.accepted?.network === c.solana.network;
  let reqs = evmReqs;
  if (onSolana) {
    const amount = payment.accepted?.amount;
    const paid = typeof amount === "string" && /^\d{1,15}$/.test(amount) ? Number(amount) : NaN;
    if (!(paid >= floor && paid <= most)) return ask("Payment does not match the requirements");
    reqs = solanaRequirements(c, amount, feePayer);
    if (!matchesSolana(payment.accepted, reqs)) return ask("Payment does not match the requirements");
  } else if (!matches(payment.accepted, reqs)) return ask("Payment does not match the requirements");
  const nonce = paymentNonce(payment, onSolana ? "solana" : c.scheme);
  if (!nonce) return openaiError("Payment authorization nonce is missing", 400);
  // Solana: the payment moves before the model runs, so a failure leaves it as credit, not unspent.
  const unpaid = onSolana
    ? "Your payment was kept as credit for this wallet; send the X402-Payer header to use it"
    : "You were not charged";

  // Server-Timing tells callers (and us) where the time went: verify, model headers, settle.
  const t0 = performance.now();
  const timing: string[] = [];
  const lap = (name: string, from: number) => timing.push(`${name};dur=${Math.round(performance.now() - from)}`);
  let verified: Record<string, any>;
  try {
    verified = await facilitator(c, "verify", payment, reqs);
    lap("verify", t0);
  } catch {
    return openaiError("The payment service is unreachable right now. You were not charged; retry shortly.", 503);
  }
  if (!verified.isValid) console.error("x402 verify refused", verified.invalidReason ?? "", String(verified.invalidMessage ?? "").slice(0, 300));
  if (!verified.isValid) {
    const reason = onSolana && /\bBlockhashNotFound\b/.test(String(verified.invalidMessage))
      ? "solana_blockhash_not_found" : verified.invalidReason ?? "unknown";
    return ask(`Payment invalid: ${reason}`);
  }
  const payer = String(
    verified.payer ?? payment.payload?.authorization?.from ?? payment.payload?.permit2Authorization?.from ?? "",
  );
  if (onSolana && !BASE58.test(payer))
    return openaiError("The payment service did not name the paying wallet. You were not charged; retry shortly.", 503);
  // EVM addresses are compared in lower case; base58 Solana addresses are case-sensitive.
  const payerKey = onSolana ? payer : payer.toLowerCase();
  if (!onSolana) {
    const [owed] = await sql`select 1 as owed from tokenjet.x402_payments
      where payer=${payerKey} and (delivered and state='settle_failed'
        or delivered and state='settle_pending' and ${streaming} and created_at > ${now() - 3600}) limit 1`;
    if (owed) return ask("An earlier answer to this payer was delivered but its payment did not settle");
  }

  // One request per signed authorization, also while the first one is still running.
  const [row] = await sql`insert into tokenjet.x402_payments(nonce,network,payer,amount,model,state,created_at)
    values(${nonce},${reqs.network},${payerKey},${reqs.amount},${body.model},'verified',${now()})
    on conflict (nonce) do nothing returning id`;
  if (!row) return ask("Payment authorization was already used");
  const id = Number(row.id);
  job.id = id;
  running.add(id);

  // Solana: draw the rest of the maximum from the wallet's credit, then settle before the model runs.
  let solanaReceipt: Record<string, any> | null = null;
  if (onSolana) {
    const drawn = most - Number(reqs.amount);
    if (drawn > 0) {
      const [held] = await sql`update tokenjet.x402_credits set balance=balance-${drawn},updated_at=${now()}
        where network=${reqs.network} and payer=${payer} and balance>=${drawn} returning balance`;
      if (!held) {
        await sql`update tokenjet.x402_payments set state='refused',reason='credit too low',updated_at=${now()} where id=${row.id}`;
        return ask("This wallet's credit no longer covers the rest of the quote; sign the new amount", payer);
      }
    }
    await sql`update tokenjet.x402_payments set credit_used=${String(drawn)} where id=${row.id}`;
    const t = performance.now();
    let settled: Record<string, any>;
    try {
      settled = await facilitator(c, "settle", payment, reqs);
    } catch {
      settled = { success: false, errorReason: "facilitator_unavailable", transaction: "" };
    }
    lap("settle", t);
    solanaReceipt = {
      success: !!settled.success,
      ...(settled.errorReason ? { errorReason: String(settled.errorReason) } : {}),
      transaction: String(settled.transaction ?? ""),
      network: String(settled.network ?? reqs.network),
      payer,
      amount: reqs.amount,
    };
    if (!settled.success) {
      console.error("x402 solana settle failed", settled.errorReason ?? "", String(settled.errorMessage ?? "").slice(0, 500));
      if (drawn > 0) await addCredit(reqs.network, payer, drawn);
      // Without an answer from the facilitator the transfer may still land: kept apart for review.
      const pending = settled.errorReason === "settlement_pending" || settled.errorReason === "facilitator_unavailable";
      await sql`update tokenjet.x402_payments set state=${pending ? "settle_pending" : "settle_failed"},tx=${solanaReceipt.transaction || null},
        reason=${String(settled.errorReason ?? "unknown")},updated_at=${now()} where id=${row.id}`;
      const body402 = paymentRequired(c, `Settlement failed: ${settled.errorReason ?? "unknown"}`, await offers(payer));
      return Response.json(body402, {
        status: 402,
        headers: { ...noStore, "PAYMENT-REQUIRED": b64(body402), "PAYMENT-RESPONSE": b64(solanaReceipt) },
      });
    }
    await sql`update tokenjet.x402_payments set state='paid',tx=${solanaReceipt.transaction},updated_at=${now()} where id=${row.id}`;
  }

  // upto pricing runs on a one-off key capped at the maximum; flat pricing on the shared pool key.
  let key: { id: number | null; key: string };
  try {
    key = priced ? await requestKey(sql, priced.quota) : { id: null, key: (await pool(sql)).key };
  } catch (e) {
    if (onSolana) await addCredit(reqs.network, payer, most);
    await sql`update tokenjet.x402_payments set state='upstream_failed',reason='pool unavailable',
      credited=${onSolana ? String(most) : null},updated_at=${now()} where id=${row.id}`;
    throw e;
  }
  let retired = false;
  const retire = async () => {
    if (key.id == null || retired) return;
    retired = true;
    await retireKey(sql, key.id);
  };
  // What New API recorded on the one-off key, within [minimum, maximum]; the flat price otherwise.
  const cost = async () => {
    if (!priced || key.id == null) return most;
    const used = await usedQuota(sql, key.id);
    await retire();
    return Math.min(most, Math.max(c.minCharge, toAtomic(used, c)));
  };
  const mark = async (state: string, tx: string | null = null, reason: string | null = null, delivered = false, charged: string | null = null) => {
    await sql`update tokenjet.x402_payments set state=${state},tx=${tx},reason=${reason},delivered=${delivered},charged=${charged},updated_at=${now()} where id=${row.id}`;
    if (state !== "settled" && state !== "settle_failed" && state !== "settle_pending") await retire();
  };
  const settle = async (delivered: boolean) => {
    const amount = String(await cost());
    let settled: Record<string, any>;
    try {
      settled = await facilitator(c, "settle", payment, { ...reqs, amount });
    } catch {
      settled = { success: false, errorReason: "facilitator_unavailable", transaction: "", network: c.network };
    }
    const receipt = {
      success: !!settled.success,
      ...(settled.errorReason ? { errorReason: String(settled.errorReason) } : {}),
      transaction: String(settled.transaction ?? ""),
      network: String(settled.network ?? c.network),
      payer: String(settled.payer ?? payer),
      ...(c.scheme === "upto" ? { amount: String(settled.amount ?? amount) } : {}),
    };
    if (receipt.success) await mark("settled", receipt.transaction, null, delivered, amount);
    else {
      console.error("x402 settle failed", receipt.errorReason ?? "", String(settled.errorMessage ?? "").slice(0, 500));
      await mark(receipt.errorReason === "settlement_pending" ? "settle_pending" : "settle_failed", receipt.transaction || null, receipt.errorReason ?? null, delivered, amount);
    }
    return receipt;
  };
  // Solana, already paid: charge what was used and keep the rest of the maximum as credit.
  const keepChange = async (delivered: boolean) => {
    const charged = await cost();
    const credit = await addCredit(reqs.network, payer, most - charged);
    await sql`update tokenjet.x402_payments set state='settled',delivered=${delivered},charged=${String(charged)},
      credited=${String(most - charged)},updated_at=${now()} where id=${row.id}`;
    return { ...solanaReceipt!, charged: String(charged), credit: String(credit) };
  };
  // A request that failed: EVM payments are not settled; a Solana payment becomes credit in full.
  const abandon = async (state: string, reason: string | null, delivered = false) => {
    if (!onSolana) return mark(state, null, reason, delivered);
    await retire();
    await addCredit(reqs.network, payer, most);
    await sql`update tokenjet.x402_payments set state=${state},reason=${reason},delivered=${delivered},charged='0',
      credited=${String(most)},updated_at=${now()} where id=${row.id}`;
  };
  const finish = onSolana ? keepChange : settle;

  let upstream: Response;
  let answer = "";
  const t1 = performance.now();
  // Three bounds, none of which cuts off a model that is still answering: the wait for response
  // headers, the silence between stream chunks (streamAnswer), and the whole call.
  const call = new AbortController();
  const headersTimer = setTimeout(() => call.abort(timeoutError("no response headers")), c.headersTimeoutMs);
  const signal = AbortSignal.any([req.signal, call.signal, AbortSignal.timeout(callLimitMs(c))]);
  try {
    upstream = await fetch(origin + "/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: "Bearer sk-" + key.key, "Content-Type": "application/json" },
      body: JSON.stringify(withAffinity(body, payer)),
      redirect: "error",
      signal,
    });
    clearTimeout(headersTimer);
    lap("model-headers", t1);
    if (!streaming || !upstream.ok) answer = await upstream.text();
    if (!streaming) lap("model", t1);
  } catch (e) {
    clearTimeout(headersTimer);
    await abandon("upstream_failed", e instanceof Error ? e.name : "error");
    return openaiError(`The model request failed. ${unpaid}.`, 502);
  }
  if (!upstream.ok) {
    await abandon("upstream_failed", `status ${upstream.status}`);
    // No funds moved. New API's error text can name internal channels, so it is not passed on.
    const status = upstream.status === 400 || upstream.status === 429 ? upstream.status : 502;
    const retry = onSolana ? "." : "; sign a new payment to retry.";
    return openaiError(
      status === 400
        ? `The model rejected the request. ${unpaid}${retry}`
        : `The model is unavailable right now. ${unpaid}${retry}`,
      status,
    );
  }

  if (streaming) {
    job.streaming = true;
    const done = () => void running.delete(id);
    return streamAnswer(
      upstream, body.model, (delivered) => finish(delivered).finally(done), (...a) => abandon(...a).finally(done), timing.join(", "),
      () => call.abort(timeoutError("model went silent")), c.idleTimeoutMs,
      // Solana settled before the stream began, so its receipt can go out with the headers too.
      solanaReceipt ? { "PAYMENT-RESPONSE": b64(solanaReceipt) } : {},
    );
  }
  const t2 = performance.now();
  const receipt = await finish(false);
  if (!onSolana) lap("settle", t2);
  if (!receipt.success) {
    const body402 = paymentRequired(c, `Settlement failed: ${receipt.errorReason ?? "unknown"}`, [reqs]);
    return Response.json(body402, {
      status: 402,
      headers: { ...noStore, "PAYMENT-REQUIRED": b64(body402), "PAYMENT-RESPONSE": b64(receipt) },
    });
  }
  // Upstreams return their own build names in `model`; answer with the name the caller asked for.
  try {
    const parsed = JSON.parse(answer);
    if (parsed && typeof parsed === "object" && "model" in parsed) {
      parsed.model = body.model;
      answer = JSON.stringify(parsed);
    }
  } catch {}
  return new Response(answer, {
    status: 200,
    headers: {
      ...noStore,
      "Content-Type": upstream.headers.get("content-type") ?? "application/json",
      "PAYMENT-RESPONSE": b64(receipt),
      "Server-Timing": timing.join(", "),
    },
  });
}

// Passes the model's SSE stream through, renaming `model` in each event, and settles once the
// model has finished, before forwarding [DONE].
function streamAnswer(
  upstream: Response,
  model: string,
  settle: (delivered: boolean) => Promise<Record<string, unknown>>,
  abandon: (state: string, reason: string | null, delivered?: boolean) => Promise<unknown>,
  timing: string,
  abort: () => void,
  idleTimeoutMs: number,
  headers: Record<string, string> = {},
) {
  const reader = upstream.body!.getReader();
  let idle: ReturnType<typeof setTimeout> | undefined;
  const quiet = () => clearTimeout(idle);
  // Restarted on every chunk: a long answer is fine, a model that stops sending is not.
  const watch = () => {
    quiet();
    idle = setTimeout(abort, idleTimeoutMs);
  };
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";
  let delivered = false; // at least one event with content reached the caller
  let errored = false; // the model reported an error inside the stream
  let closed = false; // settled, refused or marked; nothing left to record
  let gone = false; // the caller left; cancel() records the outcome
  const finish = async (state: "settle" | "upstream_failed" | "cancelled", reason?: string) => {
    if (closed) return null;
    closed = true;
    if (state === "settle") return settle(delivered);
    await abandon(state, reason ?? null, delivered);
    return null;
  };
  const rewrite = (line: string) => {
    const data = line.slice(5).trim();
    if (!data) return line;
    try {
      const event = JSON.parse(data);
      if (event && typeof event === "object") {
        if (event.error) errored = true;
        else delivered = true;
        if ("model" in event) event.model = model;
        return "data: " + JSON.stringify(event);
      }
    } catch {}
    return line;
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        for (;;) {
          watch();
          const { done, value } = await reader.read();
          quiet();
          if (gone) return;
          if (done) {
            if (pending) controller.enqueue(encoder.encode(pending));
            await finish("upstream_failed", "stream ended without [DONE]");
            if (!gone) controller.close();
            return;
          }
          pending += decoder.decode(value, { stream: true });
          let out = "";
          for (let i = pending.indexOf("\n"); i >= 0; i = pending.indexOf("\n")) {
            const line = pending.slice(0, i).replace(/\r$/, "");
            pending = pending.slice(i + 1);
            if (!line.startsWith("data:")) {
              out += line + "\n";
            } else if (line.slice(5).trim() === "[DONE]") {
              if (errored || !delivered) await finish("upstream_failed", errored ? "error in stream" : "empty stream");
              else out += `: x402-payment-response ${b64(await finish("settle"))}\n\n`;
              out += line + "\n";
            } else out += rewrite(line) + "\n";
          }
          if (gone) return;
          if (out) {
            controller.enqueue(encoder.encode(out));
            return;
          }
        }
      } catch (e) {
        quiet();
        if (gone) return;
        await finish("upstream_failed", e instanceof Error ? e.name : "stream error").catch(() => {});
        if (!gone) controller.error(e);
      }
    },
    async cancel(reason) {
      gone = true;
      quiet();
      await reader.cancel(reason).catch(() => {});
      // A caller who hangs up after receiving part of the answer still pays for it.
      if (delivered) await finish("settle").catch(() => {});
      else await finish("cancelled", "caller disconnected").catch(() => {});
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { ...noStore, ...headers, "Content-Type": "text/event-stream; charset=utf-8", "Server-Timing": timing },
  });
}
