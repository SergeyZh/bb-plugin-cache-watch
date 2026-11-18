import { z } from 'zod';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { setCatalogRates, type CatalogRates } from './cost';

// Public, community-maintained price list (USD per token). It is used only
// for models without a verified rate in cost.ts, so new models get a cost
// without a plugin release.
export const CATALOG_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const KEY = 'rate-catalog-v1';
const MAX_AGE_MS = 24 * 3_600_000;

const rateSchema = z.object({ input: z.number().nonnegative(), read: z.number().nonnegative(), output: z.number().nonnegative() });
const catalogSchema = z.object({
  openai: z.record(z.string(), rateSchema),
  anthropic: z.record(z.string(), rateSchema.extend({ long: rateSchema.extend({ threshold: z.number().int().positive() }).optional() })),
});
const storedSchema = z.object({ fetchedAt: z.number(), rates: catalogSchema });

const perMillion = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0
  ? Math.round(value * 1e12) / 1e6 : null;
function rate(entry: Record<string, unknown>, suffix = '') {
  const input = perMillion(entry[`input_cost_per_token${suffix}`]);
  const read = perMillion(entry[`cache_read_input_token_cost${suffix}`]);
  const output = perMillion(entry[`output_cost_per_token${suffix}`]);
  return input === null || read === null || output === null ? null : { input, read, output };
}

/** Standard-tier chat rates for OpenAI `gpt-*` and Anthropic `claude-*` models. */
export function parseCatalog(json: unknown): CatalogRates {
  const result: CatalogRates = { openai: {}, anthropic: {} };
  if (!json || typeof json !== 'object') return result;
  for (const [id, value] of Object.entries(json)) {
    if (!value || typeof value !== 'object') continue;
    const entry = value as Record<string, unknown>;
    if (entry.mode !== 'chat') continue;
    const short = rate(entry);
    if (!short) continue;
    if (entry.litellm_provider === 'openai' && /^gpt-[a-z0-9.-]+$/.test(id)) result.openai[id] = short;
    if (entry.litellm_provider === 'anthropic' && /^claude-[a-z0-9-]+$/.test(id)) {
      // A second standard card for long prompts, e.g. `input_cost_per_token_above_100k_tokens`.
      const threshold = Object.keys(entry).map(key => /^input_cost_per_token_above_(\d+)k_tokens$/.exec(key)?.[1])
        .filter((n): n is string => n !== undefined).map(Number).sort((a, b) => a - b)[0];
      const long = threshold === undefined ? null : rate(entry, `_above_${threshold}k_tokens`);
      result.anthropic[id] = long ? { ...short, long: { ...long, threshold: threshold! * 1000 } } : short;
    }
  }
  return result;
}

/** Loads the saved catalog and refreshes it daily; `onChange` runs when rates change. */
export async function createRateCatalog(bb: BbPluginApi, onChange: () => void) {
  let disposed = false;
  bb.onDispose(() => { disposed = true; });
  const saved = storedSchema.safeParse(await bb.storage.kv.get(KEY));
  let current = saved.success ? saved.data : null;
  if (current) setCatalogRates(current.rates);
  let running: Promise<void> | null = null;
  async function refresh() {
    const response = await fetch(CATALOG_URL, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`Price catalog download failed: HTTP ${response.status}.`);
    const rates = parseCatalog(await response.json());
    if (!Object.keys(rates.openai).length && !Object.keys(rates.anthropic).length) throw new Error('Price catalog has no usable rates.');
    if (disposed) return;
    const changed = JSON.stringify(rates) !== JSON.stringify(current?.rates);
    current = { fetchedAt: Date.now(), rates };
    await bb.storage.kv.set(KEY, current);
    if (!changed) return;
    setCatalogRates(rates);
    onChange();
  }
  function refreshIfStale() {
    if (current && Date.now() - current.fetchedAt < MAX_AGE_MS) return Promise.resolve();
    running ??= refresh().finally(() => { running = null; });
    return running;
  }
  bb.background.schedule('rate-catalog', '23 * * * *', refreshIfStale);
  // Do not delay plugin load on the network; the hourly schedule retries.
  void refreshIfStale().catch(() => {});
}
