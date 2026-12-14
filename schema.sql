CREATE SCHEMA IF NOT EXISTS tokenjet;
-- x402 pay-per-request calls (x402.ts): one row per signed payment authorization.
CREATE TABLE IF NOT EXISTS tokenjet.x402_payments (
  id bigserial PRIMARY KEY, nonce text UNIQUE NOT NULL, network text NOT NULL, payer text NOT NULL,
  amount text NOT NULL, model text NOT NULL, state text NOT NULL, tx text, reason text,
  created_at bigint NOT NULL, updated_at bigint
);
ALTER TABLE tokenjet.x402_payments ADD COLUMN IF NOT EXISTS delivered boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS x402_payments_payer ON tokenjet.x402_payments(payer);
ALTER TABLE tokenjet.x402_payments ADD COLUMN IF NOT EXISTS charged text;
-- Solana x402 (prepaid): credit_used is what the request drew from the wallet's credit, credited
-- what it put back (unused part of the maximum, or all of it when the request failed).
ALTER TABLE tokenjet.x402_payments ADD COLUMN IF NOT EXISTS credit_used text;
ALTER TABLE tokenjet.x402_payments ADD COLUMN IF NOT EXISTS credited text;
CREATE INDEX IF NOT EXISTS x402_payments_tx ON tokenjet.x402_payments(tx);
-- Credit per paying wallet, atomic USDC (6 decimals). Payer is the base58 address as signed.
CREATE TABLE IF NOT EXISTS tokenjet.x402_credits (
  network text NOT NULL, payer text NOT NULL, balance bigint NOT NULL CHECK (balance >= 0),
  updated_at bigint NOT NULL, PRIMARY KEY (network, payer)
);
