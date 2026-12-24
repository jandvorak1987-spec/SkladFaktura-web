import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Ban,
  CheckCircle2,
  Landmark,
  Link2,
  Loader2,
  Mail,
  Receipt,
  RefreshCw,
  Upload,
  Wand2,
  X,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import type { StatementImportPreview } from '../lib/bankParser';
import {
  autoMatchUnmatchedTransactionsByVs,
  ignoreBankTransaction,
  importAndMatchBankTransactions,
  loadOrMigrateCompanyFioToken,
  pairTransactionToInvoice,
} from '../lib/firestoreService';
import { pairOutgoingTransactionToExpense } from '../lib/expenseService';
import { formatCzk, formatDateCz, getCompanyPalette, round2 } from '../lib/format';
import type { BankMatchStatus, BankTransaction, Expense, Invoice } from '../types';

type FilterStatus = 'ALL' | BankMatchStatus;

interface BankMatchingViewProps {
  initialFile?: File | null;
  onConsumeInitialFile?: () => void;
}

export function BankMatchingView({
  initialFile,
  onConsumeInitialFile,
}: BankMatchingViewProps = {}) {
  const {
    workspace,
    userEmail,
    isCurrentUserAdmin,
    activeCompany,
    invoices,
    expenses,
    expensesStorageMode,
    setLocalExpensesState,
    bankTransactions,
    bankWindowDays,
    loadOlderBankTransactions,
    fetchFioTransactions,
    notify,
    isReadOnlyAccountant,
  } = useApp();

  const palette = getCompanyPalette(activeCompany?.accentIndex);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const consumedFileRef = useRef<File | null>(null);

  const [statusFilter, setStatusFilter] = useState<FilterStatus>('ALL');
  const [syncingFio, setSyncingFio] = useState(false);
  const [fioToken, setFioToken] = useState('');
  const [fioTokenLoaded, setFioTokenLoaded] = useState(false);
  const [autoMatching, setAutoMatching] = useState(false);
  const [importingPreview, setImportingPreview] = useState(false);

  const [preview, setPreview] = useState<StatementImportPreview | null>(null);
  const [avizoOpen, setAvizoOpen] = useState(false);
  const [avizoText, setAvizoText] = useState('');
  const [pairingTx, setPairingTx] = useState<BankTransaction | null>(null);
  const [pairingBusy, setPairingBusy] = useState(false);

  const activeCompanyRef = useRef(activeCompany);
  activeCompanyRef.current = activeCompany;

  useEffect(() => {
    setFioToken('');
    setFioTokenLoaded(false);
    const company = activeCompanyRef.current;
    if (!workspace || !company || !isCurrentUserAdmin) return;
    let active = true;
    loadOrMigrateCompanyFioToken(workspace, company, userEmail)
      .then(({ token, migrated }) => {
        if (!active) return;
        setFioToken(token);
        setFioTokenLoaded(true);
        if (migrated) {
          notify('Fio API token byl přesunut do chráněného úložiště administrátora.', 'info');
        }
      })
      .catch((err) => {
        if (!active) return;
        setFioTokenLoaded(true);
        notify(
          err instanceof Error
            ? err.message
            : 'Nepodařilo se načíst Fio API token z chráněného úložiště.',
          'error'
        );
      });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace?.id, activeCompany?.id, isCurrentUserAdmin, userEmail]);

  const companyTx = useMemo(
    () => bankTransactions.filter((t) => !activeCompany || t.companyId === activeCompany.id),
    [bankTransactions, activeCompany]
  );

  const unpaidCompanyInvoices = useMemo(
    () =>
      invoices.filter(
        (i) => (!activeCompany || i.companyId === activeCompany.id) && i.status === 'ISSUED'
      ),
    [invoices, activeCompany]
  );

  const unpaidCompanyExpenses = useMemo(
    () =>
      expenses.filter(
        (e) => (!activeCompany || e.companyId === activeCompany.id) && e.status === 'UNPAID'
      ),
    [expenses, activeCompany]
  );

  const filteredTx = useMemo(() => {
    if (statusFilter === 'ALL') return companyTx;
    return companyTx.filter((t) => t.matchStatus === statusFilter);
  }, [companyTx, statusFilter]);

  const counts = useMemo(() => {
    return {
      all: companyTx.length,
      unmatched: companyTx.filter((t) => t.matchStatus === 'UNMATCHED').length,
      matched: companyTx.filter((t) => t.matchStatus === 'MATCHED').length,
      ignored: companyTx.filter((t) => t.matchStatus === 'IGNORED').length,
    };
  }, [companyTx]);

  const handleFioSync = async () => {
    if (isReadOnlyAccountant) return;
    if (!workspace || !activeCompany) return;
    if (!isCurrentUserAdmin) {
      notify('Synchronizaci přes Fio API spouští administrátor.', 'info');
      return;
    }
    setSyncingFio(true);
    try {
      let token = fioToken.trim();
      if (!fioTokenLoaded) {
        const res = await loadOrMigrateCompanyFioToken(workspace, activeCompany, userEmail);
        token = res.token.trim();
        setFioToken(token);
        setFioTokenLoaded(true);
        if (res.migrated) {
          notify('Fio API token byl přesunut do chráněného úložiště administrátora.', 'info');
        }
      }
      if (!token) {
        notify(
          'V nastavení firmy chybí Fio API token. Doplňte jej v Nastavení → Firemní údaje.',
          'error'
        );
        return;
      }
      const parsed = await fetchFioTransactions(token, 30);
      const existingIds = new Set(companyTx.map((t) => t.externalId));
      const fresh = parsed.filter((tx) => !existingIds.has(tx.externalId));
      if (fresh.length === 0) {
        notify('Fio banka neobsahuje žádné nové pohyby za posledních 30 dní.', 'info');
        return;
      }
      const { importedCount, matchedCount } = await importAndMatchBankTransactions({
        workspace,
        companyId: activeCompany.id,
        newTransactions: fresh,
        unpaidCompanyInvoices,
      });
      notify(
        `Načteno ${importedCount} nových pohybů z Fio banky, automaticky spárováno ${matchedCount} faktur.`
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Synchronizace s Fio selhala.', 'error');
    } finally {
      setSyncingFio(false);
    }
  };

  const processStatementFile = async (file: File) => {
    if (!activeCompany) return;

    try {
      const [buffer, { decodeBankFileBuffer, buildStatementImportPreview }] = await Promise.all([
        file.arrayBuffer(),
        import('../lib/bankParser'),
      ]);
      const rawContent = decodeBankFileBuffer(buffer, file.name);
      const result = buildStatementImportPreview({
        rawContent,
        fileName: file.name,
        companyId: activeCompany.id,
        existingTransactions: companyTx,
        unpaidCompanyInvoices,
        unpaidCompanyExpenses,
      });
      if (result.totalParsed === 0) {
        notify(
          'V souboru nebyly rozpoznány žádné transakce (.gpc / .abo / .csv / MT940 .sta / CAMT.053 .xml).',
          'error'
        );
        return;
      }
      setPreview(result);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Načtení výpisu selhalo.', 'error');
    }
  };

  const handleStatementFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';
    await processStatementFile(file);
  };

  useEffect(() => {
    if (!initialFile || !activeCompany || isReadOnlyAccountant) return;
    if (consumedFileRef.current === initialFile) return;
    consumedFileRef.current = initialFile;
    onConsumeInitialFile?.();
    void processStatementFile(initialFile);
  }, [initialFile, activeCompany, isReadOnlyAccountant]);

  const handleParseAvizo = async () => {
    if (isReadOnlyAccountant) return;
    if (!activeCompany || !avizoText.trim()) return;
    try {
      const { buildStatementImportPreview } = await import('../lib/bankParser');
      const result = buildStatementImportPreview({
        rawContent: avizoText,
        fileName: 'bankovni_avizo.txt',
        companyId: activeCompany.id,
        existingTransactions: companyTx,
        unpaidCompanyInvoices,
        unpaidCompanyExpenses,
        forceFormat: 'AVIZO',
      });
      if (result.totalParsed === 0) {
        notify(
          'V textu avíza se nepodařilo rozpoznat částku. Zkontrolujte, zda text obsahuje částku (např. 12 500,00 CZK) a ideálně VS.',
          'error'
        );
        return;
      }
      setAvizoOpen(false);
      setAvizoText('');
      setPreview(result);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Rozpoznání avíza selhalo.', 'error');
    }
  };

  const handleConfirmPreviewImport = async () => {
    if (isReadOnlyAccountant) return;
    if (!workspace || !activeCompany || !preview) return;
    if (preview.newTransactions.length === 0) {
      notify('Všechny pohyby v tomto výpisu už byly importovány dříve.', 'info');
      setPreview(null);
      return;
    }
    setImportingPreview(true);
    try {
      const { importedCount, matchedCount } = await importAndMatchBankTransactions({
        workspace,
        companyId: activeCompany.id,
        newTransactions: preview.newTransactions,
        unpaidCompanyInvoices,
      });

      const formatLabel =
        preview.format === 'MT940'
          ? 'MT940'
          : preview.format === 'CAMT053'
            ? 'CAMT.053 XML'
            : preview.format === 'GATEWAY_CSV'
              ? 'Platební brána CSV'
              : preview.format === 'AVIZO'
                ? 'E-mail avízo'
                : preview.format;

      notify(
        `Importováno ${importedCount} pohybů (${formatLabel}), spárováno ${matchedCount} vydaných faktur.${
          preview.autoMatchedExpensesCount > 0
            ? ` Klikněte na „Spárovat podle VS“ pro dopárování ${preview.autoMatchedExpensesCount} nákladů.`
            : ''
        }`
      );
      setPreview(null);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Import výpisu selhal.', 'error');
    } finally {
      setImportingPreview(false);
    }
  };

  const handleAutoMatchUnmatched = async () => {
    if (isReadOnlyAccountant) return;
    if (!workspace) return;
    setAutoMatching(true);
    try {
      const unmatched = companyTx.filter((t) => t.matchStatus === 'UNMATCHED');
      const matchedInvoices = await autoMatchUnmatchedTransactionsByVs({
        workspaceId: workspace.id,
        unmatchedTransactions: unmatched,
        unpaidCompanyInvoices,
      });

      let matchedExpenses = 0;
      const { findBestMatchingExpense } = await import('../lib/bankParser');
      const remainingExpenses = [...unpaidCompanyExpenses];
      for (const tx of unmatched) {
        if (tx.amount >= 0) continue;
        const match = findBestMatchingExpense(tx, remainingExpenses);
        if (!match) continue;
        const res = await pairOutgoingTransactionToExpense({
          workspace,
          tx,
          expense: match,
          preferLocalFallback: expensesStorageMode === 'local',
        });
        if (!res.savedToCloud) {
          setLocalExpensesState((prev) =>
            prev.map((item) => (item.id === res.expense.id ? res.expense : item))
          );
        }
        const idx = remainingExpenses.findIndex((e) => e.id === match.id);
        if (idx >= 0) remainingExpenses.splice(idx, 1);
        matchedExpenses += 1;
      }

      if (matchedInvoices > 0 || matchedExpenses > 0) {
        notify(
          `Automaticky spárováno: ${matchedInvoices} vydaných faktur a ${matchedExpenses} přijatých nákladů.`
        );
      } else {
        notify('Nenalezeny žádné další shody podle variabilního symbolu ani částky.', 'info');
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Automatické párování selhalo.', 'error');
    } finally {
      setAutoMatching(false);
    }
  };

  const handleManualPair = async (invoice: Invoice) => {
    if (isReadOnlyAccountant) return;
    if (!workspace || !pairingTx) return;
    setPairingBusy(true);
    try {
      await pairTransactionToInvoice({
        workspaceId: workspace.id,
        tx: pairingTx,
        invoice,
      });
      notify(`Platba spárována s fakturou ${invoice.invoiceNumber}.`);
      setPairingTx(null);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Ruční spárování selhalo.', 'error');
    } finally {
      setPairingBusy(false);
    }
  };

  const handleManualPairExpense = async (expense: Expense) => {
    if (isReadOnlyAccountant) return;
    if (!workspace || !pairingTx) return;
    setPairingBusy(true);
    try {
      const res = await pairOutgoingTransactionToExpense({
        workspace,
        tx: pairingTx,
        expense,
        preferLocalFallback: expensesStorageMode === 'local',
      });
      if (!res.savedToCloud) {
        setLocalExpensesState((prev) =>
          prev.map((item) => (item.id === res.expense.id ? res.expense : item))
        );
      }
      notify(`Odchozí platba spárována s nákladem ${expense.documentNumber || expense.supplierName}.`);
      setPairingTx(null);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Spárování s nákladem selhalo.', 'error');
    } finally {
      setPairingBusy(false);
    }
  };

  const handleIgnore = async (tx: BankTransaction) => {
    if (isReadOnlyAccountant) return;
    if (!workspace) return;
    try {
      await ignoreBankTransaction(workspace.id, tx.id);
      notify('Pohyb označen jako ignorovaný.', 'info');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Akce se nezdařila.', 'error');
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div>
          <p className="text-xs font-medium uppercase tracking-wider text-slate-500">
            Banka a úhrady · {activeCompany?.name}
          </p>
          <h1 className="text-2xl font-bold text-slate-900 mt-1">Párování plateb</h1>
          <p className="text-sm text-slate-500 mt-0.5">
            {activeCompany?.bankAccount || 'Doplňte číslo účtu v nastavení'}
            {activeCompany?.lastBankSyncAt && ` · Poslední synchronizace ${activeCompany.lastBankSyncAt}`}
          </p>
          {bankWindowDays !== null && (
            <p className="text-xs text-slate-500 mt-1">
              Zobrazují se transakce za posledních {bankWindowDays} dní.{' '}
              <button
                type="button"
                onClick={loadOlderBankTransactions}
                className="font-medium text-slate-700 underline underline-offset-2 hover:text-slate-900"
              >
                Načíst starší
              </button>
            </p>
          )}
        </div>

        {!isReadOnlyAccountant && (
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={fileInputRef}
            type="file"
            accept=".gpc,.abo,.csv,.txt,.sta,.mt940,.xml"
            onChange={handleStatementFile}
            className="hidden"
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            title="Podporuje ABO/GPC, CSV bank i platebních bran (Stripe, Comgate, GoPay), SWIFT MT940 (.sta) a ISO 20022 CAMT.053 (.xml)"
            className="inline-flex items-center gap-2 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg whitespace-nowrap"
          >
            <Upload className="w-4 h-4" />
            Nahrát výpis (GPC / CSV / MT940 / CAMT)
          </button>
          <button
            type="button"
            onClick={() => setAvizoOpen(true)}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg whitespace-nowrap"
          >
            <Mail className="w-4 h-4" />
            Vložit bankovní avízo
          </button>
          <button
            type="button"
            onClick={handleAutoMatchUnmatched}
            disabled={autoMatching || counts.unmatched === 0}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-50 rounded-lg whitespace-nowrap"
          >
            {autoMatching ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Wand2 className="w-4 h-4" />
            )}
            Spárovat podle VS
          </button>
          <button
            type="button"
            onClick={handleFioSync}
            disabled={syncingFio || !isCurrentUserAdmin}
            title={
              isCurrentUserAdmin
                ? 'Stáhnout bankovní pohyby za posledních 30 dní přes Fio API'
                : 'Synchronizaci přes Fio API spouští administrátor.'
            }
            style={{ backgroundColor: palette.primary }}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white rounded-lg hover:opacity-95 disabled:opacity-50 whitespace-nowrap"
          >
            {syncingFio ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <RefreshCw className="w-4 h-4" />
            )}
            Stáhnout Fio API (30 dní)
          </button>
        </div>
        )}
      </div>

      {!isCurrentUserAdmin && (
        <div className="bg-slate-50 border border-slate-200 rounded-xl px-4 py-3 text-xs text-slate-600">
          Synchronizaci pohybů přes Fio API spouští administrátor. Výpis můžete kdykoli nahrát
          ručně (ABO/GPC, CSV, MT940, CAMT.053) nebo vložit bankovní avízo.
        </div>
      )}

      {/* Filter bar */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex items-center bg-slate-100 p-0.5 rounded-lg border border-slate-200">
          {(
            [
              ['ALL', `Vše (${counts.all})`],
              ['UNMATCHED', `Nespárované (${counts.unmatched})`],
              ['MATCHED', `Spárované (${counts.matched})`],
              ['IGNORED', `Ignorované (${counts.ignored})`],
            ] as [FilterStatus, string][]
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setStatusFilter(id)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                statusFilter === id
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <p className="text-xs text-slate-500 tabular-nums">
          Neuhrazené faktury: <strong className="text-slate-900">{unpaidCompanyInvoices.length}</strong>
          {' · '}
          Neuhrazené náklady: <strong className="text-slate-900">{unpaidCompanyExpenses.length}</strong>
        </p>
      </div>

      {/* Preview box for uploaded statement */}
      {preview && (
        <div className="bg-white border border-slate-300 rounded-xl overflow-hidden">
          <div className="p-4 bg-slate-50 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Náhled výpisu: {preview.fileName} ({preview.format})
              </h3>
              <p className="text-xs text-slate-600 mt-0.5 tabular-nums">
                Celkem {preview.totalParsed} pohybů · {preview.newTransactions.length} nových ·{' '}
                {preview.duplicateCount} duplicit · {preview.autoMatchedCount} faktur a{' '}
                {preview.autoMatchedExpensesCount} nákladů ke spárování
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setPreview(null)}
                className="px-3 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900"
              >
                Zrušit
              </button>
              <button
                type="button"
                onClick={handleConfirmPreviewImport}
                disabled={importingPreview || preview.newTransactions.length === 0}
                style={{ backgroundColor: palette.primary }}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-medium text-white rounded-lg disabled:opacity-50"
              >
                {importingPreview ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
                Importovat a spárovat ({preview.newTransactions.length})
              </button>
            </div>
          </div>

          <div className="max-h-72 overflow-y-auto divide-y divide-slate-100 text-xs">
            {preview.rows.map((row, idx) => (
              <div
                key={`${row.transaction.externalId}-${idx}`}
                className={`px-4 py-2.5 flex items-center justify-between gap-4 ${
                  row.isDuplicate ? 'opacity-45 bg-slate-50' : ''
                }`}
              >
                <div className="min-w-0">
                  <p className="font-medium text-slate-900 truncate">
                    {row.transaction.counterpartyName || row.transaction.counterpartyAccount || 'Bankovní pohyb'}
                  </p>
                  <p className="text-slate-500 tabular-nums">
                    {formatDateCz(row.transaction.date)}
                    {row.transaction.variableSymbol && ` · VS ${row.transaction.variableSymbol}`}
                    {row.transaction.message && ` · ${row.transaction.message}`}
                  </p>
                </div>
                <div className="text-right shrink-0 tabular-nums">
                  <p
                    className={`font-semibold ${
                      row.transaction.amount >= 0 ? 'text-emerald-700' : 'text-slate-700'
                    }`}
                  >
                    {row.transaction.amount >= 0 ? '+' : ''}
                    {formatCzk(row.transaction.amount, row.transaction.currency)}
                  </p>
                  <p className="text-[11px]">
                    {row.isDuplicate ? (
                      <span className="text-slate-400">Již importováno</span>
                    ) : row.matchedInvoice ? (
                      <span className="text-emerald-700 font-medium">
                        Spáruje s FA {row.matchedInvoice.invoiceNumber}
                      </span>
                    ) : row.matchedExpense ? (
                      <span className="text-indigo-700 font-medium">
                        Shoda s nákladem {row.matchedExpense.documentNumber || row.matchedExpense.supplierName}
                      </span>
                    ) : (
                      <span className="text-slate-500">Nový pohyb</span>
                    )}
                  </p>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Transactions table */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        {filteredTx.length === 0 ? (
          <div className="p-12 text-center">
            <Landmark className="w-8 h-8 text-slate-300 mx-auto" />
            <p className="mt-3 text-sm font-medium text-slate-900">Žádné bankovní pohyby</p>
            <p className="mt-1 text-xs text-slate-500">
              {isCurrentUserAdmin
                ? 'Stáhněte pohyby přes Fio API nebo nahrajte výpis ve formátu ABO/GPC či CSV.'
                : 'Nahrajte výpis ve formátu ABO/GPC či CSV. Synchronizaci přes Fio API spouští administrátor.'}
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  <th className="py-3 px-4">Datum</th>
                  <th className="py-3 px-4">Protiúčet / Zpráva</th>
                  <th className="py-3 px-4">VS</th>
                  <th className="py-3 px-4 text-right">Částka</th>
                  <th className="py-3 px-4">Stav párování</th>
                  {!isReadOnlyAccountant && <th className="py-3 px-4 text-right">Akce</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {filteredTx.map((tx) => (
                  <tr key={tx.id} className="hover:bg-slate-50/60">
                    <td className="py-3 px-4 text-xs text-slate-600 tabular-nums whitespace-nowrap">
                      {formatDateCz(tx.date)}
                      <p className="text-[11px] text-slate-400">{tx.source}</p>
                    </td>
                    <td className="py-3 px-4 max-w-sm">
                      <p className="font-medium text-slate-900 truncate">
                        {tx.counterpartyName || tx.counterpartyAccount || 'Bez označení'}
                      </p>
                      <p className="text-xs text-slate-500 truncate">
                        {tx.counterpartyAccount}
                        {tx.message ? ` · ${tx.message}` : ''}
                      </p>
                    </td>
                    <td className="py-3 px-4 font-mono text-xs text-slate-700 tabular-nums">
                      {tx.variableSymbol || '—'}
                    </td>
                    <td
                      className={`py-3 px-4 text-right font-semibold tabular-nums whitespace-nowrap ${
                        tx.amount >= 0 ? 'text-emerald-700' : 'text-slate-700'
                      }`}
                    >
                      {tx.amount >= 0 ? '+' : ''}
                      {formatCzk(tx.amount, tx.currency)}
                    </td>
                    <td className="py-3 px-4 text-xs">
                      {tx.matchStatus === 'MATCHED' ? (
                        <span className="inline-flex items-center gap-1 text-emerald-700 font-medium">
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          {tx.matchedInvoiceNumber?.startsWith('NÁKLAD')
                            ? tx.matchedInvoiceNumber
                            : `FA ${tx.matchedInvoiceNumber}`}
                        </span>
                      ) : tx.matchStatus === 'IGNORED' ? (
                        <span className="text-slate-400">Ignorováno</span>
                      ) : (
                        <span className="text-amber-700 font-medium">Nespárováno</span>
                      )}
                    </td>
                    {!isReadOnlyAccountant && (
                    <td className="py-3 px-4 text-right whitespace-nowrap">
                      {tx.matchStatus === 'UNMATCHED' && (
                        <div className="inline-flex items-center gap-1">
                          {tx.amount > 0 ? (
                            <button
                              type="button"
                              onClick={() => setPairingTx(tx)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-md"
                            >
                              <Link2 className="w-3.5 h-3.5" />
                              Spárovat FA
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setPairingTx(tx)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-indigo-800 bg-indigo-50 border border-indigo-200 hover:bg-indigo-100 rounded-md"
                            >
                              <Receipt className="w-3.5 h-3.5" />
                              Spárovat náklad
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleIgnore(tx)}
                            title="Ignorovat pohyb"
                            className="p-1.5 text-slate-400 hover:text-slate-700 rounded-md"
                          >
                            <Ban className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      )}
                    </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Modal: Paste Bank Email Avízo */}
      {avizoOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="w-full max-w-lg bg-white border border-slate-200 rounded-xl p-6 space-y-4">
            <div className="flex items-start justify-between gap-3 border-b border-slate-100 pb-3">
              <div>
                <h3 className="text-base font-semibold text-slate-900">
                  Vložit bankovní e-mail avízo
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Podporuje české banky (ČSOB, KB, ČS, Raiffeisenbank, Moneta, Air Bank, Creditas)
                </p>
              </div>
              <button
                type="button"
                onClick={() => setAvizoOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-700"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <textarea
              rows={8}
              value={avizoText}
              onChange={(e) => setAvizoText(e.target.value)}
              placeholder="Zkopírujte sem text notifikačního e-mailu z banky (částka, datum, variabilní symbol, protiúčet)…"
              className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg"
            />
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setAvizoOpen(false)}
                className="px-4 py-2 text-xs font-medium text-slate-600 hover:text-slate-900"
              >
                Zrušit
              </button>
              <button
                type="button"
                disabled={!avizoText.trim()}
                onClick={handleParseAvizo}
                style={{ backgroundColor: palette.primary }}
                className="px-4 py-2 text-xs font-medium text-white rounded-lg disabled:opacity-50"
              >
                Rozpoznat platbu
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Manual Pairing (Incoming -> Invoices, Outgoing -> Expenses) */}
      {pairingTx && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="w-full max-w-lg bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="p-5 border-b border-slate-100 flex items-start justify-between gap-4">
              <div>
                <h3 className="text-base font-semibold text-slate-900">
                  {pairingTx.amount >= 0
                    ? 'Ruční spárování příchozí platby s fakturou'
                    : 'Ruční spárování odchozí platby s nákladem'}
                </h3>
                <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                  {pairingTx.counterpartyName || pairingTx.counterpartyAccount} ·{' '}
                  <strong className={pairingTx.amount >= 0 ? 'text-emerald-700' : 'text-slate-900'}>
                    {pairingTx.amount >= 0 ? '+' : ''}
                    {formatCzk(pairingTx.amount, pairingTx.currency)}
                  </strong>
                  {pairingTx.variableSymbol ? ` · VS ${pairingTx.variableSymbol}` : ''}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPairingTx(null)}
                className="p-1 text-slate-400 hover:text-slate-700"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="max-h-96 overflow-y-auto divide-y divide-slate-100">
              {pairingTx.amount >= 0 ? (
                unpaidCompanyInvoices.length === 0 ? (
                  <div className="p-8 text-center text-sm text-slate-500">
                    Aktivní firma nemá žádné neuhrazené faktury ke spárování.
                  </div>
                ) : (
                  unpaidCompanyInvoices.map((inv) => {
                    const remaining = round2(Math.max(0, inv.totalWithVat - inv.paidAmount));
                    return (
                      <button
                        key={inv.id}
                        type="button"
                        disabled={pairingBusy}
                        onClick={() => handleManualPair(inv)}
                        className="w-full text-left px-5 py-3.5 hover:bg-slate-50 flex items-center justify-between gap-4 transition-colors"
                      >
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-slate-900 truncate">
                            {inv.clientName}
                          </p>
                          <p className="text-xs text-slate-500 tabular-nums">
                            <span className="font-mono text-slate-700">{inv.invoiceNumber}</span> · VS{' '}
                            {inv.variableSymbol} · Splatnost {formatDateCz(inv.dueDate)}
                          </p>
                        </div>
                        <div className="text-right shrink-0 tabular-nums">
                          <p className="text-sm font-semibold text-slate-900">
                            {formatCzk(remaining, inv.currency)}
                          </p>
                          <p className="text-[11px] text-slate-400">Zbývá uhradit</p>
                        </div>
                      </button>
                    );
                  })
                )
              ) : unpaidCompanyExpenses.length === 0 ? (
                <div className="p-8 text-center text-sm text-slate-500">
                  Aktivní firma nemá žádné neuhrazené přijaté náklady ke spárování.
                </div>
              ) : (
                unpaidCompanyExpenses.map((exp) => (
                  <button
                    key={exp.id}
                    type="button"
                    disabled={pairingBusy}
                    onClick={() => handleManualPairExpense(exp)}
                    className="w-full text-left px-5 py-3.5 hover:bg-slate-50 flex items-center justify-between gap-4 transition-colors"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-slate-900 truncate">
                        {exp.supplierName}
                      </p>
                      <p className="text-xs text-slate-500 tabular-nums">
                        <span className="font-mono text-slate-700">
                          {exp.documentNumber || 'Bez čísla'}
                        </span>
                        {exp.variableSymbol ? ` · VS ${exp.variableSymbol}` : ''} · Splatnost{' '}
                        {formatDateCz(exp.dueDate)}
                      </p>
                    </div>
                    <div className="text-right shrink-0 tabular-nums">
                      <p className="text-sm font-semibold text-slate-900">
                        {formatCzk(exp.totalWithVat, exp.currency)}
                      </p>
                      <p className="text-[11px] text-slate-400">K úhradě</p>
                    </div>
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
