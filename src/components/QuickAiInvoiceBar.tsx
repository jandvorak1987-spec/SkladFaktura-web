import React, { useMemo, useState } from 'react';
import {
  ArrowRight,
  Building2,
  Loader2,
  MapPin,
  Search,
  Sparkles,
  UserCheck,
  X,
} from 'lucide-react';
import { apiFetch } from '../lib/apiFetch';
import { useApp } from '../context/AppContext';
import { matchesFulltextQuery } from '../lib/priceBreakdown';
import type { AiInvoiceDraft, AresClientCandidate } from '../types';

interface QuickAiInvoiceBarProps {
  accentPrimary: string;
  onDraftReady: (draft: AiInvoiceDraft) => void;
  compact?: boolean;
}

const EXAMPLE_PROMPTS = [
  'Faktura pro Alza.cz za 5 ks zboží po 490 Kč bez DPH a dopravu 150 Kč, splatnost 14 dní',
  'Faktura pro Jana Nováka za konzultaci 8 hod po 1 200 Kč, splatnost 14 dní',
  'Prodejka hotově za 2 ks příslušenství po 350 Kč s DPH',
];

async function readJsonSafely<T>(resp: Response, endpointLabel: string): Promise<T> {
  const raw = await resp.text();
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`Server vrátil prázdnou odpověď (HTTP ${resp.status}).`);
  }
  if (trimmed.startsWith('<!') || trimmed.startsWith('<html') || trimmed.startsWith('<HTML')) {
    throw new Error(
      `API ${endpointLabel} není na této adrese dostupné (server vrátil HTML místo JSON). Obnovte stránku nebo nasaďte aktuální verzi serveru.`
    );
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    throw new Error(`Neplatná odpověď serveru pro ${endpointLabel} (HTTP ${resp.status}).`);
  }
}

