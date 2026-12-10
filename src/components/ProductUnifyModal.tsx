import React, { useMemo, useState } from 'react';
import {
  Check,
  GitMerge,
  Loader2,
  Plus,
  Search,
  Sparkles,
  Tag,
  X,
} from 'lucide-react';
import {
  mergeInventoryItemsIntoCanonical,
  updateInventoryProductMeta,
} from '../lib/firestoreService';
import { formatQty, round2 } from '../lib/format';
import { matchesNameQuery } from '../lib/priceBreakdown';
import {
  extractCanonicalFlavorProfile,
  findSimilarProductGroups,
  parseInventoryProductMeta,
  type SimilarProductGroup,
} from '../lib/productUnification';
import type { InventoryItem, StockMovement, Warehouse, Workspace } from '../types';

interface ProductUnifyModalProps {
  workspace: Workspace;
  activeCompanyId: string;
  items: InventoryItem[];
  movements: StockMovement[];
  warehouses: Warehouse[];
  accentPrimary: string;
  onClose: () => void;
  onNotify: (message: string, tone?: 'success' | 'error' | 'info') => void;
}

interface GroupDraftState {
  masterId: string;
  includedIds: Set<string>;
  canonicalName: string;
  canonicalFlavor: string;
}

export function ProductUnifyModal({
  workspace,
  activeCompanyId,
  items,
  movements,
  warehouses,
  accentPrimary,
  onClose,
  onNotify,
}: ProductUnifyModalProps) {
  const whMap = useMemo(() => new Map(warehouses.map((w) => [w.id, w.name])), [warehouses]);

  const detectedGroups = useMemo(() => findSimilarProductGroups(items), [items]);
  const [tab, setTab] = useState<'AUTO' | 'MANUAL'>(() =>
    detectedGroups.length > 0 ? 'AUTO' : 'MANUAL'
  );

  // Per-group customization state
  const [groupDrafts, setGroupDrafts] = useState<Record<string, GroupDraftState>>({});
  const [mergingGroupId, setMergingGroupId] = useState<string | null>(null);

  // Manual tab state
  const [manualSearch, setManualSearch] = useState('');
  const [manualSelectedIds, setManualSelectedIds] = useState<Set<string>>(() => new Set());
  const [manualMasterId, setManualMasterId] = useState<string>('');
  const [manualCanonicalName, setManualCanonicalName] = useState('');
  const [manualFlavor, setManualFlavor] = useState('');
  const [manualNewAlias, setManualNewAlias] = useState('');
  const [manualExtraAliases, setManualExtraAliases] = useState<string[]>([]);
  const [manualBusy, setManualBusy] = useState(false);

  // Single-card alias editor
  const [editingMetaItemId, setEditingMetaItemId] = useState<string | null>(null);
  const [editFlavorVal, setEditFlavorVal] = useState('');
  const [editAliasesVal, setEditAliasesVal] = useState<string[]>([]);
  const [editAliasInput, setEditAliasInput] = useState('');
  const [savingMeta, setSavingMeta] = useState(false);

  const getGroupDraft = (g: SimilarProductGroup): GroupDraftState => {
    const existing = groupDrafts[g.id];
    if (existing) return existing;
    const rec = g.items.find((i) => i.id === g.recommendedMasterId) || g.items[0];
    return {
      masterId: rec.id,
      includedIds: new Set(g.items.map((i) => i.id)),
      canonicalName: rec.name,
      canonicalFlavor: g.suggestedFlavor,
    };
  };

  const patchGroupDraft = (g: SimilarProductGroup, patch: Partial<GroupDraftState>) => {
    setGroupDrafts((prev) => {
      const current = prev[g.id] || getGroupDraft(g);
      return {
        ...prev,
        [g.id]: { ...current, ...patch },
      };
    });
  };

  const handleMergeGroup = async (g: SimilarProductGroup) => {
    const draft = getGroupDraft(g);
    const master = g.items.find((i) => i.id === draft.masterId);
    if (!master) return;
    const duplicates = g.items.filter(
      (i) => i.id !== master.id && draft.includedIds.has(i.id)
    );
    if (duplicates.length === 0) {
      onNotify('Vyberte alespoň jednu další kartu ke sloučení do hlavní karty.', 'error');
      return;
    }

    setMergingGroupId(g.id);
    try {
      const res = await mergeInventoryItemsIntoCanonical({
        workspace,
        activeCompanyId,
        masterItem: master,
        duplicateItems: duplicates,
        canonicalName: draft.canonicalName.trim() || master.name,
        canonicalFlavor: draft.canonicalFlavor.trim(),
        movements,
      });
      onNotify(
        `Sjednoceno ${res.mergedCount + 1} karet do „${draft.canonicalName.trim() || master.name}“ (${formatQty(res.totalQuantity)} ${master.unit}). Názvy dodavatelů byly uloženy jako aliasy.`
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Sjednocení karet selhalo.', 'error');
    } finally {
      setMergingGroupId(null);
    }
  };

  const manualFilteredItems = useMemo(() => {
    const q = manualSearch.trim();
    const list = q ? items.filter((i) => matchesNameQuery(i, q)) : items;
    return [...list].sort((a, b) => a.name.localeCompare(b.name, 'cs'));
  }, [items, manualSearch]);

  const manualSelectedItems = useMemo(
    () => items.filter((i) => manualSelectedIds.has(i.id)),
    [items, manualSelectedIds]
  );

  const toggleManualSelect = (item: InventoryItem) => {
    setManualSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(item.id)) {
        next.delete(item.id);
        if (manualMasterId === item.id) {
          const remaining = items.find((x) => next.has(x.id));
          setManualMasterId(remaining?.id || '');
          setManualCanonicalName(remaining?.name || '');
          if (remaining) {
            const meta = parseInventoryProductMeta(remaining.notes);
            setManualFlavor(
              meta.flavor || extractCanonicalFlavorProfile(remaining.name).suggestedFlavorLabel
            );
          }
        }
      } else {
        // Keep manual merge within the same warehouse as first selected item
        const firstSelected = items.find((x) => prev.has(x.id));
        if (firstSelected && firstSelected.warehouseId !== item.warehouseId) {
          onNotify(
            'Sloučit lze jen karty ze stejného skladu. Nejprve zrušte výběr karet z jiného skladu.',
            'info'
          );
          return prev;
        }
        next.add(item.id);
        if (!manualMasterId || !next.has(manualMasterId)) {
          setManualMasterId(item.id);
          setManualCanonicalName(item.name);
          const meta = parseInventoryProductMeta(item.notes);
          setManualFlavor(
            meta.flavor || extractCanonicalFlavorProfile(item.name).suggestedFlavorLabel
          );
        }
      }
      return next;
    });
  };

  const handleManualMerge = async () => {
    const master = manualSelectedItems.find((i) => i.id === manualMasterId) || manualSelectedItems[0];
    if (!master || manualSelectedItems.length < 2) {
      onNotify('Označte alespoň 2 skladové karty ke sjednocení.', 'error');
      return;
    }
    const duplicates = manualSelectedItems.filter((i) => i.id !== master.id);
    setManualBusy(true);
    try {
      const res = await mergeInventoryItemsIntoCanonical({
        workspace,
        activeCompanyId,
        masterItem: master,
        duplicateItems: duplicates,
        canonicalName: manualCanonicalName.trim() || master.name,
        canonicalFlavor: manualFlavor.trim(),
        extraAliases: manualExtraAliases,
        movements,
      });
      setManualSelectedIds(new Set());
      setManualMasterId('');
      setManualCanonicalName('');
      setManualFlavor('');
      setManualExtraAliases([]);
      setManualNewAlias('');
      onNotify(
        `Sloučeno ${res.mergedCount + 1} karet do jedné příchutě (${formatQty(res.totalQuantity)} ${master.unit}). Všechny názvy dodavatelů jsou uloženy jako aliasy.`
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Ruční sloučení selhalo.', 'error');
    } finally {
      setManualBusy(false);
    }
  };

  const openAliasEditor = (item: InventoryItem) => {
    const meta = parseInventoryProductMeta(item.notes);
    setEditingMetaItemId(item.id);
    setEditFlavorVal(
      meta.flavor || extractCanonicalFlavorProfile(item.name).suggestedFlavorLabel
    );
    setEditAliasesVal(meta.aliases);
    setEditAliasInput('');
  };

  const handleSaveAliasEditor = async () => {
    const target = items.find((i) => i.id === editingMetaItemId);
    if (!target) return;
    setSavingMeta(true);
    try {
      const pending = editAliasInput.trim();
      const nextAliases = pending ? [...editAliasesVal, pending] : editAliasesVal;
      await updateInventoryProductMeta({
        workspaceId: workspace.id,
        item: target,
        flavor: editFlavorVal.trim(),
        aliases: nextAliases,
      });
      setEditingMetaItemId(null);
      setEditAliasInput('');
      onNotify(`Příchuť a dodavatelské aliasy u karty „${target.name}“ byly uloženy.`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Uložení aliasů selhalo.', 'error');
    } finally {
      setSavingMeta(false);
    }
  };

  const editingMetaItem = editingMetaItemId
    ? items.find((i) => i.id === editingMetaItemId) || null
    : null;

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="bg-white border border-slate-200 rounded-2xl shadow-xl w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 flex items-start justify-between gap-4">
          <div>
            <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
              <GitMerge className="w-4 h-4 text-emerald-700" />
              Sjednocení produktů a příchutí napříč dodavateli
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Sloučí různé popisy stejné příchutě od různých dodavatelů do jedné skladové karty a uloží
              původní názvy jako aliasy — budoucí příjemky je pak spárují automaticky.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Tabs */}
        <div className="px-5 pt-3 border-b border-slate-200 flex items-center gap-2 bg-slate-50/70">
          <button
            type="button"
            onClick={() => setTab('AUTO')}
            className={`px-3 py-2 text-xs font-semibold border-b-2 transition-colors flex items-center gap-1.5 ${
              tab === 'AUTO'
                ? 'border-slate-900 text-slate-900'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            <Sparkles className="w-3.5 h-3.5" />
            Automaticky nalezené shody ({detectedGroups.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('MANUAL')}
            className={`px-3 py-2 text-xs font-semibold border-b-2 transition-colors flex items-center gap-1.5 ${
              tab === 'MANUAL'
                ? 'border-slate-900 text-slate-900'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            <Tag className="w-3.5 h-3.5" />
            Ruční sloučení a dodavatelské aliasy
          </button>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto flex-1 space-y-4">
          {tab === 'AUTO' && (
            <>
              {detectedGroups.length === 0 ? (
                <div className="p-10 text-center border border-dashed border-slate-200 rounded-xl space-y-2">
                  <Sparkles className="w-7 h-7 text-emerald-500 mx-auto" />
                  <p className="text-sm font-semibold text-slate-900">
                    Nebyly nalezeny žádné automatické duplicity příchutí
                  </p>
                  <p className="text-xs text-slate-500 max-w-md mx-auto">
                    Pokud mají dodavatelé natolik odlišný název, že je automatická CZ/EN normalizace
                    nespojila, můžete je snadno sloučit ručně nebo jim přidat alias v druhé záložce.
                  </p>
                  <button
                    type="button"
                    onClick={() => setTab('MANUAL')}
                    className="mt-2 inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg"
                  >
                    Přejít na ruční sjednocení
                  </button>
                </div>
              ) : (
                <div className="space-y-4">
                  {detectedGroups.map((group) => {
                    const draft = getGroupDraft(group);
                    const master =
                      group.items.find((i) => i.id === draft.masterId) || group.items[0];
                    const mergedTargets = group.items.filter(
                      (i) => i.id !== master.id && draft.includedIds.has(i.id)
                    );
                    const combinedQty = round2(
                      master.quantity + mergedTargets.reduce((s, i) => s + i.quantity, 0)
                    );
                    const busy = mergingGroupId === group.id;

                    return (
                      <div
                        key={group.id}
                        className="border border-slate-200 rounded-xl overflow-hidden bg-white"
                      >
                        <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            <span className="font-semibold text-slate-900">
                              {group.items.length} podobné karty
                            </span>
                            <span className="text-slate-400">·</span>
                            <span className="text-emerald-700 font-medium">{group.reason}</span>
                            <span className="text-slate-400">·</span>
                            <span className="text-slate-500">
                              {whMap.get(group.warehouseId) || group.warehouseId}
                            </span>
                          </div>
                          <span className="text-xs font-semibold tabular-nums text-slate-700">
                            Po sloučení: {formatQty(combinedQty)} {master.unit}
                          </span>
                        </div>

                        <div className="p-4 space-y-3">
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <div>
                              <label className="block text-[11px] font-medium text-slate-600 mb-1">
                                Výsledný jednotný název karty
                              </label>
                              <input
                                type="text"
                                value={draft.canonicalName}
                                onChange={(e) =>
                                  patchGroupDraft(group, { canonicalName: e.target.value })
                                }
                                className="w-full px-3 py-1.5 text-sm border border-slate-200 rounded-lg"
                              />
                            </div>
                            <div>
                              <label className="block text-[11px] font-medium text-slate-600 mb-1">
                                Příchuť / sjednocující štítek (volitelné)
                              </label>
                              <input
                                type="text"
                                value={draft.canonicalFlavor}
                                onChange={(e) =>
                                  patchGroupDraft(group, { canonicalFlavor: e.target.value })
                                }
                                placeholder="např. Blueberry Sour Raspberry"
                                className="w-full px-3 py-1.5 text-sm border border-slate-200 rounded-lg"
                              />
                            </div>
                          </div>

                          <div className="border border-slate-200 rounded-lg divide-y divide-slate-100">
                            {group.items.map((item) => {
                              const isMaster = item.id === master.id;
                              const isIncluded = draft.includedIds.has(item.id);
                              const meta = parseInventoryProductMeta(item.notes);
                              return (
                                <div
                                  key={item.id}
                                  className={`px-3 py-2 flex items-center justify-between gap-3 text-xs ${
                                    isMaster ? 'bg-emerald-50/60' : ''
                                  }`}
                                >
                                  <div className="flex items-center gap-2.5 min-w-0">
                                    <input
                                      type="radio"
                                      name={`master-${group.id}`}
                                      checked={isMaster}
                                      onChange={() => {
                                        const nextInc = new Set(draft.includedIds);
                                        nextInc.add(item.id);
                                        patchGroupDraft(group, {
                                          masterId: item.id,
                                          canonicalName: item.name,
                                          includedIds: nextInc,
                                        });
                                      }}
                                      title="Zvolit jako hlavní kartu"
                                      className="cursor-pointer"
                                    />
                                    {!isMaster && (
                                      <input
                                        type="checkbox"
                                        checked={isIncluded}
                                        onChange={() => {
                                          const nextInc = new Set(draft.includedIds);
                                          if (nextInc.has(item.id)) nextInc.delete(item.id);
                                          else nextInc.add(item.id);
                                          patchGroupDraft(group, { includedIds: nextInc });
                                        }}
                                        title="Zahrnout do sloučení"
                                        className="rounded border-slate-300 cursor-pointer"
                                      />
                                    )}
                                    <div className="min-w-0">
                                      <p className="font-medium text-slate-900 truncate">
                                        {item.name}
                                        {isMaster && (
                                          <span className="ml-1.5 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800">
                                            Hlavní karta
                                          </span>
                                        )}
                                      </p>
                                      <p className="text-[11px] text-slate-500 truncate">
                                        {[
                                          item.sku ? `SKU ${item.sku}` : '',
                                          item.ean ? `EAN ${item.ean}` : '',
                                          item.supplierName ? `Dodavatel: ${item.supplierName}` : '',
                                          meta.aliases.length > 0
                                            ? `Aliasy: ${meta.aliases.join(', ')}`
                                            : '',
                                        ]
                                          .filter(Boolean)
                                          .join(' · ')}
                                      </p>
                                    </div>
                                  </div>
                                  <span className="font-mono font-semibold tabular-nums text-slate-800 shrink-0">
                                    {formatQty(item.quantity)} {item.unit}
                                  </span>
                                </div>
                              );
                            })}
                          </div>

                          <div className="flex items-center justify-between gap-2 pt-1">
                            <p className="text-[11px] text-slate-500">
                              Původní názvy sloučených karet se uloží jako aliasy pro automatické
                              párování budoucích příjemek.
                            </p>
                            <button
                              type="button"
                              disabled={busy || mergedTargets.length === 0}
                              onClick={() => handleMergeGroup(group)}
                              style={{ backgroundColor: accentPrimary }}
                              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white rounded-lg hover:opacity-95 disabled:opacity-50 whitespace-nowrap"
                            >
                              {busy ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <GitMerge className="w-3.5 h-3.5" />
                              )}
                              Sloučit ({mergedTargets.length + 1} karty)
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}

          {tab === 'MANUAL' && (
            <div className="space-y-4">
              {/* Single card alias editor drawer if opened */}
              {editingMetaItem && (
                <div className="border border-emerald-200 bg-emerald-50/40 rounded-xl p-4 space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="text-xs font-semibold text-emerald-900">
                        Příchuť a dodavatelské aliasy karty
                      </p>
                      <p className="text-sm font-bold text-slate-900 mt-0.5">
                        {editingMetaItem.name}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setEditingMetaItemId(null)}
                      className="p-1 text-slate-400 hover:text-slate-700 rounded"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] font-medium text-slate-700 mb-1">
                        Jednotná příchuť (štítkování a CZ/EN párování)
                      </label>
                      <input
                        type="text"
                        value={editFlavorVal}
                        onChange={(e) => setEditFlavorVal(e.target.value)}
                        placeholder="např. Borůvka kyselá malina / Blueberry Sour Raspberry"
                        className="w-full px-3 py-1.5 text-sm bg-white border border-slate-200 rounded-lg"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-slate-700 mb-1">
                        Přidat alternativní popis dodavatele (alias)
                      </label>
                      <div className="flex gap-1.5">
                        <input
                          type="text"
                          value={editAliasInput}
                          onChange={(e) => setEditAliasInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              const val = editAliasInput.trim();
                              if (val && !editAliasesVal.includes(val)) {
                                setEditAliasesVal((prev) => [...prev, val]);
                                setEditAliasInput('');
                              }
                            }
                          }}
                          placeholder="Název z faktury jiného dodavatele…"
                          className="flex-1 px-3 py-1.5 text-sm bg-white border border-slate-200 rounded-lg"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            const val = editAliasInput.trim();
                            if (val && !editAliasesVal.includes(val)) {
                              setEditAliasesVal((prev) => [...prev, val]);
                              setEditAliasInput('');
                            }
                          }}
                          className="px-2.5 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg"
                        >
                          <Plus className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  </div>

                  {editAliasesVal.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {editAliasesVal.map((alias) => (
                        <span
                          key={alias}
                          className="inline-flex items-center gap-1 px-2 py-1 text-xs bg-white border border-slate-200 rounded-md text-slate-700"
                        >
                          {alias}
                          <button
                            type="button"
                            onClick={() =>
                              setEditAliasesVal((prev) => prev.filter((a) => a !== alias))
                            }
                            className="text-slate-400 hover:text-red-600"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}

                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setEditingMetaItemId(null)}
                      className="px-3 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900"
                    >
                      Zrušit
                    </button>
                    <button
                      type="button"
                      disabled={savingMeta}
                      onClick={handleSaveAliasEditor}
                      style={{ backgroundColor: accentPrimary }}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white rounded-lg hover:opacity-95 disabled:opacity-60"
                    >
                      {savingMeta ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Check className="w-3.5 h-3.5" />
                      )}
                      Uložit příchuť a aliasy
                    </button>
                  </div>
                </div>
              )}

              {/* Selected cards manual merge panel */}
              {manualSelectedItems.length >= 2 && (
                <div className="border border-slate-900/15 bg-slate-50 rounded-xl p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs font-semibold text-slate-900">
                      Sloučení {manualSelectedItems.length} vybraných karet do jedné příchutě ·
                      Celkem po sloučení:{' '}
                      <span className="font-mono">
                        {formatQty(
                          round2(manualSelectedItems.reduce((s, i) => s + i.quantity, 0))
                        )}{' '}
                        {manualSelectedItems[0]?.unit || 'ks'}
                      </span>
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        setManualSelectedIds(new Set());
                        setManualMasterId('');
                      }}
                      className="text-xs text-slate-500 hover:text-slate-800 underline"
                    >
                      Zrušit výběr
                    </button>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 mb-1">
                        Hlavní cílová karta
                      </label>
                      <select
                        value={manualMasterId}
                        onChange={(e) => {
                          const id = e.target.value;
                          setManualMasterId(id);
                          const found = manualSelectedItems.find((i) => i.id === id);
                          if (found) setManualCanonicalName(found.name);
                        }}
                        className="w-full px-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-lg"
                      >
                        {manualSelectedItems.map((i) => (
                          <option key={i.id} value={i.id}>
                            {i.name} ({formatQty(i.quantity)} {i.unit})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 mb-1">
                        Výsledný název karty
                      </label>
                      <input
                        type="text"
                        value={manualCanonicalName}
                        onChange={(e) => setManualCanonicalName(e.target.value)}
                        className="w-full px-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-lg"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 mb-1">
                        Příchuť (volitelné)
                      </label>
                      <input
                        type="text"
                        value={manualFlavor}
                        onChange={(e) => setManualFlavor(e.target.value)}
                        placeholder="např. Watermelon Ice"
                        className="w-full px-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-lg"
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 flex-1 min-w-[220px]">
                      <input
                        type="text"
                        value={manualNewAlias}
                        onChange={(e) => setManualNewAlias(e.target.value)}
                        placeholder="Přidat další alias dodavatele (volitelné)…"
                        className="flex-1 px-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-lg"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          const val = manualNewAlias.trim();
                          if (val && !manualExtraAliases.includes(val)) {
                            setManualExtraAliases((p) => [...p, val]);
                            setManualNewAlias('');
                          }
                        }}
                        className="px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg"
                      >
                        + Alias
                      </button>
                    </div>

                    <button
                      type="button"
                      disabled={manualBusy}
                      onClick={handleManualMerge}
                      style={{ backgroundColor: accentPrimary }}
                      className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-semibold text-white rounded-lg hover:opacity-95 disabled:opacity-60 whitespace-nowrap"
                    >
                      {manualBusy ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <GitMerge className="w-3.5 h-3.5" />
                      )}
                      Sloučit vybrané ({manualSelectedItems.length})
                    </button>
                  </div>

                  {manualExtraAliases.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {manualExtraAliases.map((a) => (
                        <span
                          key={a}
                          className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] bg-white border border-slate-200 rounded text-slate-700"
                        >
                          {a}
                          <button
                            type="button"
                            onClick={() =>
                              setManualExtraAliases((p) => p.filter((x) => x !== a))
                            }
                            className="text-slate-400 hover:text-red-600"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Search + list of inventory cards */}
              <div className="relative">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={manualSearch}
                  onChange={(e) => setManualSearch(e.target.value)}
                  placeholder="Fulltext hledání karet (název, příchuť, alias, dodavatel, EAN)…"
                  className="w-full pl-9 pr-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:border-slate-400"
                />
              </div>

              <div className="border border-slate-200 rounded-xl overflow-hidden max-h-80 overflow-y-auto divide-y divide-slate-100">
                {manualFilteredItems.slice(0, 150).map((item) => {
                  const selected = manualSelectedIds.has(item.id);
                  const meta = parseInventoryProductMeta(item.notes);
                  return (
                    <div
                      key={item.id}
                      className={`px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs transition-colors ${
                        selected ? 'bg-emerald-50/60' : 'hover:bg-slate-50'
                      }`}
                    >
                      <label className="flex items-center gap-2.5 min-w-0 flex-1 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={selected}
                          onChange={() => toggleManualSelect(item)}
                          className="rounded border-slate-300 cursor-pointer shrink-0"
                        />
                        <div className="min-w-0">
                          <p className="font-medium text-slate-900 truncate">
                            {item.name}
                            {meta.flavor && (
                              <span className="ml-1.5 text-[10px] font-medium px-1.5 py-0.5 rounded bg-violet-50 text-violet-700">
                                {meta.flavor}
                              </span>
                            )}
                          </p>
                          <p className="text-[11px] text-slate-500 truncate">
                            {[
                              whMap.get(item.warehouseId) || item.warehouseId,
                              item.supplierName || '',
                              meta.aliases.length > 0
                                ? `Aliasy (${meta.aliases.length}): ${meta.aliases.join(', ')}`
                                : '',
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </p>
                        </div>
                      </label>

                      <div className="flex items-center gap-2 shrink-0">
                        <span className="font-mono font-semibold tabular-nums text-slate-700">
                          {formatQty(item.quantity)} {item.unit}
                        </span>
                        <button
                          type="button"
                          onClick={() => openAliasEditor(item)}
                          className="px-2 py-1 text-[11px] font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-md whitespace-nowrap"
                        >
                          Aliasy ({meta.aliases.length})
                        </button>
                      </div>
                    </div>
                  );
                })}
                {manualFilteredItems.length === 0 && (
                  <div className="p-8 text-center text-xs text-slate-500">
                    Žádné skladové karty neodpovídají hledání.
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
