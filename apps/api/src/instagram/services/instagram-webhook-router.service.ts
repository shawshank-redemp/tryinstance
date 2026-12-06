import { Injectable, Logger, Optional, Inject, forwardRef } from '@nestjs/common';
import crypto from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { InstagramCommentsService } from './instagram-comments.service';
import { InstagramAutomationRunnerService } from './instagram-automation-runner.service';
import { InstagramAiAgentService } from './instagram-ai-agent.service';
import { WebhooksService } from '../../webhooks/webhooks.service';

function getGraphApiBase(token: string): string {
  if (token && (token.startsWith('IGAA') || token.startsWith('IGQ') || token.startsWith('AQ'))) {
    return 'https://graph.instagram.com/v24.0';
  }
  return 'https://graph.facebook.com/v24.0';
}

@Injectable()
export class InstagramWebhookRouterService {
  private readonly logger = new Logger(InstagramWebhookRouterService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly redisService?: RedisService,
    @Optional() private readonly commentsService?: InstagramCommentsService,
    @Optional() @Inject(forwardRef(() => InstagramAutomationRunnerService)) private readonly runnerService?: InstagramAutomationRunnerService,
    @Optional() @Inject(forwardRef(() => InstagramAiAgentService)) private readonly aiAgentService?: InstagramAiAgentService,
    @Optional() private readonly webhooksService?: WebhooksService,
  ) { }

  verifyWebhookSignature(rawBody: string | Buffer, signature: string): boolean {
    const candidateSecrets = [
      process.env.INSTAGRAM_APP_SECRET,
      process.env.META_APP_SECRET,
    ].filter(Boolean) as string[];

    if (candidateSecrets.length === 0 || !signature) return false;

    const expectedSignature = signature.replace('sha256=', '');

    for (const secret of candidateSecrets) {
      try {
        const hmac = crypto.createHmac('sha256', secret);
        hmac.update(rawBody);
        const calculatedSignature = hmac.digest('hex');

        if (
          crypto.timingSafeEqual(
            Buffer.from(expectedSignature, 'hex'),
            Buffer.from(calculatedSignature, 'hex'),
          )
        ) {
          return true;
        }
      } catch {
        // Continue checking next candidate secret
      }
    }

    return false;
  }

  async processWebhookEvent(body: any) {
    if (body.object !== 'instagram' || !Array.isArray(body.entry)) {
      return;
    }

    for (const entry of body.entry) {
      // 1. Direct Messaging events
      if (entry.messaging) {
        for (const messagingEvent of entry.messaging) {
          await this.processMessagingEvent(messagingEvent);
        }
      }

      // 2. Comments & Post changes (including Instagram Live comments)
      if (entry.changes && Array.isArray(entry.changes)) {
        for (const change of entry.changes) {
          if (change.field === 'comments' && change.value) {
            if (this.commentsService) await this.commentsService.processCommentEvent(entry.id, change.value, false);
          } else if (change.field === 'live_comments' && change.value) {
            if (this.commentsService) await this.commentsService.processCommentEvent(entry.id, change.value, true);
          }
        }
      }
    }
  }

