import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import {
  embroideryAiChatRequestSchema,
  embroideryAiCreateConversationSchema,
  type EmbroideryAiChatRequest,
  type EmbroideryAiCreateConversation,
  type EmbroideryAiInsightCard,
  type EmbroideryAiInsights,
} from "@platform/contracts";
import {
  organizations,
  popsAiConversations,
  popsAiMessages,
  popsBranches,
  type PlatformPgDb,
} from "@platform/database-pg";
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import { DRIZZLE } from "../drizzle/drizzle.tokens";
import type { AccessJwtPayload } from "../auth/jwt.types";
import { PlatformService } from "../platform/platform.service";
import { chatCompletions, type OpenAiChatMessage } from "../restaurant-ai/openai-chat.client";
import {
  EmbroideryAiToolsService,
  type EmbroideryToolResult,
} from "./embroidery-ai-tools.service";

const MAX_TOOL_ROUNDS = 2;
const HISTORY_LIMIT = 6;

function localeInstruction(locale: string): string {
  switch (locale) {
    case "ur":
      return "Reply in Urdu. Keep numbers and currency labels as PKR digits.";
    case "ar":
      return "Reply in Arabic. Keep numbers as PKR digits.";
    case "fr":
      return "Reply in French. Keep numbers as PKR digits.";
    case "de":
      return "Reply in German. Keep numbers as PKR digits.";
    default:
      return "Reply in English.";
  }
}

