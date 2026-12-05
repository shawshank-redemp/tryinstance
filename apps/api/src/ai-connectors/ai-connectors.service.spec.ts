import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AiConnectorsService } from './ai-connectors.service';
import { PrismaService } from '../prisma/prisma.service';

// Minimal in-memory stand-in for the three AiExecutionLog queries getTelemetry runs.
function fakeExecutionLogs(rows: any[]) {
  const match = (where: any) =>
    rows.filter(
      (r) =>
        (where.companyId === undefined || r.companyId === where.companyId) &&
        (!where.OR || where.OR.some((c: any) => Object.entries(c).every(([k, v]) => r[k] === v))),
    );
  const summarize = (set: any[], fields: any) => ({
    _count: { _all: set.length },
    _sum: Object.fromEntries(
      Object.keys(fields).map((f) => {
        const values = set.map((r) => r[f]).filter((v) => v !== null);
        return [f, values.length ? values.reduce((a, b) => a + b, 0) : null];
      }),
    ),
  });

  return {
    aggregate: vi.fn(async ({ where, _sum }: any) => summarize(match(where), _sum)),
    groupBy: vi.fn(async ({ where, _sum }: any) => {
      const groups = new Map<string, any[]>();
      for (const r of match(where)) {
        const key = `${r.providerKey}|${r.status}`;
        groups.set(key, [...(groups.get(key) || []), r]);
      }
      return Array.from(groups.values()).map((set) => ({
        providerKey: set[0].providerKey,
        status: set[0].status,
        ...summarize(set, _sum),
      }));
    }),
    findMany: vi.fn(async ({ where, take }: any) =>
      match(where)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(0, take),
    ),
  };
}

function logRow(i: number, overrides: Record<string, any> = {}) {
  return {
    id: `log_${i}`,
    companyId: 'company_1',
    conversationId: null,
    providerKey: 'groq',
    modelId: 'model',
    inputTokens: 10,
    outputTokens: 5,
    latencyMs: 100,
    estimatedCost: 0.001,
    wasFallback: false,
    fallbackFromProvider: null,
    status: 'SUCCESS',
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
    ...overrides,
  };
}

const serviceFor = (aiExecutionLog: any) =>
  new AiConnectorsService({ aiExecutionLog } as unknown as PrismaService);

