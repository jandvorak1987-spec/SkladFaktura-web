import React, { useMemo } from 'react';
import { ArrowDownLeft, ArrowRight, ArrowUpRight, CheckCircle2 } from 'lucide-react';
import { daysUntilDue, formatCzk, formatDateCz, round2 } from '../lib/format';
import type { AppSection, Expense, Invoice } from '../types';

interface DashboardAgingForecastProps {
  invoices: Invoice[];
  expenses: Expense[];
  onNavigate: (section: AppSection) => void;
}

interface AgingBucket {
  id: 'current' | '1-30' | '31-60' | '61+';
  label: string;
  count: number;
  amountCzk: number;
  barClass: string;
  textClass: string;
}

interface OverdueDebtor {
  clientName: string;
  count: number;
  maxOverdueDays: number;
  amountCzk: number;
}

interface UpcomingCashItem {
  id: string;
  kind: 'INVOICE' | 'EXPENSE';
  counterparty: string;
  docNumber: string;
  dueDate: string;
  diffDays: number;
  amountCzk: number;
}

function toCzk(amount: number, currency?: string, exchangeRate?: number): number {
  const fx = currency && currency.toUpperCase() !== 'CZK' ? Number(exchangeRate || 1) || 1 : 1;
  return round2(amount * fx);
}

