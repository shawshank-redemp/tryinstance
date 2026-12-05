import { AiProviderKey } from '@instance/types';
import {
  AdapterExecuteParams,
  AdapterExecuteResult,
  AdapterTestParams,
  AiProviderAdapter,
} from './base';

// Custom endpoints are untrusted: a non-integer count would make the log insert fail, so treat it as missing.
const toTokenCount = (value: unknown): number | undefined =>
  Number.isInteger(value) && (value as number) >= 0 ? (value as number) : undefined;

export class OpenAiCompatibleAdapter implements AiProviderAdapter {
  constructor(
    public readonly providerKey: AiProviderKey,
    private readonly endpointUrl: string,
    private readonly extraHeaders: Record<string, string> = {}
  ) {}

  async testConnection(params: AdapterTestParams): Promise<{ success: boolean; latencyMs?: number; error?: string }> {
    const start = Date.now();
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), params.timeoutMs || 8000);

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${params.apiKey}`,
        ...this.extraHeaders,
      };

      if (params.organizationId) {
        headers['OpenAI-Organization'] = params.organizationId;
      }

      const response = await fetch(this.endpointUrl, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model: params.modelId,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 5,
        }),
      });

      clearTimeout(timeoutId);
      const latencyMs = Date.now() - start;

      if (!response.ok) {
        const errorBody = await response.text().catch(() => '');
        let message = `HTTP ${response.status}: ${response.statusText}`;
        try {
          const parsed = JSON.parse(errorBody);
          if (parsed?.error?.message) {
            message = parsed.error.message;
          }
        } catch {
          if (errorBody) message = errorBody.slice(0, 150);
        }
        return { success: false, latencyMs, error: message };
      }

      return { success: true, latencyMs };
    } catch (err: any) {
      const latencyMs = Date.now() - start;
      const isTimeout = err.name === 'AbortError' || err.message?.includes('aborted');
      return {
        success: false,
        latencyMs,
        error: isTimeout ? 'Connection timed out after 8 seconds' : err.message || 'Connection failed',
      };
    }
  }

  async executeCompletion(params: AdapterExecuteParams): Promise<AdapterExecuteResult> {
    const start = Date.now();
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), params.timeoutMs || 8000);

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${params.apiKey}`,
      ...this.extraHeaders,
    };

    if (params.organizationId) {
      headers['OpenAI-Organization'] = params.organizationId;
    }

    try {
      const response = await fetch(this.endpointUrl, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model: params.modelId,
          messages: params.messages,
          temperature: params.temperature ?? 0.7,
          max_tokens: params.maxTokens ?? 1024,
        }),
      });

      clearTimeout(timeoutId);
      const latencyMs = Date.now() - start;

      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        throw new Error(`[${this.providerKey}] HTTP ${response.status}: ${errText.slice(0, 200)}`);
      }

      const data = await response.json();
      const text = data?.choices?.[0]?.message?.content || '';
      const tokensUsed = data?.usage?.total_tokens;
      const inputTokens = toTokenCount(data?.usage?.prompt_tokens);
      const outputTokens = toTokenCount(data?.usage?.completion_tokens);

      return { text, latencyMs, tokensUsed, inputTokens, outputTokens };
    } catch (err: any) {
      clearTimeout(timeoutId);
      if (err.name === 'AbortError' || err.message?.includes('aborted')) {
        throw new Error(`[${this.providerKey}] Request timed out after ${params.timeoutMs || 8000}ms`);
      }
      throw err;
    }
  }
}
