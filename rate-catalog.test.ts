import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { CATALOG_NOTE, estimateTurnCost, priceClaudeTokens, priceTokens, setCatalogRates } from './cost';
import { createRateCatalog, parseCatalog } from './rate-catalog';

const sample = {
  sample_spec: { mode: 'one of: chat, embedding' },
  'gpt-7-nova': { litellm_provider: 'openai', mode: 'chat', input_cost_per_token: 3e-6, cache_read_input_token_cost: 3e-7, output_cost_per_token: 1.5e-5,
    input_cost_per_token_above_272k_tokens: 6e-6, input_cost_per_token_priority: 6e-6 },
  // Bundled rates win over the catalog.
  'gpt-6.1-sol': { litellm_provider: 'openai', mode: 'chat', input_cost_per_token: 9e-6, cache_read_input_token_cost: 9e-7, output_cost_per_token: 9e-5 },
  'openai/gpt-7-nova': { litellm_provider: 'openrouter', mode: 'chat', input_cost_per_token: 1, cache_read_input_token_cost: 1, output_cost_per_token: 1 },
  'gpt-7-embed': { litellm_provider: 'openai', mode: 'embedding', input_cost_per_token: 1e-7, cache_read_input_token_cost: 0, output_cost_per_token: 0 },
  'gpt-7-nocache': { litellm_provider: 'openai', mode: 'chat', input_cost_per_token: 1e-6, output_cost_per_token: 1e-5 },
  'claude-opus-6': { litellm_provider: 'anthropic', mode: 'chat', input_cost_per_token: 3e-6, cache_read_input_token_cost: 1.5e-7, output_cost_per_token: 1.5e-5 },
  'claude-haiku-6': { litellm_provider: 'anthropic', mode: 'chat', input_cost_per_token: 1e-7, cache_read_input_token_cost: 1e-8, output_cost_per_token: 5e-7,
    input_cost_per_token_above_100k_tokens: 5e-7, cache_read_input_token_cost_above_100k_tokens: 5e-8, output_cost_per_token_above_100k_tokens: 2.5e-6,
    input_cost_per_token_above_100k_tokens_batches: 2.5e-7 },
};
const rates = parseCatalog(sample);
afterEach(() => setCatalogRates({ openai: {}, anthropic: {} }));

describe('price catalog', () => {
  it('keeps standard-tier chat rates for OpenAI and Anthropic models only', () => {
    expect(rates.openai).toEqual({ 'gpt-7-nova': { input: 3, read: 0.3, output: 15 }, 'gpt-6.1-sol': { input: 9, read: 0.9, output: 90 } });
    expect(rates.anthropic).toEqual({
      'claude-opus-6': { input: 3, read: 0.15, output: 15 },
      'claude-haiku-6': { input: 0.1, read: 0.01, output: 0.5, long: { threshold: 100_000, input: 0.5, read: 0.05, output: 2.5 } },
    });
    expect(parseCatalog(null)).toEqual({ openai: {}, anthropic: {} });
  });

  it('prices models without a bundled rate and keeps bundled rates first', () => {
    expect(priceTokens('gpt-7-nova', 1e6, 0, 0, 0)).toBeNull();
    setCatalogRates(rates);
    expect(priceTokens('gpt-7-nova', 1e6, 800000, 100000, 0)?.minUsd).toBeCloseTo(0.6 + 0.24 + 1.5);
    expect(priceTokens('gpt-6.1-sol', 1e6, 800000, 100000, 0)?.minUsd).toBeCloseTo(0.4 + 0.08 + 1);
    expect(priceClaudeTokens('claude-opus-6-20270101', 0, 1e6, 0, 0)?.minUsd).toBeCloseTo(0.15);
    expect(priceClaudeTokens('claude-haiku-6', 0, 200_000, 0, 0, null, true)?.minUsd).toBeCloseTo(0.01);
    expect(priceClaudeTokens('claude-haiku-6', 0, 50_000, 0, 0, null, true)?.minUsd).toBeCloseTo(0.0005);
  });

  it('marks catalog-priced turns in the note', () => {
    setCatalogRates(rates);
    const rows = (model: string) => [
      { seq: 2, type: 'client/turn/requested', data: { requestId: 'r2', execution: { model } } },
      { seq: 3, type: 'turn/started', scope: { kind: 'turn', turnId: 't' } },
      { seq: 4, type: 'thread/tokenUsage/updated', scope: { kind: 'turn', turnId: 't' }, data: { providerThreadId: 's', tokenUsage: {
        total: { inputTokens: 100, cachedInputTokens: 50, outputTokens: 10, cacheWriteInputTokens: 0 },
        last: { inputTokens: 100, cachedInputTokens: 50, outputTokens: 10, cacheWriteInputTokens: 0 } } } },
    ] as unknown as Parameters<typeof estimateTurnCost>[1];
    expect(estimateTurnCost('codex', rows('gpt-7-nova')).note).toContain(CATALOG_NOTE);
    expect(estimateTurnCost('codex', rows('gpt-6.2-sol')).note).not.toContain(CATALOG_NOTE);
  });
});

describe('catalog refresh', () => {
  const hosts: ReturnType<typeof createFakePluginHost>[] = [];
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-18T12:00:00Z')); });
  afterEach(async () => { for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose(); vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('downloads daily, saves rates and reports changes only', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify(sample)));
    vi.stubGlobal('fetch', fetch);
    const host = createFakePluginHost({ pluginId: 'cache-watch' });
    hosts.push(host);
    const onChange = vi.fn();
    await createRateCatalog(host.bb, onChange);
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(priceTokens('gpt-7-nova', 1e6, 0, 0, 0)?.minUsd).toBeCloseTo(3);
    await host.harness.behavior.runSchedule('rate-catalog');
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 25 * 3_600_000);
    await host.harness.behavior.runSchedule('rate-catalog');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('uses saved rates offline and keeps them when the download fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    const host = createFakePluginHost({ pluginId: 'cache-watch' });
    hosts.push(host);
    await host.bb.storage.kv.set('rate-catalog-v1', { fetchedAt: 0, rates });
    await createRateCatalog(host.bb, () => {});
    expect(priceTokens('gpt-7-nova', 1e6, 0, 0, 0)?.minUsd).toBeCloseTo(3);
    await expect(host.harness.behavior.runSchedule('rate-catalog')).rejects.toThrow('offline');
    expect(priceTokens('gpt-7-nova', 1e6, 0, 0, 0)?.minUsd).toBeCloseTo(3);
  });
});