function pktToday(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Karachi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function addDaysKey(key: string, days: number): string {
  const [y, m, d] = key.split("-").map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

@Injectable()
export class EmbroideryAiService {
  private readonly logger = new Logger(EmbroideryAiService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: PlatformPgDb,
    private readonly tools: EmbroideryAiToolsService,
    private readonly platform: PlatformService,
  ) {}

  async isAiAllowed(organizationId: string): Promise<boolean> {
    const [org] = await this.db
      .select({ embroideryAiAllowed: organizations.embroideryAiAllowed })
      .from(organizations)
      .where(eq(organizations.id, organizationId))
      .limit(1);
    return Boolean(org?.embroideryAiAllowed);
  }

  async assertAiAllowed(organizationId: string): Promise<void> {
    if (!(await this.isAiAllowed(organizationId))) {
      throw new ForbiddenException("Embroidery AI is locked by Super Admin for this business.");
    }
  }

  async getStatus(user: AccessJwtPayload) {
    const allowed = await this.isAiAllowed(user.organizationId);
    const cfg = await this.platform.resolveOpenAiConfig();
    return {
      aiAllowed: allowed,
      openaiConfigured: allowed && cfg.configured && cfg.enabled,
      openaiEnabled: cfg.enabled,
      provider: cfg.provider,
      model: cfg.model,
      configSource: cfg.source,
      tools: allowed ? this.tools.listToolNames(user.permissions ?? []) : [],
      voice: {
        mode: "browser_web_speech" as const,
        languages: ["en-US", "ur-PK", "ar-SA", "fr-FR", "de-DE"],
      },
    };
  }

  async getInsights(
    user: AccessJwtPayload,
    branchCode: string,
    query: { from?: string; to?: string } = {},
  ): Promise<EmbroideryAiInsights> {
    await this.assertAiAllowed(user.organizationId);
    const branch = await this.resolveBranch(user.organizationId, branchCode, user.branchScope);
    const to = query.to?.trim() || pktToday();
    const from = query.from?.trim() || addDaysKey(to, -6);
    const ctx = {
      organizationId: user.organizationId,
      branchId: branch.id,
      permissions: user.permissions ?? [],
      from,
      to,
    };
    const cfg = await this.platform.resolveOpenAiConfig();
    const daily = await this.tools.execute("daily_summary", { from, to }, ctx);
    const cash = await this.tools.execute("cash_daybook", { from, to }, ctx);
    const recv = await this.tools.execute("party_receivables", {}, ctx);
    const ops = await this.tools.execute("operator_production", { from, to }, ctx);
    const stock = await this.tools.execute("inventory_status", {}, ctx);

    const kpis = (daily.facts as { kpis?: Record<string, number> }).kpis ?? {};
    const cashTotals = (cash.facts as { totals?: Record<string, number> }).totals ?? {};
    const recvTotal = Number((recv.facts as { totals?: { balancePkr?: number } }).totals?.balancePkr ?? 0);
    const stitches = Number((ops.facts as { totals?: { stitches?: number } }).totals?.stitches ?? 0);
    const lowStock = ((stock.facts as { rows?: Array<{ low?: boolean }> }).rows ?? []).filter((r) => r.low).length;

    const cards: EmbroideryAiInsightCard[] = [
      {
        id: "daily-pulse",
        category: "production",
        title: "How did the factory run?",
        summary: `Jobs created ${kpis.jobsCreated ?? 0}, stitches ${stitches.toLocaleString("en-PK")}, billed PKR ${(kpis.billedPkr ?? 0).toLocaleString("en-PK")}, collected PKR ${(kpis.collectedPkr ?? 0).toLocaleString("en-PK")}.`,
        metricLabel: "Stitches",
        metricValue: stitches.toLocaleString("en-PK"),
        severity: "info",
        limitations: daily.limitations,
      },
      {
        id: "cash-pulse",
        category: "cash",
        title: "What happened to cash?",
        summary: `Cash in PKR ${(cashTotals.cashInPkr ?? 0) + (cashTotals.paidInPkr ?? 0)}, cash out PKR ${(cashTotals.cashOutPkr ?? 0) + (cashTotals.paidOutPkr ?? 0)}. Closing cash PKR ${(cashTotals.closingCashPkr ?? 0).toLocaleString("en-PK")}.`,
        metricLabel: "Closing cash",
        metricValue: `PKR ${(cashTotals.closingCashPkr ?? 0).toLocaleString("en-PK")}`,
        severity: "info",
        limitations: cash.limitations,
      },
      {
        id: "receivable-pulse",
        category: "receivable",
        title: "Who still owes us?",
        summary: `Party outstanding is PKR ${recvTotal.toLocaleString("en-PK")}.`,
        metricLabel: "Receivable",
        metricValue: `PKR ${recvTotal.toLocaleString("en-PK")}`,
        severity: recvTotal > 0 ? "warning" : "positive",
        limitations: recv.limitations,
      },
      {
        id: "stock-pulse",
        category: "inventory",
        title: "Is factory stock healthy?",
        summary: lowStock > 0 ? `${lowStock} item(s) are at or below reorder level.` : "No low-stock factory items right now.",
        metricLabel: "Low stock",
        metricValue: String(lowStock),
        severity: lowStock > 0 ? "warning" : "positive",
        limitations: stock.limitations,
      },
    ];

    return {
      branchCode,
      from,
      to,
      aiAllowed: true,
      openaiConfigured: cfg.configured && cfg.enabled,
      overview: cards[0]?.summary ?? "Factory snapshot ready.",
      cards,
      recommendations: [
        ...(lowStock > 0 ? ["Open Factory inventory and raise purchase for low-stock items."] : []),
        ...(recvTotal > 0 ? ["Collect open job bills from parties with outstanding balances."] : []),
      ],
      limitations: [...daily.limitations, ...cash.limitations, ...recv.limitations],
    };
  }

  async listConversations(user: AccessJwtPayload) {
    await this.assertAiAllowed(user.organizationId);
    const rows = await this.db
      .select()
      .from(popsAiConversations)
      .where(
        and(
          eq(popsAiConversations.organizationId, user.organizationId),
          eq(popsAiConversations.userId, user.sub),
          isNull(popsAiConversations.deletedAt),
        ),
      )
      .orderBy(desc(popsAiConversations.updatedAt));
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      locale: r.locale,
      branchId: r.branchId,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    }));
  }

  async getConversation(user: AccessJwtPayload, id: string) {
    await this.assertAiAllowed(user.organizationId);
    const conv = await this.loadConversation(user, id);
    const messages = await this.db
      .select()
      .from(popsAiMessages)
      .where(
        and(eq(popsAiMessages.conversationId, conv.id), eq(popsAiMessages.organizationId, user.organizationId)),
      )
      .orderBy(asc(popsAiMessages.createdAt));
    return {
      id: conv.id,
      title: conv.title,
      locale: conv.locale,
      branchId: conv.branchId,
      createdAt: conv.createdAt.toISOString(),
      updatedAt: conv.updatedAt.toISOString(),
      messages: messages.map((m) => ({
        id: m.id,
        role: m.role as "user" | "assistant" | "system",
        content: m.content,
        createdAt: m.createdAt.toISOString(),
        toolTrace: m.toolTraceJson ?? null,
      })),
    };
  }

  async createConversation(user: AccessJwtPayload, input: EmbroideryAiCreateConversation) {
    await this.assertAiAllowed(user.organizationId);
    const data = embroideryAiCreateConversationSchema.parse(input);
    let branchId: string | null = null;
    if (data.branchCode) {
      const branch = await this.resolveBranch(user.organizationId, data.branchCode, user.branchScope);
      branchId = branch.id;
    }
    const [row] = await this.db
      .insert(popsAiConversations)
      .values({
        organizationId: user.organizationId,
        branchId,
        userId: user.sub,
        title: data.title?.trim() || "New conversation",
        locale: data.locale ?? "en",
      })
      .returning();
    if (!row) throw new BadRequestException("Could not create conversation");
    return {
      id: row.id,
      title: row.title,
      locale: row.locale,
      branchId: row.branchId,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async deleteConversation(user: AccessJwtPayload, conversationId: string) {
    await this.assertAiAllowed(user.organizationId);
    const conv = await this.loadConversation(user, conversationId);
    await this.db
      .update(popsAiConversations)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(popsAiConversations.id, conv.id), eq(popsAiConversations.organizationId, user.organizationId)));
    return { ok: true };
  }

  async chat(user: AccessJwtPayload, input: EmbroideryAiChatRequest) {
    await this.assertAiAllowed(user.organizationId);
    const data = embroideryAiChatRequestSchema.parse(input);
    const branch = await this.resolveBranch(user.organizationId, data.branchCode, user.branchScope);
    const openAi = await this.platform.resolveOpenAiConfig();
    if (!openAi.enabled) {
      throw new ServiceUnavailableException(
        "AI Assistant is disabled by Super Admin. Enable LLM under Super Admin → Settings.",
      );
    }
    if (!openAi.configured || !openAi.apiKey) {
      throw new ServiceUnavailableException(
        `AI Assistant is awaiting configuration. Super Admin must set the ${openAi.provider} API key.`,
      );
    }

    let conversationId = data.conversationId ?? null;
    if (!conversationId) {
      const created = await this.createConversation(user, {
        branchCode: data.branchCode,
        locale: data.locale,
        title: data.message.slice(0, 80),
      });
      conversationId = created.id;
    } else {
      await this.loadConversation(user, conversationId);
    }

    await this.db.insert(popsAiMessages).values({
      conversationId,
      organizationId: user.organizationId,
      role: "user",
      content: data.message,
    });

    const historyRows = await this.db
      .select()
      .from(popsAiMessages)
      .where(
        and(
          eq(popsAiMessages.conversationId, conversationId),
          eq(popsAiMessages.organizationId, user.organizationId),
        ),
      )
      .orderBy(desc(popsAiMessages.createdAt))
      .limit(HISTORY_LIMIT);
    const history = historyRows.reverse();
    const toolDefs = this.tools.toolDefinitionsFor(user.permissions ?? []);
    const systemPrompt = [
      "You are Embroidery Factory AI for this tenant.",
      "Use only tool numbers. Never invent figures. Currency is PKR.",
      "Cover production, cash in/out, pay in/out, collections, operators, and login users.",
      "Lead with key numbers, then 2–4 short bullets.",
      `Branch: ${data.branchCode}.`,
      localeInstruction(data.locale ?? "en"),
    ].join(" ");

    const messages: OpenAiChatMessage[] = [
      { role: "system", content: systemPrompt },
      ...history.map((m) => ({
        role: m.role as "user" | "assistant" | "system",
        content: m.content,
      })),
    ];

    const toolTrace: Array<{ name: string; result: EmbroideryToolResult }> = [];
    const factsUsed: string[] = [];
    const allLimitations: string[] = [];
    let finalText = "";

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      let result;
      try {
        result = await chatCompletions({
          apiKey: openAi.apiKey,
          model: openAi.model,
          baseUrl: openAi.baseUrl,
          provider: openAi.provider,
          messages,
          tools: toolDefs.length > 0 ? toolDefs : undefined,
        });
      } catch (err) {
        throw new ServiceUnavailableException(err instanceof Error ? err.message : "LLM request failed");
      }
      const toolCalls = result.message.tool_calls ?? [];
      if (toolCalls.length === 0) {
        finalText =
          (typeof result.message.content === "string" ? result.message.content.trim() : "") ||
          "I could not produce an answer from the available data.";
        break;
      }
      messages.push({ role: "assistant", content: result.message.content, tool_calls: toolCalls });
      for (const call of toolCalls) {
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
        } catch {
          args = {};
        }
        const toolResult = await this.tools.execute(call.function.name, args, {
          organizationId: user.organizationId,
          branchId: branch.id,
          permissions: user.permissions ?? [],
        });
        toolTrace.push({ name: call.function.name, result: toolResult });
        factsUsed.push(call.function.name);
        allLimitations.push(...toolResult.limitations);
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(toolResult) });
      }
    }

    if (!finalText) {
      const last = await chatCompletions({
        apiKey: openAi.apiKey,
        model: openAi.model,
        baseUrl: openAi.baseUrl,
        provider: openAi.provider,
        messages,
      });
      finalText =
        (typeof last.message.content === "string" ? last.message.content.trim() : "") ||
        "Analysis complete, but no narrative was returned.";
    }

    const [assistantRow] = await this.db
      .insert(popsAiMessages)
      .values({
        conversationId,
        organizationId: user.organizationId,
        role: "assistant",
        content: finalText,
        toolTraceJson: toolTrace,
      })
      .returning();
    await this.db
      .update(popsAiConversations)
      .set({ updatedAt: new Date() })
      .where(eq(popsAiConversations.id, conversationId));

    return {
      conversationId,
      message: {
        id: assistantRow?.id ?? conversationId,
        role: "assistant" as const,
        content: finalText,
        createdAt: assistantRow?.createdAt.toISOString() ?? new Date().toISOString(),
        toolTrace,
      },
      factsUsed,
      limitations: allLimitations,
      openaiConfigured: true,
    };
  }

  private async loadConversation(user: AccessJwtPayload, id: string) {
    const [conv] = await this.db
      .select()
      .from(popsAiConversations)
      .where(
        and(
          eq(popsAiConversations.id, id),
          eq(popsAiConversations.organizationId, user.organizationId),
          eq(popsAiConversations.userId, user.sub),
          isNull(popsAiConversations.deletedAt),
        ),
      )
      .limit(1);
    if (!conv) throw new NotFoundException("Conversation not found");
    return conv;
  }

  private async resolveBranch(organizationId: string, branchCode: string, branchScope: string) {
    const [branch] = await this.db
      .select()
      .from(popsBranches)
      .where(and(eq(popsBranches.organizationId, organizationId), eq(popsBranches.code, branchCode)))
      .limit(1);
    if (!branch) throw new NotFoundException("Branch not found");
    if (branchScope && branchScope !== "all" && branchScope !== branch.code && branchScope !== branch.id) {
      throw new ForbiddenException("Branch is outside your scope");
    }
    return branch;
  }
}
