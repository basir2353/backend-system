import { Injectable } from "@nestjs/common";
import type { OpenAiToolDefinition } from "../restaurant-ai/openai-chat.client";
import { FactoryOpsService } from "../embroidery/factory-ops.service";
import { EmbroideryService } from "../embroidery/embroidery.service";

export type EmbroideryToolContext = {
  organizationId: string;
  branchId: string;
  permissions: string[];
  from?: string;
  to?: string;
};

export type EmbroideryToolResult = {
  facts: Record<string, unknown>;
  coverage: string;
  limitations: string[];
};

function pktToday(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Karachi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

@Injectable()
export class EmbroideryAiToolsService {
  constructor(
    private readonly ops: FactoryOpsService,
    private readonly embroidery: EmbroideryService,
  ) {}

  allToolDefinitions(): OpenAiToolDefinition[] {
    const range = {
      type: "object",
      properties: {
        from: { type: "string", description: "YYYY-MM-DD start" },
        to: { type: "string", description: "YYYY-MM-DD end" },
      },
    };
    return [
      {
        type: "function",
        function: {
          name: "daily_summary",
          description: "Factory daily KPIs: jobs, stitches, bills, collections, cash, expenses.",
          parameters: range,
        },
      },
      {
        type: "function",
        function: {
          name: "cash_daybook",
          description: "Cash opening, cash in, pay in, cash out, pay out, closing.",
          parameters: range,
        },
      },
      {
        type: "function",
        function: {
          name: "party_receivables",
          description: "Party outstanding balances.",
          parameters: { type: "object", properties: {} },
        },
      },
      {
        type: "function",
        function: {
          name: "job_pipeline",
          description: "Job counts by production stage.",
          parameters: { type: "object", properties: {} },
        },
      },
      {
        type: "function",
        function: {
          name: "operator_production",
          description: "Operator-wise stitches, pieces, downtime, wages.",
          parameters: range,
        },
      },
      {
        type: "function",
        function: {
          name: "user_activity",
          description: "Login user-wise orders, bills, collections, and cash.",
          parameters: range,
        },
      },
      {
        type: "function",
        function: {
          name: "inventory_status",
          description: "Factory stock on hand and low-stock items.",
          parameters: { type: "object", properties: {} },
        },
      },
      {
        type: "function",
        function: {
          name: "payroll_piece_rate",
          description: "Piece-rate payroll and operator wages.",
          parameters: range,
        },
      },
    ];
  }

  toolDefinitionsFor(permissions: string[]): OpenAiToolDefinition[] {
    void permissions;
    return this.allToolDefinitions();
  }

  listToolNames(permissions: string[]): string[] {
    return this.toolDefinitionsFor(permissions).map((t) => t.function.name);
  }

  async execute(
    name: string,
    rawArgs: Record<string, unknown>,
    ctx: EmbroideryToolContext,
  ): Promise<EmbroideryToolResult> {
    const from = String(rawArgs.from ?? ctx.from ?? pktToday());
    const to = String(rawArgs.to ?? ctx.to ?? from);
    const q = { branchId: ctx.branchId, from, to };
    try {
      switch (name) {
        case "daily_summary":
          return { facts: (await this.ops.runReport(ctx.organizationId, "daily", q)) as Record<string, unknown>, coverage: "ok", limitations: [] };
        case "cash_daybook":
          return { facts: (await this.ops.runReport(ctx.organizationId, "cash-daybook", q)) as Record<string, unknown>, coverage: "ok", limitations: [] };
        case "party_receivables":
          return { facts: (await this.ops.runReport(ctx.organizationId, "party-outstanding", q)) as Record<string, unknown>, coverage: "ok", limitations: [] };
        case "job_pipeline":
          return { facts: await this.embroidery.reportsSummary(ctx.organizationId, ctx.branchId) as Record<string, unknown>, coverage: "ok", limitations: [] };
        case "operator_production":
          return { facts: (await this.ops.runReport(ctx.organizationId, "operator-wise", q)) as Record<string, unknown>, coverage: "ok", limitations: [] };
        case "user_activity":
          return { facts: (await this.ops.runReport(ctx.organizationId, "user-wise", q)) as Record<string, unknown>, coverage: "ok", limitations: [] };
        case "inventory_status":
          return { facts: (await this.ops.runReport(ctx.organizationId, "stock", q)) as Record<string, unknown>, coverage: "ok", limitations: [] };
        case "payroll_piece_rate":
          return { facts: (await this.ops.runReport(ctx.organizationId, "payroll", q)) as Record<string, unknown>, coverage: "ok", limitations: [] };
        default:
          return { facts: {}, coverage: "unknown", limitations: [`Unknown tool ${name}`] };
      }
    } catch (err) {
      return {
        facts: {},
        coverage: "error",
        limitations: [err instanceof Error ? err.message : "Tool failed"],
      };
    }
  }
}