export function QuickAiInvoiceBar({
  accentPrimary,
  onDraftReady,
  compact = false,
}: QuickAiInvoiceBarProps) {
  const { activeCompany, clients, inventory, accessibleWarehouses, notify } = useApp();
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);

  // Multi-match ARES / address book selection state
  const [pendingDraft, setPendingDraft] = useState<AiInvoiceDraft | null>(null);
  const [candidates, setCandidates] = useState<AresClientCandidate[]>([]);
  const [totalAresMatches, setTotalAresMatches] = useState(0);
  const [refineFilter, setRefineFilter] = useState('');
  const [refining, setRefining] = useState(false);

  const clientHints = useMemo(
    () =>
      clients.slice(0, 60).map((c) => ({
        id: c.id,
        name: c.name,
        ico: c.ico,
        dic: c.dic,
        street: c.street,
        city: c.city,
        zip: c.zip,
        email: c.email,
      })),
    [clients]
  );

  const inventoryHints = useMemo(() => {
    const whIds = new Set(accessibleWarehouses.map((w) => w.id));
    return inventory
      .filter((i) => whIds.has(i.warehouseId))
      .slice(0, 80)
      .map((i) => ({
        id: i.id,
        sku: i.sku,
        name: i.name,
        salePrice: i.salePrice,
        unit: i.unit,
        vatRate: i.vatRate,
        warehouseId: i.warehouseId,
      }));
  }, [inventory, accessibleWarehouses]);

  const visibleCandidates = useMemo(() => {
    const q = refineFilter.trim();
    if (!q) return candidates;
    const localMatches = candidates.filter((c) =>
      matchesFulltextQuery([c.name, c.ico, c.dic, c.street, c.city, c.zip, c.email], q)
    );
    return localMatches.length > 0 ? localMatches : candidates;
  }, [candidates, refineFilter]);

  const clearSelection = () => {
    setPendingDraft(null);
    setCandidates([]);
    setTotalAresMatches(0);
    setRefineFilter('');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = prompt.trim();
    if (cleaned.length < 3 || busy) return;

    setBusy(true);
    clearSelection();
    try {
      const resp = await apiFetch('/api/ai-invoice-prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: cleaned,
          vatPayer: activeCompany?.vatPayer ?? true,
          clients: clientHints,
          inventory: inventoryHints,
        }),
      });
      const data = await readJsonSafely<AiInvoiceDraft & { error?: string }>(
        resp,
        '/api/ai-invoice-prompt'
      );
      if (!resp.ok) {
        throw new Error(data?.error || 'Nepodařilo se připravit návrh faktury.');
      }

      if (data.clientCandidates && data.clientCandidates.length > 1) {
        setPendingDraft(data);
        setCandidates(data.clientCandidates);
        setTotalAresMatches(data.aresTotalMatches || data.clientCandidates.length);
        setRefineFilter(data.clientCity || '');
        return;
      }

      setPrompt('');
      onDraftReady(data);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Příprava návrhu faktury selhala.', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleSelectCandidate = (candidate: AresClientCandidate) => {
    if (!pendingDraft) return;
    const merged: AiInvoiceDraft = {
      ...pendingDraft,
      matchedClientId: candidate.source === 'ADDRESS_BOOK' ? candidate.clientId || '' : '',
      clientName: candidate.name,
      clientIco: candidate.ico,
      clientDic: candidate.dic,
      clientStreet: candidate.street,
      clientCity: candidate.city,
      clientZip: candidate.zip,
      clientEmail: candidate.email || pendingDraft.clientEmail || '',
      aresEnriched: candidate.source === 'ARES',
      clientCandidates: undefined,
    };
    clearSelection();
    setPrompt('');
    onDraftReady(merged);
  };

  const handleContinueWithoutIco = () => {
    if (!pendingDraft) return;
    const draft = { ...pendingDraft, clientCandidates: undefined };
    clearSelection();
    setPrompt('');
    onDraftReady(draft);
  };

  const handleRefineSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pendingDraft || refining) return;
    const filterVal = refineFilter.trim();
    const baseQuery = pendingDraft.clientSearchQuery || pendingDraft.clientName || '';
    const digitsOnly = filterVal.replace(/\D/g, '');
    const isIcoSearch = digitsOnly.length === 8 && filterVal.replace(/[\s-]/g, '') === digitsOnly;

    const q = isIcoSearch ? digitsOnly : baseQuery || filterVal;
    const city = isIcoSearch ? '' : filterVal;

    if (q.length < 2) return;

    setRefining(true);
    try {
      const params = new URLSearchParams({ q, limit: '12' });
      if (city) params.set('city', city);
      const resp = await apiFetch(`/api/ares-search?${params.toString()}`);
      const data = await readJsonSafely<{
        totalCount?: number;
        items?: AresClientCandidate[];
        error?: string;
      }>(resp, '/api/ares-search');
      if (!resp.ok) {
        throw new Error(data.error || 'Upřesnění vyhledávání v ARES selhalo.');
      }

      const nextItems = Array.isArray(data.items) ? data.items : [];
      setCandidates(nextItems);
      setTotalAresMatches(Number(data.totalCount ?? nextItems.length));
      if (nextItems.length === 0) {
        notify('Pro zadané upřesnění nebyl v ARES nalezen žádný subjekt.', 'info');
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Vyhledávání v ARES selhalo.', 'error');
    } finally {
      setRefining(false);
    }
  };

  return (
    <div className="bg-white border border-slate-200 rounded-xl px-5 py-4 space-y-3">
      <form onSubmit={handleSubmit} className="space-y-2.5">
        <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
          <div className="relative flex-1 min-w-0">
            <Sparkles className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              disabled={busy}
              placeholder="Vystavit fakturu 1 větou — stačí jméno nebo firma (IČO dohledáme v ARES), např. „Faktura pro Alza.cz na 5 ks po 490 Kč“"
              className="w-full pl-10 pr-3.5 py-2.5 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:border-slate-400 disabled:opacity-60"
            />
          </div>
          <button
            type="submit"
            disabled={busy || prompt.trim().length < 3}
            style={{ backgroundColor: accentPrimary }}
            className="inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-white rounded-lg hover:opacity-95 disabled:opacity-50 transition-opacity whitespace-nowrap shrink-0"
          >
            {busy ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                Dohledávám v ARES…
              </>
            ) : (
              <>
                Vytvořit návrh
                <ArrowRight className="w-4 h-4" />
              </>
            )}
          </button>
        </div>

        {!compact && !pendingDraft && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-500">
            <span className="text-slate-400">Příklady:</span>
            {EXAMPLE_PROMPTS.map((example) => (
              <button
                key={example}
                type="button"
                disabled={busy}
                onClick={() => setPrompt(example)}
                className="text-left text-slate-600 hover:text-slate-900 underline decoration-slate-300 underline-offset-2 truncate max-w-full sm:max-w-xs transition-colors"
                title={example}
              >
                {example}
              </button>
            ))}
          </div>
        )}
      </form>

      {/* Multi-match ARES / Address Book Candidate Picker */}
      {pendingDraft && (
        <div className="border-t border-slate-200 pt-3.5 space-y-3">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-2.5">
            <div>
              <p className="text-sm font-semibold text-slate-900">
                Vyberte odběratele pro „{pendingDraft.clientSearchQuery || pendingDraft.clientName}“
              </p>
              <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                Nalezeno více subjektů
                {totalAresMatches > candidates.length
                  ? ` (celkem ${totalAresMatches} v ARES — zobrazeno ${candidates.length}, můžete upřesnit podle města nebo IČO)`
                  : ` (${candidates.length})`}
              </p>
            </div>

            <div className="flex items-center gap-2">
              <form onSubmit={handleRefineSearch} className="flex items-center gap-1.5">
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={refineFilter}
                    onChange={(e) => setRefineFilter(e.target.value)}
                    placeholder="Upřesnit město, ulici nebo IČO…"
                    className="pl-8 pr-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:border-slate-400 w-52 sm:w-60"
                  />
                </div>
                <button
                  type="submit"
                  disabled={refining}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg disabled:opacity-60 whitespace-nowrap"
                >
                  {refining ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
                  Upřesnit
                </button>
              </form>
              <button
                type="button"
                onClick={clearSelection}
                aria-label="Zavřít výběr"
                className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {candidates.length === 0 ? (
            <div className="py-5 text-center text-xs text-slate-500 border border-slate-100 rounded-lg bg-slate-50/50">
              Pro zadané upřesnění nebyl nalezen žádný subjekt. Zkuste jiné město, IČO nebo pokračujte bez IČO.
            </div>
          ) : (
            <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 max-h-72 overflow-y-auto">
              {visibleCandidates.map((cand) => {
                const address = [
                  cand.street,
                  [cand.zip, cand.city].filter(Boolean).join(' '),
                ]
                  .filter(Boolean)
                  .join(', ');
                return (
                  <button
                    key={`${cand.source}-${cand.ico}-${cand.clientId || cand.name}`}
                    type="button"
                    onClick={() => handleSelectCandidate(cand)}
                    className="w-full px-4 py-2.5 text-left hover:bg-slate-50 transition-colors flex items-center justify-between gap-4"
                  >
                    <div className="flex items-start gap-2.5 min-w-0">
                      <div
                        className={`w-7 h-7 rounded-md flex items-center justify-center shrink-0 mt-0.5 ${
                          cand.source === 'ADDRESS_BOOK'
                            ? 'bg-emerald-50 text-emerald-700'
                            : 'bg-slate-100 text-slate-600'
                        }`}
                      >
                        {cand.source === 'ADDRESS_BOOK' ? (
                          <UserCheck className="w-3.5 h-3.5" />
                        ) : (
                          <Building2 className="w-3.5 h-3.5" />
                        )}
                      </div>
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-slate-900 truncate">
                          {cand.name}
                          <span className="ml-2 text-[11px] font-normal text-slate-400">
                            {cand.source === 'ADDRESS_BOOK' ? 'Váš adresář' : 'ARES'}
                          </span>
                        </p>
                        <p className="text-xs text-slate-500 mt-0.5 flex items-center gap-1 truncate">
                          <MapPin className="w-3 h-3 text-slate-400 shrink-0" />
                          <span className="truncate">{address || 'Adresa neuvedena'}</span>
                        </p>
                      </div>
                    </div>

                    <div className="text-right shrink-0 tabular-nums">
                      <p className="text-xs font-mono font-semibold text-slate-800">
                        {cand.ico ? `IČO ${cand.ico}` : 'Bez IČO'}
                      </p>
                      <p className="text-[11px] text-slate-500">
                        {cand.dic ? cand.dic : 'Neplátce / bez DIČ'}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-xs">
            <span className="text-slate-500">
              Návrh položek ({pendingDraft.items.length}) je již připraven — po výběru odběratele se rovnou otevře faktura.
            </span>
            <button
              type="button"
              onClick={handleContinueWithoutIco}
              className="font-medium text-slate-700 hover:text-slate-900 underline decoration-slate-300 underline-offset-2"
            >
              Pokračovat bez IČO (zadat ručně)
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