export function DashboardAgingForecast({
  invoices,
  expenses,
  onNavigate,
}: DashboardAgingForecastProps) {
  const aging = useMemo(() => {
    const buckets: Record<AgingBucket['id'], AgingBucket> = {
      current: {
        id: 'current',
        label: 'V termínu splatnosti',
        count: 0,
        amountCzk: 0,
        barClass: 'bg-emerald-600',
        textClass: 'text-slate-700',
      },
      '1-30': {
        id: '1-30',
        label: '1–30 dní po splatnosti',
        count: 0,
        amountCzk: 0,
        barClass: 'bg-amber-500',
        textClass: 'text-amber-700',
      },
      '31-60': {
        id: '31-60',
        label: '31–60 dní po splatnosti',
        count: 0,
        amountCzk: 0,
        barClass: 'bg-orange-500',
        textClass: 'text-orange-700',
      },
      '61+': {
        id: '61+',
        label: '61+ dní po splatnosti',
        count: 0,
        amountCzk: 0,
        barClass: 'bg-red-600',
        textClass: 'text-red-700',
      },
    };

    const debtorMap = new Map<string, OverdueDebtor>();
    let totalOpenCzk = 0;
    let totalOverdueCzk = 0;
    let overdueCount = 0;

    for (const inv of invoices) {
      if (inv.status !== 'ISSUED') continue;
      if (inv.documentType === 'QUOTE') continue;
      const remainingOrig = Math.max(0, round2(inv.totalWithVat - inv.paidAmount));
      if (remainingOrig <= 0) continue;

      const remainingCzk = toCzk(remainingOrig, inv.currency, inv.exchangeRate);
      const diff = daysUntilDue(inv.dueDate);
      const overdueDays = diff !== null && diff < 0 ? Math.abs(diff) : 0;

      totalOpenCzk += remainingCzk;

      let bucketId: AgingBucket['id'] = 'current';
      if (overdueDays > 60) bucketId = '61+';
      else if (overdueDays > 30) bucketId = '31-60';
      else if (overdueDays > 0) bucketId = '1-30';

      buckets[bucketId].count += 1;
      buckets[bucketId].amountCzk = round2(buckets[bucketId].amountCzk + remainingCzk);

      if (overdueDays > 0) {
        totalOverdueCzk += remainingCzk;
        overdueCount += 1;
        const name = (inv.clientName || 'Bez názvu klienta').trim();
        const existing = debtorMap.get(name);
        if (existing) {
          existing.count += 1;
          existing.amountCzk = round2(existing.amountCzk + remainingCzk);
          existing.maxOverdueDays = Math.max(existing.maxOverdueDays, overdueDays);
        } else {
          debtorMap.set(name, {
            clientName: name,
            count: 1,
            maxOverdueDays: overdueDays,
            amountCzk: remainingCzk,
          });
        }
      }
    }

    const orderedBuckets: AgingBucket[] = [
      buckets.current,
      buckets['1-30'],
      buckets['31-60'],
      buckets['61+'],
    ];

    const topDebtors = Array.from(debtorMap.values())
      .sort((a, b) => b.amountCzk - a.amountCzk)
      .slice(0, 4);

    return {
      buckets: orderedBuckets,
      totalOpenCzk: round2(totalOpenCzk),
      totalOverdueCzk: round2(totalOverdueCzk),
      overdueCount,
      topDebtors,
    };
  }, [invoices]);

  const forecast = useMemo(() => {
    let incomingDue30 = 0;
    let incomingOverdue = 0;
    let outgoingDue30 = 0;
    let outgoingOverdue = 0;
    const upcoming: UpcomingCashItem[] = [];

    for (const inv of invoices) {
      if (inv.status !== 'ISSUED') continue;
      if (inv.documentType === 'QUOTE') continue;
      const remainingOrig = Math.max(0, round2(inv.totalWithVat - inv.paidAmount));
      if (remainingOrig <= 0) continue;

      const diff = daysUntilDue(inv.dueDate);
      if (diff === null || diff > 30) continue;

      const amountCzk = toCzk(remainingOrig, inv.currency, inv.exchangeRate);
      if (diff < 0) incomingOverdue += amountCzk;
      else incomingDue30 += amountCzk;

      upcoming.push({
        id: `inv_${inv.id}`,
        kind: 'INVOICE',
        counterparty: inv.clientName || 'Bez názvu klienta',
        docNumber: inv.invoiceNumber,
        dueDate: inv.dueDate,
        diffDays: diff,
        amountCzk,
      });
    }

    for (const exp of expenses) {
      if (exp.status !== 'UNPAID') continue;
      if (exp.documentType === 'CREDIT_NOTE') continue;
      if (exp.totalWithVat <= 0) continue;

      const diff = daysUntilDue(exp.dueDate);
      if (diff === null || diff > 30) continue;

      const amountCzk = toCzk(exp.totalWithVat, exp.currency, exp.exchangeRate);
      if (diff < 0) outgoingOverdue += amountCzk;
      else outgoingDue30 += amountCzk;

      upcoming.push({
        id: `exp_${exp.id}`,
        kind: 'EXPENSE',
        counterparty: exp.supplierName || 'Neznámý dodavatel',
        docNumber: exp.documentNumber || 'Náklad',
        dueDate: exp.dueDate,
        diffDays: diff,
        amountCzk,
      });
    }

    const totalIn = round2(incomingDue30 + incomingOverdue);
    const totalOut = round2(outgoingDue30 + outgoingOverdue);
    const netBalance = round2(totalIn - totalOut);

    upcoming.sort((a, b) => a.diffDays - b.diffDays || b.amountCzk - a.amountCzk);

    return {
      incomingDue30: round2(incomingDue30),
      incomingOverdue: round2(incomingOverdue),
      totalIn,
      outgoingDue30: round2(outgoingDue30),
      outgoingOverdue: round2(outgoingOverdue),
      totalOut,
      netBalance,
      upcoming: upcoming.slice(0, 5),
      totalUpcomingCount: upcoming.length,
    };
  }, [invoices, expenses]);

  return (
    <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
      {/* Left: Aging Report */}
      <section className="bg-white border border-slate-200 rounded-xl flex flex-col">
        <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Stárnutí pohledávek</h2>
            <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
              Otevřeno {formatCzk(aging.totalOpenCzk)}
              {' · '}
              <span className={aging.overdueCount > 0 ? 'text-red-600 font-medium' : ''}>
                Po splatnosti {formatCzk(aging.totalOverdueCzk)} ({aging.overdueCount})
              </span>
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('invoices')}
            className="text-xs font-medium text-slate-600 hover:text-slate-900 inline-flex items-center gap-1 shrink-0"
          >
            Faktury
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="p-5 space-y-3.5">
          {aging.buckets.map((bucket) => {
            const pct =
              aging.totalOpenCzk > 0
                ? Math.min(100, Math.round((bucket.amountCzk / aging.totalOpenCzk) * 100))
                : 0;
            return (
              <div key={bucket.id} className="space-y-1.5">
                <div className="flex items-baseline justify-between gap-3 text-xs">
                  <span className="font-medium text-slate-700">
                    {bucket.label}{' '}
                    <span className="text-slate-400 font-normal tabular-nums">
                      ({bucket.count})
                    </span>
                  </span>
                  <span className={`font-semibold tabular-nums ${bucket.amountCzk > 0 ? bucket.textClass : 'text-slate-400'}`}>
                    {formatCzk(bucket.amountCzk)}
                    {aging.totalOpenCzk > 0 && (
                      <span className="text-slate-400 font-normal ml-1.5">{pct} %</span>
                    )}
                  </span>
                </div>
                <div className="h-1.5 w-full bg-slate-100 rounded-sm overflow-hidden">
                  <div
                    className={`h-full rounded-sm transition-all ${bucket.barClass}`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
              </div>
            );
          })}
        </div>

        <div className="border-t border-slate-100 px-5 py-4 mt-auto">
          {aging.topDebtors.length === 0 ? (
            <div className="flex items-center gap-2 text-xs text-emerald-700 font-medium">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>Žádné faktury po splatnosti — všechny pohledávky jsou v termínu.</span>
            </div>
          ) : (
            <div className="space-y-2.5">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                Největší dlužníci po splatnosti
              </p>
              <div className="divide-y divide-slate-100">
                {aging.topDebtors.map((debtor) => (
                  <button
                    key={debtor.clientName}
                    type="button"
                    onClick={() => onNavigate('invoices')}
                    className="w-full py-2 first:pt-0 last:pb-0 flex items-center justify-between gap-3 text-left hover:bg-slate-50/80 rounded-md transition-colors"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-slate-900 truncate">
                        {debtor.clientName}
                      </p>
                      <p className="text-xs text-slate-500 tabular-nums">
                        {debtor.count} {debtor.count === 1 ? 'faktura' : debtor.count < 5 ? 'faktury' : 'faktur'}
                        {' · '}
                        <span className="text-red-600 font-medium">
                          až {debtor.maxOverdueDays} dní po splatnosti
                        </span>
                      </p>
                    </div>
                    <span className="text-sm font-semibold text-red-700 tabular-nums shrink-0">
                      {formatCzk(debtor.amountCzk)}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Right: 30-Day Cashflow Forecast */}
      <section className="bg-white border border-slate-200 rounded-xl flex flex-col">
        <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900">30denní výhled cashflow</h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Splatné pohledávky vs. přijaté náklady v příštích 30 dnech (vč. po splatnosti)
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('expenses')}
            className="text-xs font-medium text-slate-600 hover:text-slate-900 inline-flex items-center gap-1 shrink-0"
          >
            Náklady
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* 3-metric hairline summary strip */}
        <div className="grid grid-cols-3 divide-x divide-slate-100 border-b border-slate-100">
          <div className="px-4 py-4">
            <p className="text-[11px] font-medium uppercase tracking-wider text-slate-500">
              Očekávané příjmy
            </p>
            <p className="mt-1.5 text-lg font-bold text-emerald-700 tabular-nums">
              +{formatCzk(forecast.totalIn)}
            </p>
            <p className="mt-0.5 text-[11px] text-slate-400 tabular-nums">
              {forecast.incomingOverdue > 0
                ? `z toho ${formatCzk(forecast.incomingOverdue)} po spl.`
                : 'vše v termínu'}
            </p>
          </div>

          <div className="px-4 py-4">
            <p className="text-[11px] font-medium uppercase tracking-wider text-slate-500">
              Plánované výdaje
            </p>
            <p className="mt-1.5 text-lg font-bold text-slate-900 tabular-nums">
              −{formatCzk(forecast.totalOut)}
            </p>
            <p className="mt-0.5 text-[11px] text-slate-400 tabular-nums">
              {forecast.outgoingOverdue > 0
                ? `z toho ${formatCzk(forecast.outgoingOverdue)} po spl.`
                : 'vše v termínu'}
            </p>
          </div>

          <div className="px-4 py-4">
            <p className="text-[11px] font-medium uppercase tracking-wider text-slate-500">
              Predikce salda
            </p>
            <p
              className={`mt-1.5 text-lg font-bold tabular-nums ${
                forecast.netBalance >= 0 ? 'text-emerald-700' : 'text-red-700'
              }`}
            >
              {forecast.netBalance >= 0 ? '+' : ''}
              {formatCzk(forecast.netBalance)}
            </p>
            <p className="mt-0.5 text-[11px] text-slate-400 tabular-nums">
              {forecast.totalUpcomingCount} otevřených položek
            </p>
          </div>
        </div>

        {/* Upcoming schedule */}
        <div className="p-5 flex-1 flex flex-col">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-2.5">
            Nejbližší splatnosti
          </p>
          {forecast.upcoming.length === 0 ? (
            <div className="flex-1 flex items-center justify-center py-6 text-xs text-slate-500">
              V příštích 30 dnech nečekají žádné neuhrazené faktury ani náklady.
            </div>
          ) : (
            <div className="divide-y divide-slate-100">
              {forecast.upcoming.map((item) => {
                const isIn = item.kind === 'INVOICE';
                const overdue = item.diffDays < 0;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onNavigate(isIn ? 'invoices' : 'expenses')}
                    className="w-full py-2.5 first:pt-0 last:pb-0 flex items-center justify-between gap-3 text-left hover:bg-slate-50/80 rounded-md transition-colors"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div
                        className={`w-7 h-7 rounded-md flex items-center justify-center shrink-0 ${
                          isIn
                            ? 'bg-emerald-50 text-emerald-700'
                            : 'bg-slate-100 text-slate-600'
                        }`}
                      >
                        {isIn ? (
                          <ArrowDownLeft className="w-3.5 h-3.5" />
                        ) : (
                          <ArrowUpRight className="w-3.5 h-3.5" />
                        )}
                      </div>
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-slate-900 truncate">
                          {item.counterparty}
                        </p>
                        <p className="text-xs text-slate-500 tabular-nums truncate">
                          <span className="font-mono text-slate-600">{item.docNumber}</span>
                          {' · '}
                          {overdue ? (
                            <span className="text-red-600 font-medium">
                              {Math.abs(item.diffDays)} dní po splatnosti
                            </span>
                          ) : item.diffDays === 0 ? (
                            <span className="text-amber-700 font-medium">Splatné dnes</span>
                          ) : (
                            `Splatnost ${formatDateCz(item.dueDate)} (za ${item.diffDays} d)`
                          )}
                        </p>
                      </div>
                    </div>
                    <span
                      className={`text-sm font-semibold tabular-nums shrink-0 ${
                        isIn ? 'text-emerald-700' : 'text-slate-800'
                      }`}
                    >
                      {isIn ? '+' : '−'}
                      {formatCzk(item.amountCzk)}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