  async processMessagingEvent(messagingEvent: any) {
    const senderId = messagingEvent.sender?.id;
    const recipientId = messagingEvent.recipient?.id;
    const message = messagingEvent.message;
    const postback = messagingEvent.postback;

    const isStoryMention = Array.isArray(message?.attachments) &&
      message.attachments.some((att: any) => att.type === 'story_mention');
    const isStoryReply = Boolean(message?.reply_to?.story);

    if (message?.is_echo) {
      await this.processEchoMessagingEvent(messagingEvent);
      return;
    }

    const messageContent = message?.text || message?.quick_reply?.payload || postback?.title || postback?.payload || (isStoryMention ? '[Story Mention]' : '');
    const messageMid =
      message?.mid ||
      postback?.mid ||
      (postback
        ? `pb_${senderId}_${messagingEvent.timestamp || ''}_${postback.payload || postback.title || ''}`
        : `msg_${senderId}_${messagingEvent.timestamp || ''}_${(messageContent || '').substring(0, 32)}`);

    if (!messageContent && !isStoryMention) {
      return;
    }

    // Webhook Deduplication Guard (Redis Idempotency)
    if (this.redisService) {
      const isReserved = await this.redisService.reserveWebhookEvent(`msg:${messageMid}`);
      if (!isReserved) {
        this.logger.log(`[WebhookDeduplicationGuard] Dropping duplicate messaging webhook event ${messageMid}`);
        return;
      }
    }

    const instagramAccount = await this.prisma.instagramAccount.findFirst({
      where: {
        OR: [
          { instagramUserId: recipientId },
          { webhookUserId: recipientId },
        ],
      },
    });

    if (!instagramAccount) return;
    // Webhook Deduplication Guard (Redis Idempotency)
    if (this.redisService) {
      const isReserved = await this.redisService.reserveWebhookEvent(`echo:${messageMid}`);
      if (!isReserved) {
        this.logger.log(
          `[WebhookDeduplicationGuard] Dropping duplicate echo webhook event ${messageMid}`,
        );
        return;
      }
    }

    let conversation = await this.prisma.conversation.findFirst({
      where: {
        instagramAccountId: instagramAccount.id,
        participantId: senderId,
      },
    });

    const now = new Date();

    if (!conversation) {
      let isAiActive = false;
      if (instagramAccount.companyId) {
        try {
          const salesPromptRecord = await this.prisma.salesPrompt.findUnique({
            where: { companyId: instagramAccount.companyId },
            select: { salesPrompt: true },
          });
          if (salesPromptRecord?.salesPrompt) {
            const parsed = typeof salesPromptRecord.salesPrompt === 'string'
              ? JSON.parse(salesPromptRecord.salesPrompt)
              : salesPromptRecord.salesPrompt;
            isAiActive = parsed?.autoAiForNewLeads === true;
          }
        } catch {
          isAiActive = false;
        }
      }

      conversation = await this.prisma.conversation.create({
        data: {
          instagramAccountId: instagramAccount.id,
          participantId: senderId,
          participantUsername: messagingEvent.sender?.username || null,
          lastMessageAt: now,
          isAiActive,
        },
      });
    } else {
      await this.prisma.conversation.update({
        where: { id: conversation.id },
        data: {
          lastMessageAt: now,
          archivedAt: null,
          participantUsername: conversation.participantUsername || messagingEvent.sender?.username || undefined,
        },
      });
    }

    const messageType = isStoryMention ? 'STORY_MENTION' : (isStoryReply ? 'STORY_REPLY' : (postback ? 'POSTBACK' : 'TEXT'));

    let createdInbound: any = null;
    try {
      createdInbound = await this.prisma.message.create({
        data: {
          conversationId: conversation.id,
          instagramMsgId: messageMid,
          content: messageContent,
          direction: 'INBOUND',
          messageType,
          sentAt: now,
        },
      });
    } catch (err: any) {
      if (err?.code === 'P2002') {
        this.logger.debug(`Message ${messageMid} already recorded, skipping automation trigger`);
        return;
      }
      throw err;
    }

    if (instagramAccount.companyId && this.webhooksService && createdInbound) {
      this.webhooksService.dispatch(instagramAccount.companyId, 'message.received', {
        messageId: createdInbound.id,
        conversationId: conversation.id,
        instagramAccountId: instagramAccount.id,
        senderId,
        senderUsername: conversation.participantUsername || messagingEvent.sender?.username || null,
        messageType,
        content: messageContent,
        sentAt: now.toISOString(),
      });
    }

    if (instagramAccount.companyId && this.redisService && createdInbound) {
      this.redisService.publishChatEvent(instagramAccount.companyId, {
        type: 'NEW_MESSAGE',
        conversationId: conversation.id,
        assignedToUserId: conversation.assignedToUserId || null,
        message: createdInbound,
        conversation: {
          id: conversation.id,
          lastMessageAt: now.toISOString(),
          participantUsername: conversation.participantUsername || messagingEvent.sender?.username || null,
          lastMessage: createdInbound,
          isUnread: true,
          archivedAt: null,
          assignedToUserId: conversation.assignedToUserId || null,
        },
      }).catch(() => { });
    }

    // Immediately ensure an InstagramUserProfile exists so the lead appears in CRM with status "New"
    try {
      const profile = await this.prisma.instagramUserProfile.upsert({
        where: {
          instagramAccountId_instagramUserId: {
            instagramAccountId: instagramAccount.id,
            instagramUserId: senderId,
          },
        },
        create: {
          instagramAccountId: instagramAccount.id,
          instagramUserId: senderId,
          username: messagingEvent.sender?.username || conversation.participantUsername || null,
          status: 'New',
          firstInteractionType: (isStoryMention || isStoryReply) ? 'STORY' : 'DM',
          firstInteractionAt: now,
          lastProfileFetchAt: now,
        },
        update: {
          lastProfileFetchAt: now,
        },
      });

      // Enqueue background enrichment if basic info is missing
      if (!profile.fullName && !profile.profilePictureUrl) {
        await this.prisma.backgroundJob.create({
          data: {
            jobType: 'FETCH_PROFILE',
            instagramAccountId: instagramAccount.id,
            payload: {
              instagramAccountId: instagramAccount.id,
              userId: senderId,
              interactionType: (isStoryMention || isStoryReply) ? 'STORY' : 'DM',
            },
            status: 'PENDING',
            priority: 10,
          },
        });
      }
    } catch (profileErr: any) {
      this.logger.warn(`Failed to upsert InstagramUserProfile for ${senderId}: ${profileErr.message}`);
    }

    let storyMediaUrl: string | undefined = undefined;
    if (isStoryMention && Array.isArray(message?.attachments)) {
      const mentionAttachment = message.attachments.find((att: any) => att.type === 'story_mention');
      storyMediaUrl = mentionAttachment?.payload?.url;
    }

    if (isStoryMention) {
      try {
        await this.prisma.storyMention.create({
          data: {
            instagramAccountId: instagramAccount.id,
            instagramUserId: senderId,
            username: messagingEvent.sender?.username || conversation.participantUsername || null,
            followerCount: null,
            mediaUrl: storyMediaUrl || null,
            storyExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
            repostStatus: 'PENDING',
          },
        });
        this.logger.log(`[UGC] Recorded new Story Mention from user ${senderId} on account ${instagramAccount.id}`);
      } catch (smErr: any) {
        this.logger.warn(`Failed to record StoryMention: ${smErr.message}`);
      }
    }

    // Inbound Lead Reply: Cancel any pending follow-ups for this conversation
    try {
      await this.prisma.pendingFollowUp.updateMany({
        where: {
          conversationId: conversation.id,
          status: 'PENDING',
        },
        data: {
          status: 'CANCELLED',
        },
      });
    } catch (cancelErr: any) {
      this.logger.warn(`Failed to cancel pending follow-ups for conversation ${conversation.id}: ${cancelErr.message}`);
    }

    // Contact info scanning on inbound message (email/phone extraction)
    if (this.aiAgentService) await this.aiAgentService.extractContactInfoFromText(
      instagramAccount.id,
      senderId,
      messagingEvent.sender?.username || conversation.participantUsername,
      messageContent,
    );

    // Human Takeover / Collision Prevention: Check if automations and AI are paused
    const refreshedConv = await this.prisma.conversation.findUnique({
      where: { id: conversation.id },
      select: { isAiActive: true, aiAgentConfig: true, automationPausedUntil: true },
    });

    const isAutomationPaused = Boolean(
      refreshedConv?.automationPausedUntil && refreshedConv.automationPausedUntil.getTime() > now.getTime()
    );

    if (isAutomationPaused) {
      this.logger.log(
        `[HumanTakeover] Bot automations and AI are paused for conversation ${conversation.id} until ${refreshedConv?.automationPausedUntil?.toISOString()} (human operator in custody). Skipping bot flows.`,
      );
      return;
    }

    // 1. Check if user is in an active automation waiting for a reply/button tap
    const wasResumed = this.runnerService
      ? await this.runnerService.resumeWaitingExecution(
        instagramAccount,
        senderId,
        conversation.id,
        messageContent,
      )
      : false;

    if (wasResumed) {
      return;
    }

    // 2. Check if conversation has active Autonomous AI Agent handoff configured
    if (refreshedConv?.isAiActive) {
      let effectiveAgentConfig = (refreshedConv.aiAgentConfig as any) || {};

      const isAutomationAgent = Boolean(
        effectiveAgentConfig.originAutomationId ||
        effectiveAgentConfig.nodePrompt ||
        effectiveAgentConfig.prompt ||
        effectiveAgentConfig.assets ||
        effectiveAgentConfig.objectionPlaybook,
      );

      // Only fall back to company global salesPrompt if this conversation has no automation-specific agent
      if (!isAutomationAgent && instagramAccount.companyId) {
        const salesPromptRecord = await this.prisma.salesPrompt.findUnique({
          where: { companyId: instagramAccount.companyId },
          select: { salesPrompt: true },
        });

        if (salesPromptRecord?.salesPrompt) {
          let latestCompanyConfig: any = {};
          if (typeof salesPromptRecord.salesPrompt === 'string') {
            try {
              latestCompanyConfig = JSON.parse(salesPromptRecord.salesPrompt);
            } catch {
              latestCompanyConfig = { salesPrompt: salesPromptRecord.salesPrompt };
            }
          } else {
            latestCompanyConfig = salesPromptRecord.salesPrompt;
          }

          effectiveAgentConfig = {
            ...latestCompanyConfig,
            ...effectiveAgentConfig,
          };
        }
      }

      if (this.aiAgentService) await this.aiAgentService.executeAutonomousAiAgentPipeline(
        instagramAccount,
        senderId,
        conversation.id,
        messageContent,
        effectiveAgentConfig,
      );
      // Once AI is active on this conversation, do NOT trigger entry automations
      return;
    }

    // Check if inbound event originates from a configured Icebreaker button
    let targetIcebreakerAutomationId: string | undefined = undefined;
    if (Array.isArray(instagramAccount.icebreakers)) {
      const targetText = messageContent.trim().toLowerCase();
      const postbackPayload = (postback?.payload || '').trim().toLowerCase();
      const matchedIcebreaker = (instagramAccount.icebreakers as any[]).find((ib) => {
        const q = (ib.question || '').trim().toLowerCase();
        const p = (ib.payload || '').trim().toLowerCase();
        return (p && (targetText === p || postbackPayload === p)) || (q && targetText === q);
      });
      if (matchedIcebreaker?.automationId) {
        targetIcebreakerAutomationId = matchedIcebreaker.automationId;
      }
    }

    // 3. Otherwise trigger matching automations for new inbound DM, Story Mention, or Story Reply
    if (this.runnerService) await this.runnerService.triggerMatchingAutomations(
      instagramAccount,
      senderId,
      conversation.id,
      messageContent,
      {
        isStoryMention,
        isStoryReply,
        replyStoryId: message?.reply_to?.story?.id,
        storyMediaUrl,
        targetAutomationId: targetIcebreakerAutomationId,
      },
    );
  }

