/**
 * Znaménko skladového pohybu podle typu dokladu a pomocné čisté výpočty delt.
 *
 * - Faktura (INVOICE) a prodejka (SIMPLIFIED) = výdej ze skladu → -1
 * - Dobropis (CREDIT_NOTE) = příjem zpět na sklad → +1
 * - Nabídka (QUOTE) a zálohová faktura (PROFORMA) = bez vlivu na sklad → 0
 *
 * Doklad bez typu (starší data) je běžná faktura. Neznámý typ nemá vliv na sklad,
 * aby se při chybě dat sklad tiše nehýbal.
 *
 * Modul nesmí importovat Firebase – testuje se přes `node --test`.
 */

export type StockSign = -1 | 0 | 1;

export function stockSignForDocumentType(documentType?: string | null): StockSign {
  switch (documentType ?? 'INVOICE') {
    case 'INVOICE':
    case 'SIMPLIFIED':
      return -1;
    case 'CREDIT_NOTE':
      return 1;
    default:
      return 0;
  }
}

export interface StockLine {
  inventoryItemId?: string;
  quantity: number;
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/**
 * Sečte množství po skladových položkách. Řádky bez `inventoryItemId`, s nekladným
 * množstvím nebo s položkou mimo `knownItemIds` (pokud je zadáno) se ignorují.
 */
export function sumQuantitiesByItem(
  lines: readonly StockLine[],
  knownItemIds?: ReadonlySet<string>,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of lines) {
    const id = line.inventoryItemId || '';
    const qty = Number(line.quantity);
    if (!id || !Number.isFinite(qty) || qty <= 0) continue;
    if (knownItemIds && !knownItemIds.has(id)) continue;
    out.set(id, round2((out.get(id) || 0) + qty));
  }
  return out;
}

/** Vliv dokladu na sklad (itemId → změna stavu). Prázdné, pokud doklad sklad nehýbe. */
export function documentStockEffect(
  documentType: string | null | undefined,
  movesStock: boolean,
  lines: readonly StockLine[],
  knownItemIds?: ReadonlySet<string>,
): Map<string, number> {
  const sign = stockSignForDocumentType(documentType);
  const out = new Map<string, number>();
  if (!movesStock || sign === 0) return out;
  for (const [id, qty] of sumQuantitiesByItem(lines, knownItemIds)) {
    out.set(id, round2(sign * qty));
  }
  return out;
}

export interface StockDocumentState {
  documentType?: string | null;
  movesStock: boolean;
  lines: readonly StockLine[];
}

/**
 * Změny stavu skladu při úpravě dokladu: odečte starý vliv a přičte nový.
 * Pokrývá změnu množství, položek, typu dokladu (např. faktura → dobropis)
 * i zapnutí/vypnutí odpisu ze skladu. Nulové změny vynechá.
 */
export function stockDeltasForEdit(
  before: StockDocumentState,
  after: StockDocumentState,
  knownItemIds?: ReadonlySet<string>,
): Map<string, number> {
  const oldEffect = documentStockEffect(before.documentType, before.movesStock, before.lines, knownItemIds);
  const newEffect = documentStockEffect(after.documentType, after.movesStock, after.lines, knownItemIds);
  const out = new Map<string, number>();
  for (const id of new Set([...oldEffect.keys(), ...newEffect.keys()])) {
    const delta = round2((newEffect.get(id) || 0) - (oldEffect.get(id) || 0));
    if (delta !== 0) out.set(id, delta);
  }
  return out;
}

/**
 * Změny stavu skladu při stornu: přesný opak původního vlivu dokladu.
 * Faktura/prodejka → zboží se vrací (+), dobropis → vrácené zboží znovu ubude (-).
 */
export function stockDeltasForCancel(
  documentType: string | null | undefined,
  movesStock: boolean,
  lines: readonly StockLine[],
  knownItemIds?: ReadonlySet<string>,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const [id, delta] of documentStockEffect(documentType, movesStock, lines, knownItemIds)) {
    if (delta !== 0) out.set(id, round2(-delta));
  }
  return out;
}

/** Typ pohybu pro záznam ve stockMovements podle znaménka změny. */
export function movementTypeForDelta(delta: number): 'RECEIPT' | 'ISSUE' {
  return delta > 0 ? 'RECEIPT' : 'ISSUE';
}
