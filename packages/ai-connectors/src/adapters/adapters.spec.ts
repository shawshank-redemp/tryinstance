import { describe, it, expect, afterEach, vi } from 'vitest';
import { getProviderAdapter, normalizeChatCompletionsUrl } from './index';
import { AnthropicAdapter } from './anthropic.adapter';
import { OpenAiCompatibleAdapter } from './openai-compatible.adapter';

describe('ai-connectors adapters & SSRF guard', () => {
  const origEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...origEnv };
  });

  it('normalizes chat/completions suffix', () => {
    expect(normalizeChatCompletionsUrl('https://api.example.com/v1/')).toBe(
      'https://api.example.com/v1/chat/completions',
    );
    expect(normalizeChatCompletionsUrl('https://api.example.com/v1/chat/completions')).toBe(
      'https://api.example.com/v1/chat/completions',
    );
  });

  it('blocks private/localhost URLs in production', () => {
    process.env.NODE_ENV = 'production';
    expect(() => normalizeChatCompletionsUrl('http://localhost:8080/v1')).toThrow(/not permitted/);
    expect(() => normalizeChatCompletionsUrl('http://127.0.0.1:8080/v1')).toThrow(/not permitted/);
    expect(() => normalizeChatCompletionsUrl('http://10.0.0.5/v1')).toThrow(/not permitted/);
    expect(() => normalizeChatCompletionsUrl('http://192.168.1.1/v1')).toThrow(/not permitted/);
    expect(() => normalizeChatCompletionsUrl('http://169.254.169.254/latest')).toThrow(/not permitted/);
    expect(() => normalizeChatCompletionsUrl('http://ollama.internal/v1')).toThrow(/not permitted/);
  });

  it('selects correct adapter by provider key and requires baseUrl for custom', () => {
    expect(getProviderAdapter('anthropic')).toBeInstanceOf(AnthropicAdapter);
    expect(getProviderAdapter('groq')).toBeInstanceOf(OpenAiCompatibleAdapter);
    expect(() => getProviderAdapter('custom')).toThrow(/requires a valid baseUrl/);
    expect(() => getProviderAdapter('nonexistent' as any)).toThrow(/Unsupported AI provider key/);
  });
});

describe('OpenAiCompatibleAdapter.executeCompletion token usage', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function run(usage?: Record<string, unknown>) {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ choices: [{ message: { content: 'hi' } }], usage }),
      }),
    );
    return new OpenAiCompatibleAdapter('groq', 'https://api.example.com/v1/chat/completions').executeCompletion({
      apiKey: 'key',
      modelId: 'model',
      messages: [{ role: 'user', content: 'hello' }],
    });
  }

  it('returns provider usage and keeps tokensUsed as total_tokens', async () => {
    const result = await run({ prompt_tokens: 120, completion_tokens: 30, total_tokens: 155 });

    expect(result).toEqual({
      text: 'hi',
      latencyMs: expect.any(Number),
      tokensUsed: 155,
      inputTokens: 120,
      outputTokens: 30,
    });
  });

  it('preserves zero counts', async () => {
    const result = await run({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });

    expect(result).toMatchObject({ tokensUsed: 0, inputTokens: 0, outputTokens: 0 });
  });

  it('leaves counts undefined when usage is omitted', async () => {
    const result = await run();

    expect(result.tokensUsed).toBeUndefined();
    expect(result.inputTokens).toBeUndefined();
    expect(result.outputTokens).toBeUndefined();
  });

  it('keeps the valid side of partial usage', async () => {
    expect(await run({ prompt_tokens: 42 })).toMatchObject({ inputTokens: 42, outputTokens: undefined });
    expect(await run({ completion_tokens: 7 })).toMatchObject({ inputTokens: undefined, outputTokens: 7 });
  });

  it('treats non-integer or negative counts as missing', async () => {
    const result = await run({ prompt_tokens: '12', completion_tokens: -1 });

    expect(result.inputTokens).toBeUndefined();
    expect(result.outputTokens).toBeUndefined();
  });
});