describe('AiConnectorsService.getTelemetry', () => {
  it('aggregates every log of the company, not only the latest 100', async () => {
    const rows = [
      // Oldest 50 rows: invisible to a latest-100 query.
      ...Array.from({ length: 40 }, (_, i) => logRow(i, { providerKey: 'openai', latencyMs: 400 })),
      ...Array.from({ length: 10 }, (_, i) =>
        logRow(40 + i, { providerKey: 'openai', status: 'FAILED', latencyMs: 900, inputTokens: null, outputTokens: null, estimatedCost: null }),
      ),
      ...Array.from({ length: 200 }, (_, i) => logRow(50 + i)),
      ...Array.from({ length: 20 }, (_, i) => logRow(1000 + i, { companyId: 'company_2', status: 'FAILED', inputTokens: 99999 })),
    ];
    const logs = fakeExecutionLogs(rows);

    const result = await serviceFor(logs).getTelemetry('company_1');

    expect(result).toMatchObject({
      totalRequests: 250,
      totalInboundTokens: 2400,
      totalOutboundTokens: 1200,
      totalEstimatedCost: 0.24,
      averageLatencyMs: 180, // (40*400 + 10*900 + 200*100) / 250
    });
    expect(result.providerStats).toHaveLength(2);
    expect(result.providerStats).toEqual(
      expect.arrayContaining([
        { providerKey: 'openai', totalRequests: 50, errorRate: 20, averageLatencyMs: 500, estimatedCost: 0.04 },
        { providerKey: 'groq', totalRequests: 200, errorRate: 0, averageLatencyMs: 100, estimatedCost: 0.2 },
      ]),
    );
    expect(result.recentFailovers.map((f) => f.id)).toEqual(
      Array.from({ length: 10 }, (_, i) => `log_${49 - i}`),
    );
  });

  it('scopes all queries to the company and limits only recentFailovers', async () => {
    const logs = fakeExecutionLogs([]);

    await serviceFor(logs).getTelemetry('company_1');

    expect(logs.aggregate).toHaveBeenCalledWith({
      where: { companyId: 'company_1' },
      _sum: { inputTokens: true, outputTokens: true, estimatedCost: true, latencyMs: true },
      _count: { _all: true },
    });
    expect(logs.groupBy).toHaveBeenCalledWith({
      by: ['providerKey', 'status'],
      where: { companyId: 'company_1' },
      _sum: { estimatedCost: true, latencyMs: true },
      _count: { _all: true },
      orderBy: { providerKey: 'asc' },
    });
    expect(logs.findMany).toHaveBeenCalledTimes(1);
    expect(logs.findMany).toHaveBeenCalledWith({
      where: { companyId: 'company_1', OR: [{ wasFallback: true }, { status: 'FAILED' }] },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });
  });

  it('returns zeros for a company with no logs', async () => {
    const result = await serviceFor(fakeExecutionLogs([])).getTelemetry('company_1');

    expect(result).toEqual({
      totalInboundTokens: 0,
      totalOutboundTokens: 0,
      totalEstimatedCost: 0,
      totalRequests: 0,
      averageLatencyMs: 0,
      providerStats: [],
      recentFailovers: [],
    });
  });

  it('maps fallback and failed records into the existing recentFailovers shape', async () => {
    const rows = [
      logRow(1),
      logRow(2, { wasFallback: true, fallbackFromProvider: 'openai', conversationId: 'conv_1' }),
      logRow(3, { providerKey: 'openai', status: 'FAILED' }),
    ];

    const result = await serviceFor(fakeExecutionLogs(rows)).getTelemetry('company_1');

    expect(result.recentFailovers).toEqual([
      { id: 'log_3', conversationId: undefined, fromProvider: 'openai', toProvider: 'OUTAGE_FALLBACK', toModel: 'model', timestamp: '2026-01-01T00:00:03.000Z' },
      { id: 'log_2', conversationId: 'conv_1', fromProvider: 'openai', toProvider: 'groq', toModel: 'model', timestamp: '2026-01-01T00:00:02.000Z' },
    ]);
  });
});

describe('AiConnectorsService.dispatchCompletion token logging', () => {
  let create: any;
  let service: AiConnectorsService;

  beforeEach(() => {
    vi.stubEnv('GROQ_API_KEY', 'system_key');
    create = vi.fn().mockResolvedValue({});
    service = new AiConnectorsService({
      companyAiConnector: { findMany: vi.fn().mockResolvedValue([]) },
      salesPrompt: { findUnique: vi.fn().mockResolvedValue(null) },
      aiExecutionLog: { create },
    } as unknown as PrismaService);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  // 40 input chars estimate to 10 tokens, 20 output chars to 5.
  it.each([
    ['actual usage', { prompt_tokens: 321, completion_tokens: 123 }, 321, 123],
    ['zero usage', { prompt_tokens: 0, completion_tokens: 0 }, 0, 0],
    ['missing usage', undefined, 10, 5],
    ['input only', { prompt_tokens: 321 }, 321, 5],
    ['output only', { completion_tokens: 123 }, 10, 123],
  ])('logs %s', async (_name, usage, inputTokens, outputTokens) => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ choices: [{ message: { content: 'b'.repeat(20) } }], usage }),
      }),
    );

    await service.dispatchCompletion('company_1', { messages: [{ role: 'user', content: 'a'.repeat(40) }] });

    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].data).toMatchObject({ companyId: 'company_1', inputTokens, outputTokens });
  });
});
