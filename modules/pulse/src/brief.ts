/**
 * @ozeno/pulse/brief — Anomaly detectors, daily brief & BYOK ports (specs/pulse.spec.md §3.4–3.5, AGPLv3)
 */

import { computeTrialBalance, openAmountAsOf, unexplainedPaid, type Invoice } from "@ozeno/accounting";
import type { JournalEntry, Money, SecurityContext, ZenblockDefinition } from "@ozeno/kernel";
import { z } from "zod";
import {
  computeProfitability,
  computePulseKpis,
  DEFAULT_PULSE_THRESHOLDS,
  replenishmentSuggestions,
  type PulseConfig,
  type PulseKpis,
  type PulseWindow,
} from "./kpis.js";
import { PulseQuerySpec } from "./pivot.js";
import { compareText, currencyKey, ledgerNet, sumByCurrency, type PulseSource } from "./source.js";

export type FindingSeverity = "critical" | "warning" | "info";

export type DetectorCode =
  | "ledger_unbalanced"
  | "overdue_receivables"
  | "overdue_payables"
  | "ar_concentration"
  | "margin_compression"
  | "ppv_spike"
  | "stockout_risk"
  | "pending_proposals"
  | "unreconciled_bank_lines"
  | "as_of_open_items";

export interface PulseFinding {
  readonly id: string;
  readonly code: DetectorCode;
  readonly severity: FindingSeverity;
  readonly message: string;
}

export interface SkippedDetector {
  readonly code: DetectorCode;
  readonly reason: string;
}

export interface DailyBrief {
  readonly asOfDate: string;
  readonly period: PulseWindow["period"];
  readonly epistemicState: "ozeno_jade";
  readonly kpis: PulseKpis;
  readonly findings: readonly PulseFinding[];
  readonly skipped: readonly SkippedDetector[];
}

const SEVERITY_RANK: Readonly<Record<FindingSeverity, number>> = { critical: 0, warning: 1, info: 2 };
const DAY_MS = 86_400_000;

const invoiceKey = (invoice: Invoice): string => `${invoice.currency}:${invoice.scale}`;

const toDay = (isoDate: string): number => Date.parse(`${isoDate}T00:00:00Z`) / DAY_MS;
const fromDay = (day: number): string => new Date(day * DAY_MS).toISOString().slice(0, 10);

/** Equal-length window ending the day before `period.from`. */
export function precedingPeriod(period: PulseWindow["period"]): PulseWindow["period"] {
  const from = toDay(period.from);
  const length = toDay(period.to) - from + 1;
  return { from: fromDay(from - length), to: fromDay(from - 1) };
}

