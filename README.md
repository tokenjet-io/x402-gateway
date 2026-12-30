# x402 Gateway

Accept USDC for OpenAI-compatible chat completions through [New API](https://github.com/QuantumNous/new-api). A client requests a quote, signs a payment locally, then repeats the request with a `PAYMENT-SIGNATURE` header. The gateway verifies and settles through an x402 v2 facilitator. Wallet private keys stay with the client.

This is the payment service extracted from TokenJet. It runs as a separate Bun process and shares New API's PostgreSQL database. It depends on New API's tables, quota accounting and model routing. Pointing it at an arbitrary OpenAI-compatible endpoint will not provide those dependencies.

| Payment path | Authorization | Settlement |
| --- | --- | --- |
| Base, `exact` | Fixed USDC price per request | After model success |
| Base, `upto` | Maximum based on input and output limits | Actual New API usage subject to the configured floor and maximum |
| Solana, `exact` | Prepay the quote less eligible wallet credit | Before generation. Unused funds become wallet credit in PostgreSQL |

## Run the tests

With Bun 1.3.3 or newer, run `bun test`. No package installation is required. The tests use simulated SQL and network responses, ephemeral signing keys and no real payments.

## Get a local quote

1. Copy `.env.example` to `.env`. Set `X402_ENABLED=true` and set `X402_PAY_TO` to your Base Sepolia recipient address. Keep the example network and fixed pricing for this test.
2. Run `bun start`. The service listens on loopback. Bun loads the local environment file automatically.
3. Request a quote without signing anything. The fixed-price EVM quote and model list work without a live database connection.

```sh
curl -sS http://127.0.0.1:4020/x402/v1/models
curl -i http://127.0.0.1:4020/x402/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"deepseek-v4.1-flash","messages":[{"role":"user","content":"hi"}]}'
```

Expect HTTP 402 and a base64 JSON `PAYMENT-REQUIRED` header. Review the network, token, recipient and atomic amount in `accepts`. This unsigned request stops before verification, generation or settlement.

## Connect New API

Use an isolated New API instance with PostgreSQL for integration testing. Back up the database before applying changes. Set `DATABASE_URL` to the same database New API uses and `GATEWAY_ORIGIN` to its internal HTTP origin without a path. Apply the two payment tables using a shell with the database variable exported.

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f schema.sql
```

The service creates the dedicated `x402_pool` user and token on first use. Provision quota for that user in New API before serving customers. Check compatibility with your New API schema, especially `public.users`, `tokens`, `logs`, `options` and `abilities`. The runtime reads those tables and writes users, tokens and the two payment tables. Use a dedicated database role with the required table and sequence permissions.

- Set `X402_PUBLIC_URL` to your public HTTPS origin. Configure TLS, rate limits and streaming on your reverse proxy. Keep the database and New API administration private.
- Set `X402_FACILITATOR_URL` to a service supporting the selected scheme and network. Configure `X402_FACILITATOR_AUTH` or, for CDP, `CDP_API_KEY_ID` and `CDP_API_KEY_SECRET` through your secret store. Keep all credentials out of Git.
- Choose the matching network, asset, recipient and facilitator together. The example defaults to Base Sepolia. USDC amounts use six decimals. `X402_PRICE=10000` specifies 0.01 USDC.
- For `X402_SCHEME=upto`, review `X402_CNY_PER_USDC`, `X402_MIN_CHARGE`, `X402_DEFAULT_QUOTE`, `X402_MAX_CHARGE` and the 500,000 quota units per CNY assumption. Check output limits in [x402-models.ts](x402-models.ts). It also lists the models whose requests get a default `max_tokens` when they set no limit; `GET /x402/v1/models` reports it as `default_max_tokens`. Use `X402_MODELS` to allow specific model IDs or `auto` for enabled per-token models in the default group.
- For Solana, set `X402_SOLANA_ENABLED=true` and `X402_SOLANA_PAY_TO`. Defaults use devnet. Match `X402_SOLANA_NETWORK` and `X402_SOLANA_ASSET` to the facilitator. The fee payer comes from its supported networks unless pinned with `X402_SOLANA_FEE_PAYER`.

## Solana quotes and recovery

Send the public wallet address in `X402-Payer` to include available credit in the quote. The signed payment proves ownership. The minimum charge still applies. Configure `X402_SOLANA_RPC_URL` on the server to include a finalized blockhash and last valid block height. The gateway shares this read for five seconds and retries once on transport or server errors. If unavailable, the client obtains a blockhash. Clients may also need RPC access to read mint information.

A confirmed Solana prepayment for a failed model request returns to the wallet's gateway credit. This credit is specific to the service and network. Back up the payment and credit tables together. For streams, read the final `x402-payment-response` SSE comment before `[DONE]` for settlement details.

Check `GET /x402/v1/payments/{id}` using the EVM authorization nonce, Permit2 nonce or Solana transaction signature. When settlement is uncertain, reconcile the transaction with the facilitator and ledger before authorizing a new payment. A new signature can authorize a second charge.

## License

[MIT](LICENSE) © TokenJet

## Container releases

Use Docker Compose 2.30+ with an existing network shared by New API and PostgreSQL. Set `GATEWAY_NETWORK` to its name. Store the application variables in a private `runtime.env` file next to `compose.yaml` using raw, unquoted values. Set the internal database and model service hosts to the Compose service names. The container listens on all interfaces inside its network and publishes only on host loopback port 4020. The health endpoint checks access to both payment tables and returns the release SHA.

For a manual installation, put the six runtime TypeScript files in `releases/<commit>`, point `current` at that directory and run `RELEASE_SHA=<commit> docker compose up -d --wait`. Install the schema first and check the unsigned quote before routing traffic. A container recreation interrupts streams that take longer than 80 seconds.

The upstream CI tests main and pull requests. Release tags in the form `v1.2.3` trigger tests followed by a deployment request through the production environment. The host runs a separately installed copy of [deploy/release.sh](deploy/release.sh) with an existing bare Git repository at `source.git`. It verifies the tag, commit and main branch ancestry, then installs only runtime files. Compose and the host script are reviewed and installed separately. The previous release is reactivated if startup checks fail. To roll back manually, submit the previous tag and full commit hash to the same script on standard input. No database migration runs during release. The script waits up to three minutes for running payments before it replaces the container. Add the word `now` after the commit hash to skip that wait.

On a stop signal the service finishes running calls for up to 80 seconds.
