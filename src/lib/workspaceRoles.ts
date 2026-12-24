/**
 * Výpočet pole `accountantEmails` na dokumentu workspace.
 *
 * Nasazená pravidla (`isWorkspaceWriter`) zakazují zápis dat každému, kdo je
 * v `accountantEmails` a zároveň není v `adminEmails`. Web proto musí pole
 * udržovat podle zamýšlené role kolegy – i když se člen týmu kvůli starším
 * pravidlům uloží jako MEMBER s "[Účetní]" v názvu.
 *
 * Modul nesmí importovat Firebase – testuje se přes `node --test`.
 */
import type { TeamMember, TeamRole } from '../types';

/** Pravidla povolují nejvýše 10 položek v `accountantEmails`. */
export const MAX_ACCOUNTANT_EMAILS = 10;

const norm = (e: string) => (e || '').trim().toLowerCase();

/** Stejné rozpoznání jako `isAccountantMember` ve format.ts (role nebo štítek v názvu). */
function isLegacyAccountant(member: Pick<TeamMember, 'role' | 'displayName'>): boolean {
  if (member.role === 'ACCOUNTANT') return true;
  if (member.role !== 'MEMBER') return false;
  return /\[účetní\]/i.test(member.displayName || '');
}

/**
 * Vrátí nové `accountantEmails` po změně role jednoho kolegy.
 *
 * - `role === 'ACCOUNTANT'` → e-mail přidat
 * - jiná role → e-mail odebrat
 * - `role === null` (kolega odebrán z týmu) → e-mail odebrat
 *
 * `members` (volitelně) doplní účetní, kteří vznikli dřív a v poli chybí
 * (role ACCOUNTANT nebo fallback MEMBER + "[Účetní]"). Vlastník se do pole
 * nikdy nedostane.
 */
export function nextAccountantEmails(params: {
  current?: string[] | null;
  targetEmail: string;
  role: TeamRole | null;
  ownerEmail: string;
  members?: Array<Pick<TeamMember, 'email' | 'role' | 'displayName'>>;
}): string[] {
  const target = norm(params.targetEmail);
  const owner = norm(params.ownerEmail);
  const set = new Set<string>((params.current || []).map(norm).filter(Boolean));

  for (const m of params.members || []) {
    const e = norm(m.email);
    if (e && e !== target && isLegacyAccountant(m)) set.add(e);
  }

  if (params.role === 'ACCOUNTANT') set.add(target);
  else set.delete(target);
  set.delete(owner);

  const list = Array.from(set);
  if (list.length > MAX_ACCOUNTANT_EMAILS) {
    throw new Error(`Maximální počet účetních v týmu je ${MAX_ACCOUNTANT_EMAILS}.`);
  }
  return list;
}

/** Je e-mail v `accountantEmails` workspace? */
export function isListedAccountant(
  accountantEmails: string[] | null | undefined,
  email: string | null | undefined
): boolean {
  if (!email) return false;
  const e = norm(email);
  return (accountantEmails || []).some((x) => norm(x) === e);
}
