// Check output limits against the models available on your New API instance.
// x402 quotes a request that sets no max_tokens from this limit, so it must not be too low:
// output past it would run beyond what the payment covers.
export const MAX_OUTPUT: Record<string, number> = {
  "gpt-6-luna": 128_000, "gpt-6-sol": 128_000, "gpt-6-astra": 128_000,
  "gpt-6.1-sol": 128_000, "gpt-6.1-terra": 128_000, "gpt-6.2-sol": 128_000, "gpt-6.2-astra": 128_000,
  "gpt-5.6-luna": 128_000, "gpt-5.6-sol": 128_000, "gpt-5.6-terra": 128_000,
  "claude-opus-4-6": 128_000, "claude-opus-4-7": 128_000, "claude-opus-4-8": 128_000,
  "claude-opus-5": 128_000, "claude-opus-5-5": 128_000,
  "claude-sonnet-4-6": 128_000, "claude-sonnet-5": 128_000, "claude-sonnet-5-5": 128_000,
  "claude-fable-5": 128_000, "claude-fable-5-1": 128_000, "claude-fable-5-2": 128_000,
  "claude-haiku-5-5": 128_000, "claude-haiku-4-5": 64_000,
  "glm-5.2": 128_000, "glm-5.3": 128_000, "glm-5.3-flash": 128_000, "glm-5.4": 128_000,
  "deepseek-v4-pro": 384_000, "deepseek-v4.1-flash": 384_000,
  "kimi-k3": 1_048_576, "kimi-k3.1-pro": 1_048_576,
};
