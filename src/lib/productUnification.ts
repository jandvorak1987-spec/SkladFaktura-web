import type { InventoryItem } from '../types';

const FLAVOR_TAG_RE = /\[P[řr][íi]chu[ťt]:\s*([^\]]+)\]/i;
const ALIASES_TAG_RE = /\[Aliasy:\s*([^\]]+)\]/i;
const PRICE_TAG_RE = /\[Cena:\s*[^\]]+\]/i;

export interface InventoryProductMeta {
  flavor: string;
  aliases: string[];
  /** Notes stripped of [Příchuť: ...] and [Aliasy: ...] (keeps [Cena: ...] and user notes). */
  notesWithoutProductMeta: string;
  /** Pure user notes without [Cena: ...], [Příchuť: ...], [Aliasy: ...]. */
  plainNotes: string;
}

export function normalizeProductText(raw: string): string {
  return (raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/(\d+)\s*(mg|ml|g|ks|puffs?|potahu|potah)\b/g, '$1$2')
    .replace(/[^a-z0-9%]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extracts optional [Příchuť: ...] and [Aliasy: a | b] metadata stored inside InventoryItem.notes.
 * Storing these tags inside `notes` keeps 100% compatibility with the shared Android Firestore schema.
 */
export function parseInventoryProductMeta(notes?: string | null): InventoryProductMeta {
  const src = String(notes || '');
  const flavorMatch = src.match(FLAVOR_TAG_RE);
  const aliasesMatch = src.match(ALIASES_TAG_RE);

  const flavor = flavorMatch ? flavorMatch[1].trim() : '';
  const aliases = aliasesMatch
    ? aliasesMatch[1]
        .split('|')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  const notesWithoutProductMeta = src
    .replace(FLAVOR_TAG_RE, '')
    .replace(ALIASES_TAG_RE, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  const plainNotes = notesWithoutProductMeta
    .replace(PRICE_TAG_RE, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  return { flavor, aliases, notesWithoutProductMeta, plainNotes };
}

/**
 * Rebuilds InventoryItem.notes while preserving [Cena: ...] and plain user notes within 500 chars.
 */
export function composeInventoryNotesWithMeta(
  existingNotes: string | undefined | null,
  update: { flavor?: string; aliases?: string[] }
): string {
  const current = parseInventoryProductMeta(existingNotes);
  const nextFlavor = (update.flavor !== undefined ? update.flavor : current.flavor)
    .replace(/[\[\]]/g, '')
    .trim()
    .slice(0, 80);

  const rawAliases = update.aliases !== undefined ? update.aliases : current.aliases;
  const seenAliasKeys = new Set<string>();
  const cleanAliases: string[] = [];
  for (const raw of rawAliases) {
    const cleaned = raw.replace(/[\[\]|]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!cleaned) continue;
    const key = normalizeProductText(cleaned);
    if (!key || seenAliasKeys.has(key)) continue;
    seenAliasKeys.add(key);
    cleanAliases.push(cleaned);
  }

  const base = current.notesWithoutProductMeta;
  const flavorTag = nextFlavor ? `[Příchuť: ${nextFlavor}]` : '';

  // Fit within Firestore's 500-char limit for `notes`, keeping [Cena: ...] and flavor intact
  const fixedParts = [base, flavorTag].filter(Boolean);
  let fixedText = fixedParts.join(' ').trim();
  if (fixedText.length > 480) {
    fixedText = fixedText.slice(0, 480).trim();
  }

  if (cleanAliases.length === 0) {
    return fixedText.slice(0, 500);
  }

  const budgetForAliases = 500 - fixedText.length - (fixedText ? 1 : 0) - '[Aliasy: ]'.length;
  if (budgetForAliases < 8) {
    return fixedText.slice(0, 500);
  }

  const fittedAliases: string[] = [];
  let used = 0;
  for (const a of cleanAliases) {
    const sep = fittedAliases.length > 0 ? 3 : 0; // " | "
    if (used + sep + a.length <= budgetForAliases) {
      fittedAliases.push(a);
      used += sep + a.length;
    } else if (fittedAliases.length === 0) {
      fittedAliases.push(a.slice(0, budgetForAliases).trim());
      break;
    }
  }

  const aliasTag = fittedAliases.length > 0 ? `[Aliasy: ${fittedAliases.join(' | ')}]` : '';
  return [fixedText, aliasTag].filter(Boolean).join(' ').slice(0, 500);
}

/**
 * Adds a supplier's alternative product description into `notes` as an alias unless it matches masterName.
 */
export function appendAliasToInventoryNotes(
  existingNotes: string | undefined | null,
  supplierVariantName: string,
  masterName: string
): string {
  const variant = (supplierVariantName || '').replace(/[\[\]|]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!variant) return String(existingNotes || '').slice(0, 500);

  const variantKey = normalizeProductText(variant);
  const masterKey = normalizeProductText(masterName);
  if (!variantKey || variantKey === masterKey) {
    return String(existingNotes || '').slice(0, 500);
  }

  const current = parseInventoryProductMeta(existingNotes);
  const alreadyPresent = current.aliases.some((a) => normalizeProductText(a) === variantKey);
  if (alreadyPresent) {
    return String(existingNotes || '').slice(0, 500);
  }

  return composeInventoryNotesWithMeta(existingNotes, {
    aliases: [...current.aliases, variant],
  });
}

// Known brands / lines (multi-word checked first)
const BRAND_PATTERNS: Array<[RegExp, string]> = [
  [/\belf\s*bar\s*elfliq\b|\belfliq\b/, 'elfliq'],
  [/\belf\s*bar\b|\belfbar\b/, 'elfbar'],
  [/\blost\s*mary\b|\blostmary\b/, 'lostmary'],
  [/\bvenix\s*max\b/, 'venixmax'],
  [/\bvenix\s*nex\b/, 'venixnex'],
  [/\bvenix\s*pro\b/, 'venixpro'],
  [/\bvenix\b/, 'venix'],
  [/\bbar\s*juice\b|\bbarjuice\b/, 'barjuice'],
  [/\bgeek\s*vape\b|\bgeekvape\b/, 'geekvape'],
  [/\bvaporesso\b/, 'vaporesso'],
  [/\bvoopoo\b/, 'voopoo'],
  [/\boxva\b/, 'oxva'],
  [/\bfrunk\s*bar\b|\bfrunk\b/, 'frunk'],
  [/\bkurwa\b/, 'kurwa'],
  [/\bpablo\b/, 'pablo'],
  [/\bkilla\b/, 'killa'],
  [/\bsiberia\b/, 'siberia'],
  [/\bvelo\b/, 'velo'],
  [/\bzyn\b/, 'zyn'],
  [/\bterea\b/, 'terea'],
  [/\biqos\b/, 'iqos'],
  [/\bdrifter\b/, 'drifter'],
  [/\briot\b/, 'riot'],
  [/\briq\b/, 'riq'],
  [/\bnasty\b/, 'nasty'],
  [/\bsmok\b/, 'smok'],
  [/\buwell\b/, 'uwell'],
  [/\baspire\b/, 'aspire'],
  [/\bdotmod\b/, 'dotmod'],
  [/\bcrystal\s*bar\b|\bske\s*crystal\b/, 'skecrystal'],
  [/\bivg\b/, 'ivg'],
  [/\bflavourtec\b/, 'flavourtec'],
  [/\bemforia\b|\bemporio\b/, 'emporio'],
  [/\bdekang\b/, 'dekang'],
  [/\bliqua\b/, 'liqua'],
  [/\bimperia\b/, 'imperia'],
  [/\badams\s*vape\b|\badams\b/, 'adams'],
  [/\britchy\b/, 'ritchy'],
  [/\bnick\b/, 'nick'],
  [/\bjuice\s*sauz\b/, 'juicesauz'],
  [/\bjust\s*juice\b/, 'justjuice'],
  [/\bpacha\s*mama\b/, 'pachamama'],
];

// Multi-word phrase translations (CZ / variants -> canonical EN flavor tokens)
const MULTI_WORD_FLAVOR_MAP: Array<[RegExp, string]> = [
  [/\bvodni\s+meloun\b/g, 'watermelon'],
  [/\bcukrova\s+vata\b|\bcotton\s+candy\b/g, 'cottoncandy'],
  [/\bdraci\s+ovoce\b|\bdragon\s+fruit\b/g, 'dragonfruit'],
  [/\bgranatove\s+jablko\b/g, 'pomegranate'],
  [/\bhroznove\s+vino\b/g, 'grape'],
  [/\bcerny\s+rybiz\b|\bblack\s+currant\b/g, 'blackcurrant'],
  [/\bcerveny\s+rybiz\b|\bred\s+currant\b/g, 'redcurrant'],
  [/\bmarakuja\b|\bmucenka\b|\bpassion\s+fruit\b/g, 'passionfruit'],
  [/\blesni\s+(plody|ovoce|smes)\b|\bmixed\s+berr(y|ies)\b|\bforest\s+berr(y|ies)\b/g, 'mixedberry'],
  [/\bruzova\s+limonada\b|\bpink\s+lemonade\b/g, 'pinklemonade'],
  [/\bmodra\s+malina\b|\bblue\s+razz\b|\bblue\s+raspberry\b/g, 'bluerazz'],
  [/\bkysela\s+malina\b|\bkysely\s+malina\b|\bsour\s+raspberry\b/g, 'sour raspberry'],
  [/\bzelene\s+jablko\b|\bgreen\s+apple\b/g, 'green apple'],
  [/\bcervene\s+jablko\b|\bred\s+apple\b/g, 'red apple'],
  [/\benergeticky\s+napoj\b|\benergy\s+drink\b/g, 'energy'],
  [/\bledovy\s+caj\b|\bice\s+tea\b|\biced\s+tea\b/g, 'icetea'],
  [/\bpepr\s*mint\b|\bspear\s*mint\b/g, 'mint'],
  [/\bdouble\s+apple\b|\bdvojite\s+jablko\b/g, 'double apple'],
];

// Single-word synonym map (CZ & abbreviations -> canonical EN)
const WORD_FLAVOR_MAP: Record<string, string> = {
  boruvka: 'blueberry',
  boruvky: 'blueberry',
  boruvkova: 'blueberry',
  boruvkovy: 'blueberry',
  blueb: 'blueberry',
  malina: 'raspberry',
  maliny: 'raspberry',
  malinova: 'raspberry',
  malinovy: 'raspberry',
  rasp: 'raspberry',
  razz: 'raspberry',
  jahoda: 'strawberry',
  jahody: 'strawberry',
  jahodova: 'strawberry',
  jahodovy: 'strawberry',
  strawb: 'strawberry',
  meloun: 'watermelon',
  melounovy: 'watermelon',
  melounova: 'watermelon',
  waterm: 'watermelon',
  broskev: 'peach',
  broskvova: 'peach',
  broskvovy: 'peach',
  jablko: 'apple',
  jablka: 'apple',
  jablecny: 'apple',
  jablecna: 'apple',
  hrozny: 'grape',
  hrozno: 'grape',
  hroznovy: 'grape',
  hroznova: 'grape',
  tresen: 'cherry',
  tresne: 'cherry',
  tresnova: 'cherry',
  tresnovy: 'cherry',
  visen: 'cherry',
  visne: 'cherry',
  visnova: 'cherry',
  ananas: 'pineapple',
  ananasovy: 'pineapple',
  ananasova: 'pineapple',
  citron: 'lemon',
  citronovy: 'lemon',
  citronova: 'lemon',
  limetka: 'lime',
  limetkovy: 'lime',
  limetkova: 'lime',
  pomeranc: 'orange',
  pomerancovy: 'orange',
  pomerancova: 'orange',
  banan: 'banana',
  bananovy: 'banana',
  bananova: 'banana',
  led: 'ice',
  ledovy: 'ice',
  ledova: 'ice',
  ledove: 'ice',
  chladivy: 'ice',
  chladiva: 'ice',
  iced: 'ice',
  cool: 'ice',
  frost: 'ice',
  freeze: 'ice',
  mata: 'mint',
  matovy: 'mint',
  matova: 'mint',
  mentol: 'mint',
  mentolovy: 'mint',
  menthol: 'mint',
  spearmint: 'mint',
  peppermint: 'mint',
  kysely: 'sour',
  kysela: 'sour',
  kysele: 'sour',
  sladky: 'sweet',
  sladka: 'sweet',
  sladke: 'sweet',
  zvykacka: 'bubblegum',
  zvykackovy: 'bubblegum',
  kola: 'cola',
  kolovy: 'cola',
  energetak: 'energy',
  tabak: 'tobacco',
  tabakovy: 'tobacco',
  vanilka: 'vanilla',
  vanilkovy: 'vanilla',
  vanilkova: 'vanilla',
  kava: 'coffee',
  kavovy: 'coffee',
  cokolada: 'chocolate',
  cokoladovy: 'chocolate',
  kokos: 'coconut',
  kokosovy: 'coconut',
  ostruzina: 'blackberry',
  ostruziny: 'blackberry',
  brusinka: 'cranberry',
  brusinky: 'cranberry',
  rybiz: 'blackcurrant',
  grejp: 'grapefruit',
  grep: 'grapefruit',
  hruska: 'pear',
  svestka: 'plum',
  merunka: 'apricot',
  lici: 'lychee',
  lychi: 'lychee',
  limonada: 'lemonade',
  mango: 'mango',
  mangovy: 'mango',
  kiwi: 'kiwi',
  guava: 'guava',
  papaja: 'papaya',
  papaya: 'papaya',
  karamel: 'caramel',
  kaktus: 'cactus',
  okurka: 'cucumber',
  zazvor: 'ginger',
  skorice: 'cinnamon',
  med: 'honey',
  mandarinka: 'tangerine',
  citrus: 'citrus',
  tropicke: 'tropical',
  tropicky: 'tropical',
  exoticke: 'tropical',
  ovoce: 'fruit',
  ovocny: 'fruit',
  bobule: 'berry',
  berries: 'berry',
};

// Generic noise words that suppliers add/omit inconsistently
const NOISE_TOKENS = new Set([
  'e',
  'eliquid',
  'liquid',
  'nikotinova',
  'nikotinove',
  'nikotin',
  'nic',
  'salt',
  'nicotine',
  'salts',
  'sol',
  'jednorazova',
  'jednorazove',
  'ecigareta',
  'cigareta',
  'vape',
  'pod',
  'cartridge',
  'napln',
  'naplne',
  'prichut',
  'prichuti',
  's',
  'se',
  'a',
  'and',
  'with',
  'pro',
  'ks',
  'kus',
  'baleni',
  'box',
  'pack',
  'ml',
  'mg',
  'mgml',
  'puffs',
  'puff',
  'potahu',
  'potah',
  'edition',
  'series',
  'original',
  'classic',
  'new',
  'verze',
  'bar',
]);

export interface CanonicalFlavorProfile {
  brand: string;
  strength: string; // e.g. "20mg", "10mg", "0mg", ""
  volume: string; // e.g. "10ml", "600", ""
  flavorTokens: string[];
  /** Strict signature combining brand + strength + sorted flavor tokens (empty if insufficient info). */
  strictSignature: string;
  /** Suggested human-readable flavor label. */
  suggestedFlavorLabel: string;
}

export function extractCanonicalFlavorProfile(
  name: string,
  explicitFlavor?: string
): CanonicalFlavorProfile {
  const norm = (name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  let working = norm.replace(/[,;/()[\]{}|+–—-]+/g, ' ').replace(/\s+/g, ' ').trim();

  // 1) Detect brand/product line
  let brand = '';
  for (const [pattern, canonicalBrand] of BRAND_PATTERNS) {
    if (pattern.test(working)) {
      brand = canonicalBrand;
      working = working.replace(pattern, ' ');
      break;
    }
  }

  // 2) Detect nicotine strength ("20mg", "20 mg/ml", "2%", "1.8%", "0mg")
  let strength = '';
  const mgMatch = working.match(/\b(\d{1,2})\s*mg(?:\s*\/\s*ml)?\b/);
  if (mgMatch) {
    strength = `${parseInt(mgMatch[1], 10)}mg`;
    working = working.replace(mgMatch[0], ' ');
  } else {
    const pctMatch = working.match(/\b(\d(?:[.,]\d)?)\s*%/);
    if (pctMatch) {
      const pct = parseFloat(pctMatch[1].replace(',', '.'));
      if (Number.isFinite(pct) && pct >= 0 && pct <= 5) {
        strength = `${Math.round(pct * 10)}mg`;
        working = working.replace(pctMatch[0], ' ');
      }
    }
  }

  // 3) Detect volume / puff count ("10ml", "2ml", "600", "800")
  let volume = '';
  const mlMatch = working.match(/\b(\d{1,3})\s*ml\b/);
  if (mlMatch) {
    volume = `${parseInt(mlMatch[1], 10)}ml`;
    working = working.replace(mlMatch[0], ' ');
  } else {
    const puffMatch = working.match(/\b(600|700|800|900|1000|1500|2000|3000|5000)\b/);
    if (puffMatch) {
      volume = puffMatch[1];
      working = working.replace(puffMatch[0], ' ');
    }
  }

  // 4) If explicitFlavor is set on the item, prioritize translating it; otherwise use remaining text
  let flavorSource = explicitFlavor
    ? explicitFlavor
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[,;/()[\]{}|+–—-]+/g, ' ')
    : working;

  for (const [re, replacement] of MULTI_WORD_FLAVOR_MAP) {
    flavorSource = flavorSource.replace(re, ` ${replacement} `);
  }

  const rawTokens = flavorSource
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  const mappedSet = new Set<string>();
  for (const tok of rawTokens) {
    if (NOISE_TOKENS.has(tok)) continue;
    if (/^\d+$/.test(tok)) continue;
    const mapped = WORD_FLAVOR_MAP[tok] || tok;
    if (mapped.length >= 2 && !NOISE_TOKENS.has(mapped)) {
      mappedSet.add(mapped);
    }
  }

  const flavorTokens = Array.from(mappedSet).sort();

  // If no known brand matched, use first meaningful non-flavor token as fallback brand
  if (!brand) {
    const firstWord = norm.replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/)[0] || '';
    if (firstWord.length >= 3 && !WORD_FLAVOR_MAP[firstWord] && !NOISE_TOKENS.has(firstWord)) {
      brand = firstWord;
    }
  }

  // Only emit a strictSignature when we have both a brand AND at least 1 flavor token
  // (or >= 2 flavor tokens) so unrelated generic products never collide!
  const strictSignature =
    flavorTokens.length >= 1 && (brand || flavorTokens.length >= 2)
      ? `${brand}|${strength}|${flavorTokens.join('+')}`
      : '';

  const suggestedFlavorLabel = flavorTokens
    .map((t) => t.charAt(0).toUpperCase() + t.slice(1))
    .join(' ');

  return {
    brand,
    strength,
    volume,
    flavorTokens,
    strictSignature,
    suggestedFlavorLabel,
  };
}

export interface SimilarProductGroup {
  id: string;
  warehouseId: string;
  reason: string;
  suggestedFlavor: string;
  recommendedMasterId: string;
  items: InventoryItem[];
}

function jaccardSimilarity(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let inter = 0;
  for (const x of setA) {
    if (setB.has(x)) inter += 1;
  }
  const union = new Set([...setA, ...setB]).size;
  return union > 0 ? inter / union : 0;
}

/**
 * Scans inventory items (per warehouse) and groups products that represent the same
 * brand + strength + flavor written differently by different suppliers.
 */
export function findSimilarProductGroups(items: InventoryItem[]): SimilarProductGroup[] {
  const byWarehouse = new Map<string, InventoryItem[]>();
  for (const item of items) {
    const wh = item.warehouseId || 'shared_main';
    const arr = byWarehouse.get(wh);
    if (arr) arr.push(item);
    else byWarehouse.set(wh, [item]);
  }

  const groups: SimilarProductGroup[] = [];

  for (const [warehouseId, whItems] of byWarehouse.entries()) {
    if (whItems.length < 2) continue;

    const profiles = whItems.map((item) => {
      const meta = parseInventoryProductMeta(item.notes);
      return {
        item,
        meta,
        profile: extractCanonicalFlavorProfile(item.name, meta.flavor || undefined),
        normName: normalizeProductText(item.name),
      };
    });

    // Union-Find grouping within this warehouse
    const parent = profiles.map((_, idx) => idx);
    const reasons = new Map<string, string>();
    const find = (i: number): number => {
      while (parent[i] !== i) {
        parent[i] = parent[parent[i]];
        i = parent[i];
      }
      return i;
    };
    const unite = (a: number, b: number, reason: string) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) {
        parent[rb] = ra;
        if (!reasons.has(String(ra))) reasons.set(String(ra), reason);
      }
    };

    // 1) Exact EAN match
    const byEan = new Map<string, number>();
    for (let i = 0; i < profiles.length; i++) {
      const ean = (profiles[i].item.ean || '').replace(/\D/g, '');
      if (ean.length >= 8) {
        const prev = byEan.get(ean);
        if (prev !== undefined) unite(prev, i, `Stejný EAN (${ean})`);
        else byEan.set(ean, i);
      }
    }

    // 2) Explicit stored alias match
    const byNormName = new Map<string, number>();
    for (let i = 0; i < profiles.length; i++) {
      if (profiles[i].normName) byNormName.set(profiles[i].normName, i);
    }
    for (let i = 0; i < profiles.length; i++) {
      for (const alias of profiles[i].meta.aliases) {
        const key = normalizeProductText(alias);
        const matchIdx = byNormName.get(key);
        if (matchIdx !== undefined && matchIdx !== i) {
          unite(i, matchIdx, 'Shoda přes uložený alias');
        }
      }
    }

    // 3) Canonical brand + strength + flavor signature match
    const byStrictSig = new Map<string, number>();
    for (let i = 0; i < profiles.length; i++) {
      const sig = profiles[i].profile.strictSignature;
      if (!sig) continue;
      const prev = byStrictSig.get(sig);
      if (prev !== undefined) {
        unite(prev, i, 'Stejná značka, síla a příchuť (CZ/EN normalizace)');
      } else {
        byStrictSig.set(sig, i);
      }
    }

    // 4) High flavor-token similarity within the same brand & compatible strength
    const byBrand = new Map<string, number[]>();
    for (let i = 0; i < profiles.length; i++) {
      const b = profiles[i].profile.brand;
      if (!b || profiles[i].profile.flavorTokens.length === 0) continue;
      const list = byBrand.get(b);
      if (list) list.push(i);
      else byBrand.set(b, [i]);
    }

    for (const indices of byBrand.values()) {
      if (indices.length < 2 || indices.length > 150) continue;
      for (let a = 0; a < indices.length; a++) {
        for (let b = a + 1; b < indices.length; b++) {
          const i = indices[a];
          const j = indices[b];
          if (find(i) === find(j)) continue;
          const pA = profiles[i].profile;
          const pB = profiles[j].profile;
          // Do not merge different nicotine strengths when both are explicitly known
          if (pA.strength && pB.strength && pA.strength !== pB.strength) continue;
          // Do not merge different volumes when both are explicitly known
          if (pA.volume && pB.volume && pA.volume !== pB.volume) continue;

          const sim = jaccardSimilarity(pA.flavorTokens, pB.flavorTokens);
          const sameFlavorExact =
            pA.flavorTokens.length > 0 &&
            pA.flavorTokens.join('+') === pB.flavorTokens.join('+');
          if (sameFlavorExact || (sim >= 0.67 && Math.min(pA.flavorTokens.length, pB.flavorTokens.length) >= 2)) {
            unite(
              i,
              j,
              sameFlavorExact
                ? 'Stejná příchuť u stejné značky (jiný zápis síly/popisu)'
                : 'Velmi podobný popis stejné příchutě'
            );
          }
        }
      }
    }

    // Collect connected components with >= 2 items
    const buckets = new Map<number, number[]>();
    for (let i = 0; i < profiles.length; i++) {
      const root = find(i);
      const arr = buckets.get(root);
      if (arr) arr.push(i);
      else buckets.set(root, [i]);
    }

    for (const [root, memberIndices] of buckets.entries()) {
      if (memberIndices.length < 2) continue;
      const groupItems = memberIndices
        .map((idx) => profiles[idx].item)
        .sort((a, b) => {
          // Prefer item with EAN, higher stock, or explicit flavor/category as master
          const scoreA =
            (a.ean ? 4 : 0) +
            (a.category ? 2 : 0) +
            (a.quantity > 0 ? 2 : 0) +
            (parseInventoryProductMeta(a.notes).flavor ? 3 : 0);
          const scoreB =
            (b.ean ? 4 : 0) +
            (b.category ? 2 : 0) +
            (b.quantity > 0 ? 2 : 0) +
            (parseInventoryProductMeta(b.notes).flavor ? 3 : 0);
          if (scoreB !== scoreA) return scoreB - scoreA;
          return b.quantity - a.quantity || a.name.localeCompare(b.name, 'cs');
        });

      const firstMeta = parseInventoryProductMeta(groupItems[0].notes);
      const firstProfile = extractCanonicalFlavorProfile(groupItems[0].name, firstMeta.flavor || undefined);

      groups.push({
        id: `${warehouseId}::${groupItems[0].id}`,
        warehouseId,
        reason: reasons.get(String(root)) || 'Podobný produkt / stejná příchuť',
        suggestedFlavor: firstMeta.flavor || firstProfile.suggestedFlavorLabel || '',
        recommendedMasterId: groupItems[0].id,
        items: groupItems,
      });
    }
  }

  return groups.sort((a, b) => b.items.length - a.items.length);
}