  async processEchoMessagingEvent(messagingEvent: any) {
    const senderId = messagingEvent.sender?.id;
    const recipientId = messagingEvent.recipient?.id;
    const message = messagingEvent.message;
    const messageMid =
     message?.mid ||
    `echo_${recipientId}_${messagingEvent.timestamp || ''}_${(message?.text || '').substring(0, 32)}`;

    if (!recipientId || !senderId) return;

    // In an echo event, sender is our business account and recipient is the lead
    const instagramAccount = await this.prisma.instagramAccount.findFirst({
      where: {
        OR: [
          { instagramUserId: senderId },
          { webhookUserId: senderId },
        ],
      },
    });

    if (!instagramAccount) return;

    let conversation = await this.prisma.conversation.findFirst({
      where: {
        instagramAccountId: instagramAccount.id,
        participantId: recipientId,
      },
    });

    const now = new Date();
    const candidateAppIds = [
      process.env.INSTAGRAM_APP_ID,
      process.env.META_APP_ID,
    ].filter(Boolean);

    const isFromOurApp = Boolean(message?.app_id && candidateAppIds.includes(String(message.app_id)));
    // If sent from mobile Instagram app or Meta Business Suite (not our automated app), pause automations for 30 minutes
    const automationPausedUntil = !isFromOurApp ? new Date(now.getTime() + 30 * 60 * 1000) : undefined;
    const shouldDeactivateAi = !isFromOurApp;

    if (!conversation) {
      conversation = await this.prisma.conversation.create({
        data: {
          instagramAccountId: instagramAccount.id,
          participantId: recipientId,
          lastMessageAt: now,
          isAiActive: shouldDeactivateAi ? false : true,
          ...(automationPausedUntil ? { automationPausedUntil } : {}),
        },
      });
    } else {
      await this.prisma.conversation.update({
        where: { id: conversation.id },
        data: {
          lastMessageAt: now,
          ...(shouldDeactivateAi ? { isAiActive: false } : {}),
          ...(automationPausedUntil ? { automationPausedUntil } : {}),
        },
      });
    }

    // Cancel pending follow-ups since human operator took manual custody
    await this.prisma.pendingFollowUp.updateMany({
      where: {
        conversationId: conversation.id,
        status: 'PENDING',
      },
      data: {
        status: 'CANCELLED',
      },
    }).catch(() => null);

    const attachment = Array.isArray(message?.attachments) ? message.attachments[0] : null;
    const messageType = attachment?.type === 'audio' ? 'AUDIO' : attachment?.type === 'image' ? 'IMAGE' : 'TEXT';
    const messageContent = message?.text || (messageType === 'AUDIO' ? '[Voice Note]' : (messageType === 'IMAGE' ? '[Image]' : '[Message]'));

    try {
      const createdEcho = await this.prisma.message.create({
        data: {
          conversationId: conversation.id,
          instagramMsgId: messageMid,
          content: messageContent,
          direction: 'OUTBOUND',
          messageType,
          sentAt: now,
          engagementData: attachment?.payload ? attachment.payload : undefined,
        },
      });
      this.logger.log(`[Echo] Stored outbound phone app message in conv ${conversation.id} on account ${instagramAccount.username}`);

      if (instagramAccount.companyId && this.redisService) {
        this.redisService.publishChatEvent(instagramAccount.companyId, {
          type: 'NEW_MESSAGE',
          conversationId: conversation.id,
          message: createdEcho,
          conversation: {
            id: conversation.id,
            lastMessageAt: now.toISOString(),
            participantUsername: conversation.participantUsername || undefined,
            lastMessage: createdEcho,
          },
        }).catch(() => { });
      }
    } catch (err: any) {
      if (err?.code !== 'P2002') {
        this.logger.warn(`Failed to store echo message: ${err.message}`);
      }
    }
  }

