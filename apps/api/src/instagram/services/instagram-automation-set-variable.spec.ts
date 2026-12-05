import { describe, it, expect, vi, beforeEach } from 'vitest';
import { InstagramAutomationRunnerService } from './instagram-automation-runner.service';

describe('InstagramAutomationRunnerService - ACTION_SET_VARIABLE placeholders', () => {
  let service: InstagramAutomationRunnerService;

  beforeEach(() => {
    const mockPrisma = {
      instagramUserProfile: {
        findUnique: vi.fn().mockResolvedValue({ id: 'prof_1', tags: [] }),
        update: vi.fn().mockResolvedValue({}),
      },
      conversation: { findFirst: vi.fn(), updateMany: vi.fn() },
      automation: { update: vi.fn() },
    };
    service = new InstagramAutomationRunnerService(
      mockPrisma as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
  });

  async function setVariable(value: string, context: Record<string, unknown> = {}) {
    const ctx: any = {
      messageText: 'I want the blue one',
      instagramUserId: 'ig_user_1',
      instagramAccountId: 'ig_acc_1',
      variables: {},
      ...context,
    };
    await service.resolveExecutableActionNodes(
      [
        {
          nodeId: 'n1',
          automationId: 'auto_1',
          type: 'ACTION_SET_VARIABLE',
          config: { variableName: 'answer', value },
          nextNodeIds: [],
        },
      ],
      ['n1'],
      ctx,
    );
    return ctx.variables.answer;
  }

  it('replaces {{commentText}} with the incoming text, like {{messageText}}', async () => {
    expect(await setVariable('{{commentText}}')).toBe('I want the blue one');
    expect(await setVariable('{{messageText}}')).toBe('I want the blue one');
  });

  it('replaces every {{commentText}} in the value and keeps the surrounding text', async () => {
    expect(await setVariable('Comment: {{commentText}} / again {{commentText}}')).toBe(
      'Comment: I want the blue one / again I want the blue one',
    );
  });

  it('still replaces {{messageText}} and {{username}}', async () => {
    const value = await setVariable('{{username}} said {{messageText}}', {
      profile: { username: 'ada' },
    });

    expect(value).toBe('ada said I want the blue one');
  });
});
