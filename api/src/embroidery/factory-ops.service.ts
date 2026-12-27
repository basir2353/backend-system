import { BadRequestException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import {
  closeFactoryCashSessionSchema,
  collectFactoryJobBillSchema,
  createFactoryCashMovementSchema,
  factoryReportKindSchema,
  openFactoryCashSessionSchema,
  type CloseFactoryCashSession,
  type CollectFactoryJobBill,
  type CreateFactoryCashMovement,
  type FactoryReportKind,
  type OpenFactoryCashSession,
} from "@platform/contracts";
import {
  embroideryCustomerOrders,
  embroideryDeliveries,
  embroideryJobs,
  embroideryPieceRateEntries,
  embroideryProductionLogs,
  embroideryQcRecords,
  factoryCashMovements,
  factoryCashSessions,
  factoryDailySheetLines,
  factoryDailySheets,
  factoryAttendance,
  factoryExpenses,
  factoryInwardChallans,
  factoryItems,
  factoryJobBillCollections,
  factoryJobBills,
  factoryLedgerEntries,
  factoryOperators,
  factoryOutwardChallans,
  factoryParties,
  factoryStockBalances,
  users,
  type PlatformPgDb,
} from "@platform/database-pg";
import { and, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { DRIZZLE } from "../drizzle/drizzle.tokens";

function todayDateText(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Karachi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function iso(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  return d instanceof Date ? d.toISOString() : String(d);
}

function inOutSign(type: string): 1 | -1 {
  return type === "cash_in" || type === "paid_in" ? 1 : -1;
}

@Injectable()
export class FactoryOpsService {
  constructor(@Inject(DRIZZLE) private readonly db: PlatformPgDb) {}

  async getOpenSession(organizationId: string, branchId: string) {
    const [row] = await this.db
      .select()
      .from(factoryCashSessions)
      .where(
        and(
          eq(factoryCashSessions.organizationId, organizationId),
          eq(factoryCashSessions.branchId, branchId),
          eq(factoryCashSessions.status, "open"),
        ),
      )
      .limit(1);
    return row ? this.mapSession(row) : null;
  }

  async listSessions(organizationId: string, branchId: string) {
    const rows = await this.db
      .select()
      .from(factoryCashSessions)
      .where(
        and(
          eq(factoryCashSessions.organizationId, organizationId),
          eq(factoryCashSessions.branchId, branchId),
        ),
      )
      .orderBy(desc(factoryCashSessions.openedAt));
    return rows.map((r) => this.mapSession(r));
  }

  async openSession(organizationId: string, userId: string, input: OpenFactoryCashSession) {
    const data = openFactoryCashSessionSchema.parse(input);
    const existing = await this.getOpenSession(organizationId, data.branchId);
    if (existing) throw new BadRequestException("Shift is already started for this branch");
    const [row] = await this.db
      .insert(factoryCashSessions)
      .values({
        organizationId,
        branchId: data.branchId,
        openedByUserId: userId,
        openingFloatPkr: data.openingFloatPkr,
        notes: data.notes ?? null,
        status: "open",
      })
      .returning();
    if (!row) throw new BadRequestException("Failed to open cash session");
    return this.mapSession(row);
  }

  async closeSession(
    organizationId: string,
    userId: string,
    sessionId: string,
    input: CloseFactoryCashSession,
  ) {
    const data = closeFactoryCashSessionSchema.parse(input);
    const [session] = await this.db
      .select()
      .from(factoryCashSessions)
      .where(
        and(eq(factoryCashSessions.id, sessionId), eq(factoryCashSessions.organizationId, organizationId)),
      )
      .limit(1);
    if (!session) throw new NotFoundException("Shift not found");
    if (session.status !== "open") throw new BadRequestException("Shift is already closed");
    const expected = await this.sessionExpectedCash(organizationId, session.id, session.openingFloatPkr);
    const [row] = await this.db
      .update(factoryCashSessions)
      .set({
        status: "closed",
        closedAt: new Date(),
        closedByUserId: userId,
        countedCashPkr: data.countedCashPkr,
        expectedCashPkr: expected,
        overShortPkr: data.countedCashPkr - expected,
        notes: data.notes ?? session.notes,
      })
      .where(eq(factoryCashSessions.id, session.id))
      .returning();
    if (!row) throw new BadRequestException("Failed to close cash session");
    return this.mapSession(row);
  }

  async listMovements(organizationId: string, branchId: string, from?: string, to?: string) {
    const conds = [
      eq(factoryCashMovements.organizationId, organizationId),
      eq(factoryCashMovements.branchId, branchId),
    ];
    if (from) conds.push(gte(factoryCashMovements.movementDate, from));
    if (to) conds.push(lte(factoryCashMovements.movementDate, to));
    const rows = await this.db
      .select({
        movement: factoryCashMovements,
        partyName: factoryParties.name,
        userName: users.name,
        userEmail: users.email,
      })
      .from(factoryCashMovements)
      .leftJoin(factoryParties, eq(factoryParties.id, factoryCashMovements.partyId))
      .leftJoin(users, eq(users.id, factoryCashMovements.createdByUserId))
      .where(and(...conds))
      .orderBy(desc(factoryCashMovements.movementDate), desc(factoryCashMovements.createdAt));
    return rows.map(({ movement, partyName, userName, userEmail }) =>
      this.mapMovement(movement, partyName, userName || userEmail),
    );
  }

  async createMovement(organizationId: string, userId: string, input: CreateFactoryCashMovement) {
    const data = createFactoryCashMovementSchema.parse(input);
    const session = await this.getOpenSession(organizationId, data.branchId);
    if (!session) throw new BadRequestException("Start the shift before recording paisa in or kharcha");
    const movementDate = data.movementDate?.trim() || todayDateText();
    const row = await this.db.transaction(async (tx) => {
      const [movement] = await tx
        .insert(factoryCashMovements)
        .values({
          organizationId,
          branchId: data.branchId,
          sessionId: session.id,
          movementDate,
          type: data.type,
          amountPkr: data.amountPkr,
          reason: data.reason ?? null,
          partyId: data.partyId ?? null,
          createdByUserId: userId,
        })
        .returning();
      if (!movement) throw new BadRequestException("Failed to record cash movement");
      const incoming = data.type === "cash_in" || data.type === "paid_in";
      await tx.insert(factoryLedgerEntries).values({
        organizationId,
        branchId: data.branchId,
        entryDate: movementDate,
        accountKind: "cash",
        partyId: data.partyId ?? null,
        debitPkr: incoming ? 0 : data.amountPkr,
        creditPkr: incoming ? data.amountPkr : 0,
        refType: "cash_movement",
        refId: movement.id,
        narration: data.reason ?? data.type.replace("_", " "),
        createdByUserId: userId,
      });
      if (data.type === "cash_out" && data.recordExpense) {
        await tx.insert(factoryExpenses).values({
          organizationId,
          branchId: data.branchId,
          expenseDate: movementDate,
          category: data.expenseCategory?.trim() || "kharcha",
          amountPkr: data.amountPkr,
          payMode: "cash",
          narration: data.reason ?? "Kharcha",
          status: "posted",
          createdByUserId: userId,
        });
      }
      return movement;
    });
    return this.mapMovement(row, null, null);
  }

  async collectJobBill(
    organizationId: string,
    userId: string,
    billId: string,
    input: CollectFactoryJobBill,
  ) {
    const data = collectFactoryJobBillSchema.parse(input);
    const [bill] = await this.db
      .select()
      .from(factoryJobBills)
      .where(and(eq(factoryJobBills.id, billId), eq(factoryJobBills.organizationId, organizationId)))
      .limit(1);
    if (!bill) throw new NotFoundException("Job bill not found");
    if (bill.status === "paid") throw new BadRequestException("Bill is already paid");

    const collected = await this.billCollectedPkr(organizationId, bill.id);
    const net = Math.max(0, bill.amountPkr + bill.taxPkr - bill.defectDeductionPkr - bill.discountPkr);
    if (collected + data.amountPkr > net) {
      throw new BadRequestException("Collection exceeds remaining bill balance");
    }

    const collectionDate = data.collectionDate?.trim() || todayDateText();
    const payMode = data.payMode;
    let sessionId: string | null = null;
    if (payMode === "cash") {
      const session = await this.getOpenSession(organizationId, bill.branchId);
      if (!session) throw new BadRequestException("Start the shift before collecting cash");
      sessionId = session.id;
    }

    const result = await this.db.transaction(async (tx) => {
      const [collection] = await tx
        .insert(factoryJobBillCollections)
        .values({
          organizationId,
          branchId: bill.branchId,
          billId: bill.id,
          partyId: bill.partyId,
          collectionDate,
          amountPkr: data.amountPkr,
          payMode,
          notes: data.notes ?? null,
          createdByUserId: userId,
        })
        .returning();
      if (!collection) throw new BadRequestException("Failed to record collection");

      await tx.insert(factoryLedgerEntries).values({
        organizationId,
        branchId: bill.branchId,
        entryDate: collectionDate,
        accountKind: "party",
        partyId: bill.partyId,
        debitPkr: 0,
        creditPkr: data.amountPkr,
        refType: "job_bill_collection",
        refId: collection.id,
        narration: data.notes ?? `Collection ${bill.billNumber}`,
        createdByUserId: userId,
      });

      await tx.insert(factoryLedgerEntries).values({
        organizationId,
        branchId: bill.branchId,
        entryDate: collectionDate,
        accountKind: payMode === "bank" ? "bank" : "cash",
        partyId: bill.partyId,
        debitPkr: 0,
        creditPkr: data.amountPkr,
        refType: "job_bill_collection",
        refId: collection.id,
        narration: data.notes ?? `Collection ${bill.billNumber} (${payMode})`,
        createdByUserId: userId,
      });

      if (payMode === "cash" && sessionId) {
        await tx.insert(factoryCashMovements).values({
          organizationId,
          branchId: bill.branchId,
          sessionId,
          movementDate: collectionDate,
          type: "cash_in",
          amountPkr: data.amountPkr,
          reason: data.notes ?? `Bill ${bill.billNumber}`,
          partyId: bill.partyId,
          jobBillId: bill.id,
          createdByUserId: userId,
        });
      }

      const nextCollected = collected + data.amountPkr;
      const nextStatus = nextCollected >= net ? "paid" : "partial";
      const [updated] = await tx
        .update(factoryJobBills)
        .set({ status: nextStatus, updatedAt: new Date() })
        .where(eq(factoryJobBills.id, bill.id))
        .returning();
      return { collection, bill: updated, collectedPkr: nextCollected, remainingPkr: Math.max(0, net - nextCollected) };
    });

    return result;
  }

  async runReport(
    organizationId: string,
    kindRaw: string,
    query: {
      branchId: string;
      from?: string;
      to?: string;
      userId?: string;
      operatorId?: string;
      partyId?: string;
    },
  ) {
    const kind = factoryReportKindSchema.parse(kindRaw) as FactoryReportKind;
    const from = query.from?.trim() || todayDateText();
    const to = query.to?.trim() || from;
    switch (kind) {
      case "daily":
        return this.dailyReport(organizationId, query.branchId, from, to);
      case "cash-daybook":
        return this.cashDaybook(organizationId, query.branchId, from, to);
      case "in-out":
        return this.inOutReport(organizationId, query.branchId, from, to);
      case "user-wise":
        return this.userWiseReport(organizationId, query.branchId, from, to, query.userId);
      case "operator-wise":
        return this.operatorWiseReport(organizationId, query.branchId, from, to, query.operatorId);
      case "party-outstanding":
        return this.partyOutstanding(organizationId, query.branchId);
      case "party-statement":
        return this.partyStatement(organizationId, query.branchId, from, to, query.partyId);
      case "job-bills":
        return this.jobBillsReport(organizationId, query.branchId, from, to);
      case "expenses":
        return this.expensesReport(organizationId, query.branchId, from, to);
      case "deliveries":
        return this.deliveriesReport(organizationId, query.branchId, from, to);
      case "stock":
        return this.stockReport(organizationId, query.branchId);
      case "qc":
        return this.qcReport(organizationId, query.branchId, from, to);
      case "payroll":
        return this.payrollReport(organizationId, query.branchId, from, to);
      case "attendance":
        return this.attendanceReport(organizationId, query.branchId, from, to, query.operatorId);
      default:
        throw new BadRequestException("Unknown report");
    }
  }

  private async dailyReport(organizationId: string, branchId: string, from: string, to: string) {
    const cash = await this.cashDaybook(organizationId, branchId, from, to);
    const bills = await this.jobBillsReport(organizationId, branchId, from, to);
    const expenses = await this.expensesReport(organizationId, branchId, from, to);
    const operators = await this.operatorWiseReport(organizationId, branchId, from, to);
    const jobs = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(embroideryJobs)
      .where(
        and(
          eq(embroideryJobs.organizationId, organizationId),
          eq(embroideryJobs.branchId, branchId),
          gte(sql`(${embroideryJobs.createdAt})::date`, from),
          lte(sql`(${embroideryJobs.createdAt})::date`, to),
        ),
      );
    return {
      kind: "daily",
      from,
      to,
      kpis: {
        jobsCreated: Number(jobs[0]?.n ?? 0),
        stitches: operators.totals.stitches,
        pieces: operators.totals.pieces,
        billedPkr: bills.totals.billedPkr,
        collectedPkr: bills.totals.collectedPkr,
        expensesPkr: expenses.totals.amountPkr,
        openingCashPkr: cash.totals.openingCashPkr,
        cashInPkr: cash.totals.cashInPkr,
        paidInPkr: cash.totals.paidInPkr,
        cashOutPkr: cash.totals.cashOutPkr,
        paidOutPkr: cash.totals.paidOutPkr,
        closingCashPkr: cash.totals.closingCashPkr,
      },
      cash: cash.rows,
      operators: operators.rows,
    };
  }

  private async cashDaybook(organizationId: string, branchId: string, from: string, to: string) {
    const movements = await this.listMovements(organizationId, branchId, from, to);
    const prior = await this.listMovements(organizationId, branchId, undefined, undefined);
    const openingFromSessions = await this.db
      .select()
      .from(factoryCashSessions)
      .where(
        and(
          eq(factoryCashSessions.organizationId, organizationId),
          eq(factoryCashSessions.branchId, branchId),
        ),
      );
    let opening = 0;
    for (const s of openingFromSessions) {
      const opened = s.openedAt.toISOString().slice(0, 10);
      const closed = s.closedAt ? s.closedAt.toISOString().slice(0, 10) : null;
      if (opened < from) {
        if (s.status === "closed" && closed && closed < from) continue;
        opening += s.openingFloatPkr;
      } else if (opened >= from && opened <= to) {
        opening += s.openingFloatPkr;
      }
    }
    for (const m of prior) {
      if (m.movementDate < from) opening += inOutSign(m.type) * m.amountPkr;
    }
    let cashIn = 0;
    let cashOut = 0;
    let paidIn = 0;
    let paidOut = 0;
    for (const m of movements) {
      if (m.type === "cash_in") cashIn += m.amountPkr;
      else if (m.type === "cash_out") cashOut += m.amountPkr;
      else if (m.type === "paid_in") paidIn += m.amountPkr;
      else if (m.type === "paid_out") paidOut += m.amountPkr;
    }
    const closing = opening + cashIn + paidIn - cashOut - paidOut;
    return {
      kind: "cash-daybook",
      from,
      to,
      totals: {
        openingCashPkr: opening,
        cashInPkr: cashIn,
        paidInPkr: paidIn,
        cashOutPkr: cashOut,
        paidOutPkr: paidOut,
        closingCashPkr: closing,
      },
      rows: movements,
    };
  }

  private async inOutReport(organizationId: string, branchId: string, from: string, to: string) {
    const ledger = await this.db
      .select()
      .from(factoryLedgerEntries)
      .where(
        and(
          eq(factoryLedgerEntries.organizationId, organizationId),
          eq(factoryLedgerEntries.branchId, branchId),
          gte(factoryLedgerEntries.entryDate, from),
          lte(factoryLedgerEntries.entryDate, to),
        ),
      )
      .orderBy(factoryLedgerEntries.entryDate);
    const cashIn = ledger
      .filter((r) => r.accountKind === "cash")
      .reduce((s, r) => s + r.creditPkr, 0);
    const cashOut = ledger
      .filter((r) => r.accountKind === "cash")
      .reduce((s, r) => s + r.debitPkr, 0);
    const bankIn = ledger
      .filter((r) => r.accountKind === "bank")
      .reduce((s, r) => s + r.creditPkr, 0);
    const bankOut = ledger
      .filter((r) => r.accountKind === "bank")
      .reduce((s, r) => s + r.debitPkr, 0);
    return {
      kind: "in-out",
      from,
      to,
      totals: { cashInPkr: cashIn, cashOutPkr: cashOut, bankInPkr: bankIn, bankOutPkr: bankOut },
      rows: ledger.map((r) => ({
        entryDate: r.entryDate,
        accountKind: r.accountKind,
        debitPkr: r.debitPkr,
        creditPkr: r.creditPkr,
        narration: r.narration,
      })),
    };
  }

  private async userWiseReport(
    organizationId: string,
    branchId: string,
    from: string,
    to: string,
    userId?: string,
  ) {
    const orders = await this.db
      .select()
      .from(embroideryCustomerOrders)
      .where(
        and(
          eq(embroideryCustomerOrders.organizationId, organizationId),
          eq(embroideryCustomerOrders.branchId, branchId),
          gte(sql`(${embroideryCustomerOrders.createdAt})::date`, from),
          lte(sql`(${embroideryCustomerOrders.createdAt})::date`, to),
        ),
      );
    const bills = await this.db
      .select()
      .from(factoryJobBills)
      .where(
        and(
          eq(factoryJobBills.organizationId, organizationId),
          eq(factoryJobBills.branchId, branchId),
          gte(factoryJobBills.billDate, from),
          lte(factoryJobBills.billDate, to),
        ),
      );
    const collections = await this.db
      .select()
      .from(factoryJobBillCollections)
      .where(
        and(
          eq(factoryJobBillCollections.organizationId, organizationId),
          eq(factoryJobBillCollections.branchId, branchId),
          gte(factoryJobBillCollections.collectionDate, from),
          lte(factoryJobBillCollections.collectionDate, to),
        ),
      );
    const movements = await this.listMovements(organizationId, branchId, from, to);
    const names = await this.userNameMap(organizationId);
    type Agg = {
      userId: string;
      userName: string;
      orders: number;
      bills: number;
      billedPkr: number;
      collections: number;
      collectedPkr: number;
      cashInPkr: number;
      cashOutPkr: number;
    };
    const map = new Map<string, Agg>();
    const bump = (id: string | null | undefined): Agg => {
      const key = id || "unknown";
      const existing = map.get(key);
      if (existing) return existing;
      const row: Agg = {
        userId: key,
        userName: names.get(key) ?? (key === "unknown" ? "Unknown" : "Unknown user"),
        orders: 0,
        bills: 0,
        billedPkr: 0,
        collections: 0,
        collectedPkr: 0,
        cashInPkr: 0,
        cashOutPkr: 0,
      };
      map.set(key, row);
      return row;
    };
    for (const o of orders) bump(o.createdByUserId).orders += 1;
    for (const b of bills) {
      const row = bump(b.createdByUserId);
      row.bills += 1;
      row.billedPkr += b.amountPkr + b.taxPkr - b.defectDeductionPkr - b.discountPkr;
    }
    for (const c of collections) {
      const row = bump(c.createdByUserId);
      row.collections += 1;
      row.collectedPkr += c.amountPkr;
    }
    for (const m of movements) {
      const row = bump(m.createdByUserId);
      if (m.type === "cash_in" || m.type === "paid_in") row.cashInPkr += m.amountPkr;
      else row.cashOutPkr += m.amountPkr;
    }
    let rows = [...map.values()].sort((a, b) => b.collectedPkr - a.collectedPkr);
    if (userId) rows = rows.filter((r) => r.userId === userId);
    return { kind: "user-wise", from, to, rows };
  }

  private async operatorWiseReport(
    organizationId: string,
    branchId: string,
    from: string,
    to: string,
    operatorId?: string,
  ) {
    const sheets = await this.db
      .select()
      .from(factoryDailySheets)
      .where(
        and(
          eq(factoryDailySheets.organizationId, organizationId),
          eq(factoryDailySheets.branchId, branchId),
          gte(factoryDailySheets.sheetDate, from),
          lte(factoryDailySheets.sheetDate, to),
        ),
      );
    const sheetIds = sheets.map((s) => s.id);
    const lines =
      sheetIds.length === 0
        ? []
        : await this.db
            .select()
            .from(factoryDailySheetLines)
            .where(inArray(factoryDailySheetLines.sheetId, sheetIds));
    const logs = await this.db
      .select()
      .from(embroideryProductionLogs)
      .where(
        and(
          eq(embroideryProductionLogs.organizationId, organizationId),
          eq(embroideryProductionLogs.branchId, branchId),
          gte(sql`(${embroideryProductionLogs.loggedAt})::date`, from),
          lte(sql`(${embroideryProductionLogs.loggedAt})::date`, to),
        ),
      );
    const operators = await this.db
      .select()
      .from(factoryOperators)
      .where(
        and(eq(factoryOperators.organizationId, organizationId), eq(factoryOperators.branchId, branchId)),
      );
    const opName = new Map(operators.map((o) => [o.id, `${o.code} · ${o.name}`]));
    type Agg = {
      operatorId: string;
      operatorName: string;
      hours: number;
      overtimeHours: number;
      stitches: number;
      pieces: number;
      downtimeMinutes: number;
      wagePkr: number;
    };
    const map = new Map<string, Agg>();
    const bump = (id: string | null | undefined): Agg => {
      const key = id || "unknown";
      const existing = map.get(key);
      if (existing) return existing;
      const row: Agg = {
        operatorId: key,
        operatorName: opName.get(key) ?? (key === "unknown" ? "Unassigned" : "Unknown operator"),
        hours: 0,
        overtimeHours: 0,
        stitches: 0,
        pieces: 0,
        downtimeMinutes: 0,
        wagePkr: 0,
      };
      map.set(key, row);
      return row;
    };
    for (const line of lines) {
      const row = bump(line.operatorId);
      row.stitches += line.stitches;
      row.pieces += line.pieces;
      row.downtimeMinutes += line.downtimeMinutes;
      row.wagePkr += line.wagePkr;
    }
    for (const log of logs) {
      const row = bump(log.factoryOperatorId);
      row.stitches += log.stitches;
      row.pieces += log.piecesCompleted;
      row.downtimeMinutes += log.stopMinutes;
    }
    const attendance = await this.db
      .select()
      .from(factoryAttendance)
      .where(
        and(
          eq(factoryAttendance.organizationId, organizationId),
          eq(factoryAttendance.branchId, branchId),
          gte(factoryAttendance.attendDate, from),
          lte(factoryAttendance.attendDate, to),
        ),
      );
    for (const rec of attendance) {
      const row = bump(rec.operatorId);
      row.hours += Number(rec.hours);
      row.overtimeHours += Number(rec.overtimeHours);
    }
    let rows = [...map.values()].sort((a, b) => b.stitches - a.stitches || b.hours - a.hours);
    if (operatorId) rows = rows.filter((r) => r.operatorId === operatorId);
    const totals = rows.reduce(
      (acc, r) => {
        acc.hours += r.hours;
        acc.overtimeHours += r.overtimeHours;
        acc.stitches += r.stitches;
        acc.pieces += r.pieces;
        acc.downtimeMinutes += r.downtimeMinutes;
        acc.wagePkr += r.wagePkr;
        return acc;
      },
      { hours: 0, overtimeHours: 0, stitches: 0, pieces: 0, downtimeMinutes: 0, wagePkr: 0 },
    );
    return { kind: "operator-wise", from, to, totals, rows };
  }

  private async partyOutstanding(organizationId: string, branchId: string) {
    const parties = await this.db
      .select()
      .from(factoryParties)
      .where(and(eq(factoryParties.organizationId, organizationId), eq(factoryParties.branchId, branchId)));
    const ledger = await this.db
      .select()
      .from(factoryLedgerEntries)
      .where(
        and(
          eq(factoryLedgerEntries.organizationId, organizationId),
          eq(factoryLedgerEntries.branchId, branchId),
          eq(factoryLedgerEntries.accountKind, "party"),
        ),
      );
    const rows = parties.map((p) => {
      const entries = ledger.filter((e) => e.partyId === p.id);
      const debit = entries.reduce((s, e) => s + e.debitPkr, 0);
      const credit = entries.reduce((s, e) => s + e.creditPkr, 0);
      return {
        partyId: p.id,
        code: p.code,
        name: p.name,
        kind: p.kind,
        openingBalancePkr: p.openingBalancePkr,
        debitPkr: debit,
        creditPkr: credit,
        balancePkr: p.openingBalancePkr + debit - credit,
      };
    });
    return {
      kind: "party-outstanding",
      totals: { balancePkr: rows.reduce((s, r) => s + r.balancePkr, 0) },
      rows: rows.sort((a, b) => b.balancePkr - a.balancePkr),
    };
  }

  private async partyStatement(
    organizationId: string,
    branchId: string,
    from: string,
    to: string,
    partyId?: string,
  ) {
    if (!partyId) {
      return this.partyOutstanding(organizationId, branchId);
    }
    const rows = await this.db
      .select()
      .from(factoryLedgerEntries)
      .where(
        and(
          eq(factoryLedgerEntries.organizationId, organizationId),
          eq(factoryLedgerEntries.branchId, branchId),
          eq(factoryLedgerEntries.accountKind, "party"),
          eq(factoryLedgerEntries.partyId, partyId),
          gte(factoryLedgerEntries.entryDate, from),
          lte(factoryLedgerEntries.entryDate, to),
        ),
      )
      .orderBy(factoryLedgerEntries.entryDate);
    let running = 0;
    return {
      kind: "party-statement",
      from,
      to,
      partyId,
      rows: rows.map((r) => {
        running += r.debitPkr - r.creditPkr;
        return {
          entryDate: r.entryDate,
          debitPkr: r.debitPkr,
          creditPkr: r.creditPkr,
          narration: r.narration,
          balancePkr: running,
        };
      }),
    };
  }

  private async jobBillsReport(organizationId: string, branchId: string, from: string, to: string) {
    const bills = await this.db
      .select({ bill: factoryJobBills, partyName: factoryParties.name })
      .from(factoryJobBills)
      .innerJoin(factoryParties, eq(factoryParties.id, factoryJobBills.partyId))
      .where(
        and(
          eq(factoryJobBills.organizationId, organizationId),
          eq(factoryJobBills.branchId, branchId),
          gte(factoryJobBills.billDate, from),
          lte(factoryJobBills.billDate, to),
        ),
      )
      .orderBy(desc(factoryJobBills.billDate));
    const collections = await this.db
      .select()
      .from(factoryJobBillCollections)
      .where(
        and(
          eq(factoryJobBillCollections.organizationId, organizationId),
          eq(factoryJobBillCollections.branchId, branchId),
        ),
      );
    const rows = bills.map(({ bill, partyName }) => {
      const collectedPkr = collections
        .filter((c) => c.billId === bill.id)
        .reduce((s, c) => s + c.amountPkr, 0);
      const billedPkr = Math.max(
        0,
        bill.amountPkr + bill.taxPkr - bill.defectDeductionPkr - bill.discountPkr,
      );
      return {
        id: bill.id,
        billNumber: bill.billNumber,
        billDate: bill.billDate,
        partyName,
        billedPkr,
        collectedPkr,
        remainingPkr: Math.max(0, billedPkr - collectedPkr),
        status: bill.status,
      };
    });
    return {
      kind: "job-bills",
      from,
      to,
      totals: {
        billedPkr: rows.reduce((s, r) => s + r.billedPkr, 0),
        collectedPkr: rows.reduce((s, r) => s + r.collectedPkr, 0),
      },
      rows,
    };
  }

  private async expensesReport(organizationId: string, branchId: string, from: string, to: string) {
    const rows = await this.db
      .select()
      .from(factoryExpenses)
      .where(
        and(
          eq(factoryExpenses.organizationId, organizationId),
          eq(factoryExpenses.branchId, branchId),
          gte(factoryExpenses.expenseDate, from),
          lte(factoryExpenses.expenseDate, to),
        ),
      )
      .orderBy(desc(factoryExpenses.expenseDate));
    return {
      kind: "expenses",
      from,
      to,
      totals: { amountPkr: rows.reduce((s, r) => s + r.amountPkr, 0) },
      rows: rows.map((r) => ({
        expenseDate: r.expenseDate,
        category: r.category,
        amountPkr: r.amountPkr,
        payMode: r.payMode,
        vendorName: r.vendorName,
        narration: r.narration,
      })),
    };
  }

  private async attendanceReport(
    organizationId: string,
    branchId: string,
    from: string,
    to: string,
    operatorId?: string,
  ) {
    const conds = [
      eq(factoryAttendance.organizationId, organizationId),
      eq(factoryAttendance.branchId, branchId),
      gte(factoryAttendance.attendDate, from),
      lte(factoryAttendance.attendDate, to),
    ];
    if (operatorId) conds.push(eq(factoryAttendance.operatorId, operatorId));
    const rows = await this.db
      .select({
        attendance: factoryAttendance,
        code: factoryOperators.code,
        name: factoryOperators.name,
      })
      .from(factoryAttendance)
      .leftJoin(factoryOperators, eq(factoryOperators.id, factoryAttendance.operatorId))
      .where(and(...conds))
      .orderBy(desc(factoryAttendance.attendDate));
    const mapped = rows.map(({ attendance, code, name }) => ({
      attendDate: attendance.attendDate,
      operatorName: `${code ?? ""} · ${name ?? ""}`.trim(),
      checkInAt: iso(attendance.checkInAt),
      checkOutAt: iso(attendance.checkOutAt),
      hours: Number(attendance.hours),
      overtimeHours: Number(attendance.overtimeHours),
      status: attendance.status,
      shift: attendance.shift,
    }));
    return {
      kind: "attendance",
      from,
      to,
      totals: {
        days: mapped.length,
        hours: mapped.reduce((s, r) => s + r.hours, 0),
        overtimeHours: mapped.reduce((s, r) => s + r.overtimeHours, 0),
      },
      rows: mapped,
    };
  }

  private async deliveriesReport(organizationId: string, branchId: string, from: string, to: string) {
    const deliveries = await this.db
      .select()
      .from(embroideryDeliveries)
      .where(
        and(
          eq(embroideryDeliveries.organizationId, organizationId),
          eq(embroideryDeliveries.branchId, branchId),
          gte(sql`(${embroideryDeliveries.deliveredAt})::date`, from),
          lte(sql`(${embroideryDeliveries.deliveredAt})::date`, to),
        ),
      );
    const inward = await this.db
      .select()
      .from(factoryInwardChallans)
      .where(
        and(
          eq(factoryInwardChallans.organizationId, organizationId),
          eq(factoryInwardChallans.branchId, branchId),
          gte(factoryInwardChallans.challanDate, from),
          lte(factoryInwardChallans.challanDate, to),
        ),
      );
    const outward = await this.db
      .select()
      .from(factoryOutwardChallans)
      .where(
        and(
          eq(factoryOutwardChallans.organizationId, organizationId),
          eq(factoryOutwardChallans.branchId, branchId),
          gte(factoryOutwardChallans.challanDate, from),
          lte(factoryOutwardChallans.challanDate, to),
        ),
      );
    return {
      kind: "deliveries",
      from,
      to,
      totals: {
        deliveries: deliveries.length,
        inward: inward.length,
        outward: outward.length,
        invoicePkr: deliveries.reduce((s, d) => s + d.invoiceAmountPkr, 0),
      },
      deliveries: deliveries.map((d) => ({
        challanNumber: d.challanNumber,
        deliveredQty: d.deliveredQty,
        invoiceAmountPkr: d.invoiceAmountPkr,
        deliveredAt: iso(d.deliveredAt),
      })),
      inward: inward.map((c) => ({ cnNumber: c.cnNumber, challanDate: c.challanDate, status: c.status })),
      outward: outward.map((c) => ({
        cnNumber: c.cnNumber,
        challanDate: c.challanDate,
        invoiceAmountPkr: c.invoiceAmountPkr,
        status: c.status,
      })),
    };
  }

  private async stockReport(organizationId: string, branchId: string) {
    const rows = await this.db
      .select({ item: factoryItems, qty: factoryStockBalances.qtyOnHand })
      .from(factoryItems)
      .leftJoin(factoryStockBalances, eq(factoryStockBalances.itemId, factoryItems.id))
      .where(and(eq(factoryItems.organizationId, organizationId), eq(factoryItems.branchId, branchId)));
    return {
      kind: "stock",
      rows: rows.map(({ item, qty }) => ({
        sku: item.sku,
        name: item.name,
        category: item.category,
        qtyOnHand: Number(qty ?? 0),
        reorderLevel: item.reorderLevel,
        low: Number(qty ?? 0) <= item.reorderLevel,
      })),
    };
  }

  private async qcReport(organizationId: string, branchId: string, from: string, to: string) {
    const rows = await this.db
      .select()
      .from(embroideryQcRecords)
      .where(
        and(
          eq(embroideryQcRecords.organizationId, organizationId),
          eq(embroideryQcRecords.branchId, branchId),
          gte(sql`(${embroideryQcRecords.createdAt})::date`, from),
          lte(sql`(${embroideryQcRecords.createdAt})::date`, to),
        ),
      )
      .orderBy(desc(embroideryQcRecords.createdAt));
    return {
      kind: "qc",
      from,
      to,
      totals: {
        records: rows.length,
        rework: rows.filter((r) => r.disposition === "rework" || r.result === "fail").length,
      },
      rows: rows.map((r) => ({
        result: r.result,
        defectCode: r.defectCode,
        quantity: r.quantity,
        disposition: r.disposition,
        notes: r.notes,
        createdAt: iso(r.createdAt),
      })),
    };
  }

  private async payrollReport(organizationId: string, branchId: string, from: string, to: string) {
    const entries = await this.db
      .select()
      .from(embroideryPieceRateEntries)
      .where(
        and(
          eq(embroideryPieceRateEntries.organizationId, organizationId),
          eq(embroideryPieceRateEntries.branchId, branchId),
          gte(embroideryPieceRateEntries.workDate, from),
          lte(embroideryPieceRateEntries.workDate, to),
        ),
      );
    const operators = await this.operatorWiseReport(organizationId, branchId, from, to);
    return {
      kind: "payroll",
      from,
      to,
      totals: {
        pieceRatePkr: entries.reduce((s, e) => s + e.amountPkr, 0),
        dailyWagePkr: operators.totals.wagePkr,
      },
      pieceRate: entries.map((e) => ({
        workDate: e.workDate,
        pieces: e.pieces,
        ratePkr: e.ratePkr,
        amountPkr: e.amountPkr,
      })),
      operators: operators.rows,
    };
  }

  private async sessionExpectedCash(organizationId: string, sessionId: string, opening: number) {
    const rows = await this.db
      .select()
      .from(factoryCashMovements)
      .where(
        and(
          eq(factoryCashMovements.organizationId, organizationId),
          eq(factoryCashMovements.sessionId, sessionId),
        ),
      );
    return rows.reduce((sum, r) => sum + inOutSign(r.type) * r.amountPkr, opening);
  }

  private async billCollectedPkr(organizationId: string, billId: string) {
    const rows = await this.db
      .select()
      .from(factoryJobBillCollections)
      .where(
        and(
          eq(factoryJobBillCollections.organizationId, organizationId),
          eq(factoryJobBillCollections.billId, billId),
        ),
      );
    return rows.reduce((s, r) => s + r.amountPkr, 0);
  }

  private async userNameMap(organizationId: string) {
    void organizationId;
    const rows = await this.db.select({ id: users.id, name: users.name, email: users.email }).from(users);
    return new Map(rows.map((r) => [r.id, r.name || r.email]));
  }

  private mapSession(r: typeof factoryCashSessions.$inferSelect) {
    return {
      id: r.id,
      branchId: r.branchId,
      openedByUserId: r.openedByUserId,
      closedByUserId: r.closedByUserId,
      openedAt: iso(r.openedAt),
      closedAt: iso(r.closedAt),
      openingFloatPkr: r.openingFloatPkr,
      countedCashPkr: r.countedCashPkr,
      expectedCashPkr: r.expectedCashPkr,
      overShortPkr: r.overShortPkr,
      status: r.status,
      notes: r.notes,
    };
  }

  private mapMovement(
    r: typeof factoryCashMovements.$inferSelect,
    partyName: string | null | undefined,
    userLabel: string | null | undefined,
  ) {
    return {
      id: r.id,
      sessionId: r.sessionId,
      movementDate: r.movementDate,
      type: r.type,
      amountPkr: r.amountPkr,
      reason: r.reason,
      partyId: r.partyId,
      partyName: partyName ?? null,
      jobBillId: r.jobBillId,
      createdByUserId: r.createdByUserId,
      createdByName: userLabel ?? null,
      createdAt: iso(r.createdAt),
    };
  }
}
