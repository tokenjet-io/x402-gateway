import { createPrivateKey, randomBytes, sign, type KeyObject } from "node:crypto";

// Bearer JWT for Coinbase Developer Platform REST calls (used for the CDP x402 facilitator).
// Mirrors generateJwt in @coinbase/cdp-sdk (auth/utils/jwt): claims sub/iss/uris/iat/nbf/exp,
// header alg/kid/typ/nonce, valid 120 s. CDP keys are either Ed25519 (base64 of seed + public
// key, 64 bytes) or ECDSA P-256 (PKCS#8 PEM). Each JWT is bound to one method, host and path.

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");
const keys = new Map<string, { key: KeyObject; alg: "EdDSA" | "ES256" }>();

function loadKey(secret: string) {
  const cached = keys.get(secret);
  if (cached) return cached;
  // .env files cannot hold a multi-line PEM; accept it with literal \n escapes.
  const pem = secret.replace(/\\n/g, "\n").trim();
  let loaded: { key: KeyObject; alg: "EdDSA" | "ES256" };
  if (pem.startsWith("-----BEGIN")) {
    loaded = { key: createPrivateKey(pem), alg: "ES256" };
  } else {
    const raw = Buffer.from(pem, "base64");
    if (raw.length !== 64) throw Error("CDP API key secret must be a PEM EC key or a base64 Ed25519 key");
    loaded = {
      key: createPrivateKey({
        key: { kty: "OKP", crv: "Ed25519", d: b64url(raw.subarray(0, 32)), x: b64url(raw.subarray(32)) },
        format: "jwk",
      }),
      alg: "EdDSA",
    };
  }
  keys.set(secret, loaded);
  return loaded;
}

export function cdpJwt(keyId: string, secret: string, method: string, url: string, now = Math.floor(Date.now() / 1000)) {
  const { key, alg } = loadKey(secret);
  const u = new URL(url);
  const header = { alg, kid: keyId, typ: "JWT", nonce: randomBytes(16).toString("hex") };
  const claims = { sub: keyId, iss: "cdp", uris: [`${method} ${u.host}${u.pathname}`], iat: now, nbf: now, exp: now + 120 };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const signature =
    alg === "EdDSA"
      ? sign(null, Buffer.from(input), key)
      : sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" });
  return `${input}.${b64url(signature)}`;
}