  async syncRecentMetaConversations(instagramAccountId: string, accessToken: string) {
    const account = await this.prisma.instagramAccount.findUnique({
      where: { instagramUserId: instagramAccountId },
    });
    if (!account) return;

    try {
      const apiBase = getGraphApiBase(accessToken);
      const url = `${apiBase}/${account.instagramUserId}/conversations?fields=id,updated_time,participants,messages{id,created_time,from,to,message,attachments{type,payload}}&limit=25&access_token=${encodeURIComponent(accessToken)}`;
      const res = await fetch(url);
      if (!res.ok) {
        this.logger.warn(`[Backfill] Graph API returned status ${res.status} for account ${account.username}`);
        return;
      }
      const data = await res.json();
      const threads = Array.isArray(data?.data) ? data.data : [];

      let autoAiForNewLeads = false;
      if (account.companyId) {
        try {
          const salesPromptRecord = await this.prisma.salesPrompt.findUnique({
            where: { companyId: account.companyId },
            select: { salesPrompt: true },
          });
          if (salesPromptRecord?.salesPrompt) {
            const parsed = typeof salesPromptRecord.salesPrompt === 'string'
              ? JSON.parse(salesPromptRecord.salesPrompt)
              : salesPromptRecord.salesPrompt;
            autoAiForNewLeads = parsed?.autoAiForNewLeads === true;
          }
        } catch {
          autoAiForNewLeads = false;
        }
      }

      for (const thread of threads) {
        const participants = Array.isArray(thread.participants?.data) ? thread.participants.data : [];
        const other = participants.find(
          (p: any) => p.id !== account.instagramUserId && p.id !== account.webhookUserId,
        );
        if (!other?.id) continue;

        const lastMsgTime = thread.updated_time ? new Date(thread.updated_time) : new Date();

        let conversation = await this.prisma.conversation.findFirst({
          where: {
            instagramAccountId: account.id,
            participantId: other.id,
          },
        });

        if (!conversation) {
          conversation = await this.prisma.conversation.create({
            data: {
              instagramAccountId: account.id,
              participantId: other.id,
              participantUsername: other.username || null,
              lastMessageAt: lastMsgTime,
              isAiActive: autoAiForNewLeads,
            },
          });
        }

        await this.prisma.instagramUserProfile.upsert({
          where: {
            instagramAccountId_instagramUserId: {
              instagramAccountId: account.id,
              instagramUserId: other.id,
            },
          },
          create: {
            instagramAccountId: account.id,
            instagramUserId: other.id,
            username: other.username || null,
            status: 'New',
            firstInteractionType: 'DM',
            firstInteractionAt: lastMsgTime,
            lastProfileFetchAt: new Date(),
          },
          update: {
            username: other.username || undefined,
          },
        });

        const messages = Array.isArray(thread.messages?.data) ? thread.messages.data : [];
        for (const m of messages) {
          const isFromLead = m.from?.id === other.id;
          const direction = isFromLead ? 'INBOUND' : 'OUTBOUND';
          const attachment = m.attachments?.data?.[0];
          const messageType = attachment?.type === 'share'
            ? 'REEL_SHARE'
            : attachment?.type === 'audio'
              ? 'AUDIO'
              : attachment?.type === 'image'
                ? 'IMAGE'
                : 'TEXT';
          const textContent = m.message || (messageType === 'REEL_SHARE' ? '[Shared Instagram Reel]' : messageType === 'AUDIO' ? '[Voice Note]' : '[Attachment]');

          const existing = await this.prisma.message.findUnique({
            where: { instagramMsgId: m.id },
          });
          if (!existing) {
            await this.prisma.message.create({
              data: {
                conversationId: conversation.id,
                instagramMsgId: m.id,
                direction,
                content: textContent,
                messageType,
                sentAt: m.created_time ? new Date(m.created_time) : new Date(),
                engagementData: attachment?.payload ? attachment.payload : undefined,
              },
            });
          }
        }
      }
      this.logger.log(`[Backfill] Successfully seeded recent Instagram conversations for ${account.username}`);
    } catch (err: any) {
      this.logger.warn(`[Backfill] Error seeding conversations: ${err.message}`);
    }
  }