export function buildDailyBrief(
  ctx: SecurityContext,
  source: PulseSource,
  config: PulseConfig,
  window: PulseWindow,
): DailyBrief {
  const kpis = computePulseKpis(ctx, source, config, window);
  const thresholds = { ...DEFAULT_PULSE_THRESHOLDS, ...config.thresholds };
  const { asOfDate, period } = window;
  const findings: PulseFinding[] = [];
  const skipped: SkippedDetector[] = [];
  const add = (code: DetectorCode, severity: FindingSeverity, subject: string, message: string): void => {
    findings.push({ id: `${code}:${subject}`, code, severity, message });
  };

  const ledgers = new Map<string, JournalEntry[]>();
  for (const entry of source.journalEntries) {
    if (entry.entryDate <= asOfDate) {
      const key = `${entry.currency}:${entry.lines[0]?.debit.scale ?? 0}`;
      ledgers.set(key, [...(ledgers.get(key) ?? []), entry]);
    }
  }
  for (const [key, entries] of ledgers) {
    if (!computeTrialBalance(entries).isBalanced) {
      add("ledger_unbalanced", "critical", key, `Trial balance ${key} does not balance`);
    }
  }

  const overdue = (
    code: "overdue_receivables" | "overdue_payables",
    direction: "customer_invoice" | "vendor_bill",
    totals: readonly Money[],
  ): void => {
    for (const total of totals) {
      const key = currencyKey(total);
      const oldestDays = source.invoices
        .filter((i) => i.direction === direction && invoiceKey(i) === key)
        .filter((i) => openAmountAsOf(i, asOfDate).minorUnits > 0n && (i.dueDate ?? i.issueDate) < asOfDate)
        .reduce((max, i) => Math.max(max, toDay(asOfDate) - toDay(i.dueDate ?? i.issueDate)), 0);
      if (total.minorUnits > 0n) {
        add(
          code,
          oldestDays > thresholds.overdueWarningDays ? "warning" : "info",
          key,
          `${key} overdue ${total.minorUnits} minor units, oldest ${oldestDays} days`,
        );
      }
    }
  };
  overdue("overdue_receivables", "customer_invoice", kpis.overdueAr);
  overdue("overdue_payables", "vendor_bill", kpis.overdueAp);

  const receivables = source.invoices.filter((i) => i.direction === "customer_invoice");
  for (const total of kpis.openAr) {
    const key = currencyKey(total);
    const parties = new Set(receivables.map((i) => i.partyId));
    for (const partyId of parties) {
      const [exposure] = sumByCurrency(
        receivables
          .filter((i) => i.partyId === partyId && invoiceKey(i) === key)
          .map((i) => openAmountAsOf(i, asOfDate))
          .filter((m) => m.minorUnits > 0n),
      );
      if (
        exposure !== undefined &&
        total.minorUnits > 0n &&
        exposure.minorUnits * 10_000n > total.minorUnits * BigInt(thresholds.arConcentrationBps)
      ) {
        add("ar_concentration", "warning", `${key}:${partyId}`, `Party ${partyId} exceeds AR concentration limit in ${key}`);
      }
    }
  }

  const previous = computeProfitability(source, config, precedingPeriod(period)).grossMarginBps;
  let comparedMargins = 0;
  for (const current of kpis.grossMarginBps) {
    const prior = previous.find((p) => p.currency === current.currency && p.scale === current.scale);
    if (current.bps === null || prior === undefined || prior.bps === null) {
      continue;
    }
    comparedMargins += 1;
    if (prior.bps - current.bps >= thresholds.marginCompressionBps) {
      add(
        "margin_compression",
        "warning",
        `${current.currency}:${current.scale}`,
        `Gross margin fell from ${prior.bps} to ${current.bps} bps`,
      );
    }
  }
  if (comparedMargins === 0) {
    skipped.push({ code: "margin_compression", reason: "No revenue in both the current and preceding period" });
  }

  const ppvAccount = config.purchasePriceVarianceAccountId;
  if (ppvAccount === undefined) {
    skipped.push({ code: "ppv_spike", reason: "No purchase price variance account configured" });
  } else {
    for (const ppv of ledgerNet(source.journalEntries, new Set([ppvAccount]), period.from, period.to)) {
      const key = currencyKey(ppv);
      const cogs = kpis.cogs.find((c) => currencyKey(c) === key)?.minorUnits ?? 0n;
      const magnitude = ppv.minorUnits < 0n ? -ppv.minorUnits : ppv.minorUnits;
      if (magnitude * 10_000n > (cogs > 0n ? cogs : 0n) * BigInt(thresholds.ppvSpikeBps)) {
        add("ppv_spike", "warning", key, `Net purchase price variance ${ppv.minorUnits} against COGS ${cogs} (${key})`);
      }
    }
  }

  const suggestions = replenishmentSuggestions(ctx, source);
  if (suggestions === null) {
    skipped.push({ code: "stockout_risk", reason: "Reorder rules not provided" });
  } else {
    for (const s of suggestions) {
      add("stockout_risk", "warning", s.ruleId, `Product ${s.productId} below minimum; suggest ${s.suggestedQty}`);
    }
  }

  if (kpis.pendingProposalCount > 0) {
    add("pending_proposals", "info", "all", `${kpis.pendingProposalCount} AI proposals awaiting review`);
  }
  if (kpis.unreconciledBankLineCount === null) {
    skipped.push({ code: "unreconciled_bank_lines", reason: "Bank statement lines not provided" });
  } else if (kpis.unreconciledBankLineCount > 0) {
    add("unreconciled_bank_lines", "info", "all", `${kpis.unreconciledBankLineCount} unreconciled bank lines`);
  }

  const undated = source.invoices.filter((i) => unexplainedPaid(i) > 0n).length;
  if (undated > 0) {
    skipped.push({
      code: "as_of_open_items",
      reason: `${undated} invoice(s) have payments without dates; counted as paid at every date`,
    });
  }

  findings.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || compareText(a.id, b.id));

  return Object.freeze({ asOfDate, period, epistemicState: "ozeno_jade", kpis, findings, skipped });
}

/* BYOK ports: no provider SDK; all model output stays Zenith Indigo. */

export interface PulseBriefNarrator {
  narrate(brief: DailyBrief): Promise<string>;
}

export interface PulseNLTranslator {
  translate(prompt: string): Promise<unknown>;
}

export async function narrateBrief(
  brief: DailyBrief,
  narrator: PulseBriefNarrator,
): Promise<{ readonly text: string; readonly epistemicState: "zenith_indigo" }> {
  const text = await narrator.narrate(structuredClone(brief));
  return Object.freeze({ text: z.string().parse(text), epistemicState: "zenith_indigo" });
}

export async function translatePulseQuery(
  prompt: string,
  translator: PulseNLTranslator,
): Promise<{ readonly spec: PulseQuerySpec; readonly epistemicState: "zenith_indigo" }> {
  const spec = PulseQuerySpec.parse(await translator.translate(prompt));
  return Object.freeze({ spec, epistemicState: "zenith_indigo" });
}

export const PULSE_ZENBLOCK: ZenblockDefinition = {
  name: "pulse",
  version: "1.0.0",
  schema: z.object({
    asOfDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  }),
  permissions: ["read", "audit"],
};
