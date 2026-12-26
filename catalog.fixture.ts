// The model catalog both test files answer with: x402.ts caches it for a minute across them.
const ratios: Record<string, [model: number, completion: number]> = {
  "deepseek-v4.1-flash": [0.4, 4], "pricey-x": [15, 5],
  "claude-opus-5-6": [2, 5], "claude-sonnet-5-6": [1, 5], "deepseek-v4.1-flash-1214": [0.075, 4],
  "gpt-6.3-astra": [1, 6], "kimi-k3.2-flash": [0.5, 4],
  "qwen3.8-flash": [0.1, 4], "qwen3.8-max": [1.5, 3], "qwen4-35b-a3b": [0.05, 6], "qwen4-max": [1.2, 4],
};
const pick = (i: 0 | 1) => JSON.stringify(Object.fromEntries(Object.entries(ratios).map(([id, r]) => [id, r[i]])));
export const perTokenModels = Object.keys(ratios).sort((a, b) => a.localeCompare(b));
export const ratioOf = (id: string) => ratios[id];
export const optionRows = [
  { key: "ModelRatio", value: pick(0) },
  { key: "CompletionRatio", value: pick(1) },
  { key: "GroupRatio", value: JSON.stringify({ default: 1 }) },
  { key: "ModelPrice", value: JSON.stringify({ "gpt-image-2": 0.03 }) },
];
export const abilityRows = [...perTokenModels, "gpt-image-2"].map((model) => ({ model }));