  async getWebhookDebug(companyId: string, limit: number = 50) {
    const executions = await this.prisma.automationExecution.findMany({
      where: {
        automation: {
          folder: {
            instagramAccount: {
              companyId,
            },
          },
        },
      },
      include: {
        automation: {
          select: {
            id: true,
            name: true,
            triggerType: true,
          },
        },
        steps: {
          orderBy: {
            executedAt: 'desc',
          },
          take: 10,
        },
      },
      orderBy: {
        startedAt: 'desc',
      },
      take: limit,
    });

    const recentSteps = await this.prisma.executionStep.findMany({
      where: {
        execution: {
          automation: {
            folder: {
              instagramAccount: {
                companyId,
              },
            },
          },
        },
      },
      include: {
        execution: {
          include: {
            automation: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
      },
      orderBy: {
        executedAt: 'desc',
      },
      take: 100,
    });

    const recentErrors = await this.prisma.automationExecution.findMany({
      where: {
        status: 'FAILED',
        automation: {
          folder: {
            instagramAccount: {
              companyId,
            },
          },
        },
      },
      include: {
        automation: {
          select: {
            id: true,
            name: true,
          },
        },
      },
      orderBy: {
        completedAt: 'desc',
      },
      take: 20,
    });

    return {
      summary: {
        totalExecutions: executions.length,
        recentSteps: recentSteps.length,
        recentErrors: recentErrors.length,
      },
      executions: executions.map((e) => ({
        id: e.id,
        automationId: e.automationId,
        automationName: e.automation?.name,
        triggerType: e.automation?.triggerType,
        status: e.status,
        instagramUserId: e.instagramUserId,
        startedAt: e.startedAt,
        completedAt: e.completedAt,
        errorMessage: e.errorMessage,
        stepCount: e.steps.length,
        lastSteps: e.steps.slice(0, 5),
      })),
      recentSteps: recentSteps.slice(0, 30).map((s) => ({
        id: s.id,
        executionId: s.executionId,
        automationName: s.execution?.automation?.name,
        nodeId: s.nodeId,
        status: s.status,
        executedAt: s.executedAt,
        errorMessage: s.errorMessage,
      })),
      recentErrors: recentErrors.map((e) => ({
        id: e.id,
        automationName: e.automation?.name,
        status: e.status,
        errorMessage: e.errorMessage,
        completedAt: e.completedAt,
      })),
    };
  }

  /**
   * Feature 7: Story Mentions (UGC) Query API
   */
}
