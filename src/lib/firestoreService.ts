import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  increment,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type DocumentData,
  type DocumentReference,
  type Transaction,
  type WriteBatch,
} from 'firebase/firestore';
import type { User } from 'firebase/auth';
import type {
  BankTransaction,
  Client,
  Company,
  ExtractedLineItem,
  InventoryItem,
  Invoice,
  InvoiceDocumentType,
  InvoiceLineItem,
  InvoiceStatus,
  InvoiceTemplateId,
  MovementType,
  ParsedBankTx,
  PaymentMethod,
  RecurringInterval,
  StockMovement,
  TeamMember,
  TeamRole,
  Workspace,
} from '../types';
import { auth, db, handleFirestoreError, OperationType } from './firebase';
import {
  documentStockEffect,
  movementTypeForDelta,
  stockDeltasForCancel,
  stockDeltasForEdit,
  stockSignForDocumentType,
} from './stockSign';
import { invoiceDocIdForNumber, normalizeInvoiceNumber } from './invoiceDocId';
import {
  addDaysIso,
  calculateInvoiceTotals,
  czechAccountToIban,
  extractNextCompanyCounter,
  findDuplicateInvoiceNumber,
  formatCompanyAddress,
  hasAdminRights,
  nowSyncLabel,
  packInvoiceNoteWithIntro,
  round2,
  stripAccountantTag,
  toIsoDate,
} from './format';
import {
  areNamesCompatible,
  findBestMatchingInvoice,
  generateUniqueSku,
  isNonStockRecyclingFee,
  isSyntheticSku,
  normalizeSkuKey,
} from './bankParser';
import {
  appendAliasToInventoryNotes,
  composeInventoryNotesWithMeta,
  parseInventoryProductMeta,
} from './productUnification';
import { nextAccountantEmails } from './workspaceRoles';

function normalizeEmail(user: User): string {
  return (user.email || '').trim().toLowerCase();
}

function wsRoot(workspaceId: string) {
  return doc(db, 'workspaces', workspaceId);
}

/**
 * Složí Workspace z dat dokumentu. `accountantEmails` musí přežít, jinak by
 * další úprava týmu (počítaná z objektu v paměti) účetní z pole vymazala.
 */
export function workspaceFromDoc(id: string, data: unknown): Workspace {
  const raw = (data || {}) as Omit<Workspace, 'id'>;
  return {
    ...raw,
    id,
    memberEmails: Array.isArray(raw.memberEmails) ? raw.memberEmails : [],
    adminEmails: Array.isArray(raw.adminEmails) ? raw.adminEmails : [],
    accountantEmails: Array.isArray(raw.accountantEmails) ? raw.accountantEmails : [],
  };
}

/**
 * Discovers the user's shared Android/Web workspace (by `memberEmails` array-contains)
 * or initializes a new workspace matching ErpRepository.ensureWorkspaceInitialized().
 */
export async function ensureSharedWorkspace(user: User): Promise<Workspace> {
  const email = normalizeEmail(user);
  const uid = user.uid;
  const displayName = (user.displayName || email.split('@')[0] || 'Vlastník').trim().slice(0, 120);
  const path = 'workspaces';

  try {
    const snap = await getDocs(
      query(collection(db, 'workspaces'), where('memberEmails', 'array-contains', email))
    );
    const list = snap.docs.map((d) => workspaceFromDoc(d.id, d.data()));

    const chosen =
      list.find((w) => w.ownerUid !== uid) || list.find((w) => w.ownerUid === uid) || null;

    if (chosen) {
      await ensureDefaultEntitiesExist(chosen, email, displayName);
      return chosen;
    }

    const wsId = `ws_${uid}`;
    const members = [email];
    const admins = [email];

    await setDoc(wsRoot(wsId), {
      ownerUid: uid,
      ownerEmail: email,
      name: 'Společný sklad & fakturace',
      memberEmails: members,
      adminEmails: admins,
      accountantEmails: [],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    const created: Workspace = {
      id: wsId,
      ownerUid: uid,
      ownerEmail: email,
      name: 'Společný sklad & fakturace',
      memberEmails: members,
      adminEmails: admins,
      accountantEmails: [],
    };
    await ensureDefaultEntitiesExist(created, email, displayName);
    return created;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

async function ensureDefaultEntitiesExist(
  workspace: Workspace,
  email: string,
  ownerDisplayName: string
): Promise<void> {
  if (!hasAdminRights(workspace, email)) return;

  const root = wsRoot(workspace.id);
  const members = workspace.memberEmails.length > 0 ? workspace.memberEmails : [email];

  const [existingCompanies, existingWarehouses, existingTeam] = await Promise.all([
    getDocs(query(collection(root, 'companies'), where('memberEmails', 'array-contains', email))),
    getDocs(query(collection(root, 'warehouses'), where('memberEmails', 'array-contains', email))),
    getDocs(query(collection(root, 'teamMembers'), where('memberEmails', 'array-contains', email))),
  ]);

  const batch = writeBatch(db);
  let hasWrites = false;

  if (existingTeam.empty) {
    hasWrites = true;
    batch.set(doc(root, 'teamMembers', 'owner'), {
      workspaceId: workspace.id,
      email: workspace.ownerEmail.toLowerCase(),
      displayName: ownerDisplayName || 'Vlastník',
      role: 'OWNER',
      memberEmails: members,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  }

  if (existingCompanies.empty) {
    hasWrites = true;
    batch.set(doc(root, 'companies', 'company_1'), {
      workspaceId: workspace.id,
      memberEmails: members,
      name: 'Firma A s.r.o.',
      ico: '',
      dic: '',
      street: '',
      city: '',
      zip: '',
      bankName: 'Fio banka',
      bankAccount: '',
      iban: '',
      bic: '',
      fioApiToken: '',
      lastBankSyncAt: '',
      email,
      phone: '',
      invoicePrefix: String(new Date().getFullYear()),
      nextInvoiceNumber: 1,
      vatPayer: true,
      accentIndex: 0,
      invoiceTemplate: 'CLASSIC',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    batch.set(doc(root, 'companies', 'company_2'), {
      workspaceId: workspace.id,
      memberEmails: members,
      name: 'Firma B s.r.o.',
      ico: '',
      dic: '',
      street: '',
      city: '',
      zip: '',
      bankName: 'Fio banka',
      bankAccount: '',
      iban: '',
      bic: '',
      fioApiToken: '',
      lastBankSyncAt: '',
      email,
      phone: '',
      invoicePrefix: `B${new Date().getFullYear()}`,
      nextInvoiceNumber: 1,
      vatPayer: true,
      accentIndex: 1,
      invoiceTemplate: 'MODERN_BANNER',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  }

  if (existingWarehouses.empty) {
    hasWrites = true;
    batch.set(doc(root, 'warehouses', 'shared_main'), {
      workspaceId: workspace.id,
      memberEmails: members,
      name: 'Společný hlavní sklad',
      code: 'SKLAD-SPOL',
      shared: true,
      ownerCompanyId: '',
      location: 'Sdílený sklad pro obě firmy',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    batch.set(doc(root, 'warehouses', 'wh_company_1'), {
      workspaceId: workspace.id,
      memberEmails: members,
      name: 'Oddělený sklad – Firma A',
      code: 'SKLAD-FA',
      shared: false,
      ownerCompanyId: 'company_1',
      location: 'Vyhrazeno pro Firma A',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    batch.set(doc(root, 'warehouses', 'wh_company_2'), {
      workspaceId: workspace.id,
      memberEmails: members,
      name: 'Oddělený sklad – Firma B',
      code: 'SKLAD-FB',
      shared: false,
      ownerCompanyId: 'company_2',
      location: 'Vyhrazeno pro Firma B',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  }

  if (hasWrites) {
    await batch.commit();
  }
}

// =============================================================================
// TEAM & ROLE MANAGEMENT (Matches ErpRepository.kt verbatim)
// =============================================================================
async function syncMemberEmailsAcrossWorkspace(
  workspaceId: string,
  callerEmail: string,
  newMemberEmails: string[]
): Promise<void> {
  const root = wsRoot(workspaceId);
  const collsWithUpdatedAt = [
    'teamMembers',
    'companies',
    'warehouses',
    'inventory',
    'clients',
    'invoices',
    'bankTransactions',
    'expenses',
  ];

  const refsWithTs: DocumentReference[] = [];
  for (const name of collsWithUpdatedAt) {
    const snap = await getDocs(
      query(collection(root, name), where('memberEmails', 'array-contains', callerEmail))
    );
    snap.docs.forEach((d) => refsWithTs.push(d.ref));
  }

  for (let i = 0; i < refsWithTs.length; i += 400) {
    const batch = writeBatch(db);
    refsWithTs.slice(i, i + 400).forEach((ref) => {
      batch.update(ref, {
        memberEmails: newMemberEmails,
        updatedAt: serverTimestamp(),
      });
    });
    await batch.commit();
  }

  // stockMovements has no updatedAt field (matches firestore.rules)
  const movSnap = await getDocs(
    query(collection(root, 'stockMovements'), where('memberEmails', 'array-contains', callerEmail))
  );
  const movRefs = movSnap.docs.map((d) => d.ref);
  for (let i = 0; i < movRefs.length; i += 400) {
    const batch = writeBatch(db);
    movRefs.slice(i, i + 400).forEach((ref) => {
      batch.update(ref, { memberEmails: newMemberEmails });
    });
    await batch.commit();
  }
}

export async function addColleague(params: {
  workspace: Workspace;
  currentMembers: TeamMember[];
  callerEmail: string;
  displayName: string;
  emailInput: string;
  grantAdmin?: boolean;
  role?: Exclude<TeamRole, 'OWNER'>;
}): Promise<void> {
  const { workspace, currentMembers, callerEmail, displayName, emailInput, grantAdmin, role } = params;
  const myEmail = callerEmail.trim().toLowerCase();
  if (!hasAdminRights(workspace, myEmail)) {
    throw new Error('Pouze administrátor může přidávat kolegy.');
  }

  const targetRole: Exclude<TeamRole, 'OWNER'> = role || (grantAdmin ? 'ADMIN' : 'MEMBER');
  const cleanEmail = emailInput.trim().toLowerCase();
  if (!cleanEmail.includes('@') || !cleanEmail.includes('.')) {
    throw new Error('Zadejte platný e-mail kolegy.');
  }
  const nonOwnerCount = currentMembers.filter((m) => m.role !== 'OWNER').length;
  if (nonOwnerCount >= 5) {
    throw new Error('Maximální počet přidaných kolegů je 5.');
  }
  if (workspace.memberEmails.some((e) => e.toLowerCase() === cleanEmail)) {
    throw new Error(`Uživatel s e-mailem ${cleanEmail} už v týmu je.`);
  }

  const baseName = stripAccountantTag(displayName.trim() || cleanEmail.split('@')[0]).slice(0, 108);
  const updatedMembers = Array.from(
    new Set([...workspace.memberEmails.map((e) => e.toLowerCase()), cleanEmail])
  );
  const updatedAdmins =
    targetRole === 'ADMIN'
      ? Array.from(new Set([...workspace.adminEmails.map((e) => e.toLowerCase()), cleanEmail]))
      : Array.from(new Set(workspace.adminEmails.map((e) => e.toLowerCase())));
  // Podle zamýšlené role – i když se člen níže uloží fallbackem jako MEMBER + "[Účetní]".
  const updatedAccountants = nextAccountantEmails({
    current: workspace.accountantEmails,
    targetEmail: cleanEmail,
    role: targetRole,
    ownerEmail: workspace.ownerEmail,
    members: currentMembers,
  });

  const root = wsRoot(workspace.id);
  try {
    await updateDoc(root, {
      memberEmails: updatedMembers,
      adminEmails: updatedAdmins,
      accountantEmails: updatedAccountants,
      updatedAt: serverTimestamp(),
    });

    const memberRef = doc(collection(root, 'teamMembers'));
    try {
      await setDoc(memberRef, {
        workspaceId: workspace.id,
        email: cleanEmail,
        displayName: baseName,
        role: targetRole,
        memberEmails: updatedMembers,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } catch (innerErr) {
      // Fallback for live Firestore rules that only whitelist ['OWNER','ADMIN','MEMBER']
      if (targetRole === 'ACCOUNTANT') {
        await setDoc(memberRef, {
          workspaceId: workspace.id,
          email: cleanEmail,
          displayName: `${baseName} [Účetní]`.slice(0, 120),
          role: 'MEMBER',
          memberEmails: updatedMembers,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else {
        throw innerErr;
      }
    }

    await syncMemberEmailsAcrossWorkspace(workspace.id, myEmail, updatedMembers);
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `workspaces/${workspace.id}/teamMembers`);
  }
}

export async function setColleagueRole(params: {
  workspace: Workspace;
  callerEmail: string;
  member: TeamMember;
  newRole: Exclude<TeamRole, 'OWNER'>;
  /** Volitelně – doplní do accountantEmails starší účetní, kteří v poli chybí. */
  currentMembers?: TeamMember[];
}): Promise<void> {
  const { workspace, callerEmail, member, newRole, currentMembers } = params;
  const myEmail = callerEmail.trim().toLowerCase();
  if (!hasAdminRights(workspace, myEmail)) {
    throw new Error('Pouze administrátor může měnit oprávnění kolegů.');
  }
  if (member.role === 'OWNER') {
    throw new Error('Oprávnění vlastníka účtu nelze odebrat.');
  }

  const targetEmail = member.email.trim().toLowerCase();
  const makeAdmin = newRole === 'ADMIN';
  const updatedAdmins = makeAdmin
    ? Array.from(new Set([...workspace.adminEmails.map((e) => e.toLowerCase()), targetEmail]))
    : Array.from(
        new Set(
          workspace.adminEmails
            .map((e) => e.toLowerCase())
            .filter((e) => e !== targetEmail || e === workspace.ownerEmail.toLowerCase())
        )
      );

  // Podle zamýšlené role newRole, ne podle fallbacku MEMBER + "[Účetní]".
  const updatedAccountants = nextAccountantEmails({
    current: workspace.accountantEmails,
    targetEmail,
    role: newRole,
    ownerEmail: workspace.ownerEmail,
    members: currentMembers,
  });

  const cleanName = stripAccountantTag(member.displayName || member.email.split('@')[0]).slice(0, 108);
  const root = wsRoot(workspace.id);

  const commitRole = async (roleValue: TeamRole, nameValue: string) => {
    const batch = writeBatch(db);
    batch.update(root, {
      adminEmails: updatedAdmins,
      accountantEmails: updatedAccountants,
      updatedAt: serverTimestamp(),
    });
    batch.update(doc(root, 'teamMembers', member.id), {
      role: roleValue,
      displayName: nameValue,
      updatedAt: serverTimestamp(),
    });
    await batch.commit();
  };

  try {
    await commitRole(newRole, cleanName);
  } catch (error) {
    if (newRole === 'ACCOUNTANT') {
      try {
        await commitRole('MEMBER', `${cleanName} [Účetní]`.slice(0, 120));
        return;
      } catch (fallbackErr) {
        handleFirestoreError(
          fallbackErr,
          OperationType.UPDATE,
          `workspaces/${workspace.id}/teamMembers/${member.id}`
        );
      }
    }
    handleFirestoreError(
      error,
      OperationType.UPDATE,
      `workspaces/${workspace.id}/teamMembers/${member.id}`
    );
  }
}

export async function setColleagueAdminRole(params: {
  workspace: Workspace;
  callerEmail: string;
  member: TeamMember;
  makeAdmin: boolean;
}): Promise<void> {
  await setColleagueRole({
    workspace: params.workspace,
    callerEmail: params.callerEmail,
    member: params.member,
    newRole: params.makeAdmin ? 'ADMIN' : 'MEMBER',
  });
}

export async function removeColleague(params: {
  workspace: Workspace;
  callerEmail: string;
  member: TeamMember;
  /** Volitelně – doplní do accountantEmails starší účetní, kteří v poli chybí. */
  currentMembers?: TeamMember[];
}): Promise<void> {
  const { workspace, callerEmail, member, currentMembers } = params;
  const myEmail = callerEmail.trim().toLowerCase();
  if (!hasAdminRights(workspace, myEmail)) {
    throw new Error('Pouze administrátor může odebírat kolegy.');
  }
  if (member.role === 'OWNER') {
    throw new Error('Vlastníka účtu nelze odebrat.');
  }

  const targetEmail = member.email.trim().toLowerCase();
  const ownerLow = workspace.ownerEmail.toLowerCase();
  const updatedMembers = Array.from(
    new Set(
      workspace.memberEmails
        .map((e) => e.toLowerCase())
        .filter((e) => e !== targetEmail || e === ownerLow)
    )
  );
  const updatedAdmins = Array.from(
    new Set(
      workspace.adminEmails
        .map((e) => e.toLowerCase())
        .filter((e) => e !== targetEmail || e === ownerLow)
    )
  );
  const updatedAccountants = nextAccountantEmails({
    current: workspace.accountantEmails,
    targetEmail,
    role: null,
    ownerEmail: workspace.ownerEmail,
    members: currentMembers,
  });

  const root = wsRoot(workspace.id);
  const batch = writeBatch(db);
  batch.update(root, {
    memberEmails: updatedMembers,
    adminEmails: updatedAdmins,
    accountantEmails: updatedAccountants,
    updatedAt: serverTimestamp(),
  });
  batch.delete(doc(root, 'teamMembers', member.id));

  try {
    await batch.commit();
    await syncMemberEmailsAcrossWorkspace(workspace.id, myEmail, updatedMembers);
  } catch (error) {
    handleFirestoreError(
      error,
      OperationType.DELETE,
      `workspaces/${workspace.id}/teamMembers/${member.id}`
    );
  }
}

// =============================================================================
// COMPANIES & WAREHOUSES
// =============================================================================
function fioSecretDoc(workspaceId: string, companyId: string) {
  return doc(wsRoot(workspaceId), 'companies', companyId, 'secrets', 'fio');
}

export async function getCompanyFioToken(
  workspace: Workspace,
  companyId: string,
  userEmail: string
): Promise<string> {
  if (!hasAdminRights(workspace, userEmail)) return '';
  const secretRef = fioSecretDoc(workspace.id, companyId);
  try {
    const snap = await getDoc(secretRef);
    if (!snap.exists()) return '';
    return String(snap.data()?.token ?? '').trim().slice(0, 160);
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, secretRef.path);
  }
}

export async function saveCompanyFioToken(
  workspace: Workspace,
  companyId: string,
  token: string,
  userEmail: string
): Promise<void> {
  if (!hasAdminRights(workspace, userEmail)) {
    throw new Error('Fio API token může měnit pouze administrátor.');
  }
  const secretRef = fioSecretDoc(workspace.id, companyId);
  try {
    await setDoc(secretRef, {
      token: token.trim().slice(0, 160),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, secretRef.path);
  }
}

/**
 * Reads the Fio API token from `companies/{companyId}/secrets/fio` (admin only).
 * If missing/empty in `secrets/fio` while legacy `company.fioApiToken` is non-empty,
 * migrates it atomically to `secrets/fio` and clears `fioApiToken` on the company document.
 */
export async function loadOrMigrateCompanyFioToken(
  workspace: Workspace,
  company: Company,
  userEmail: string
): Promise<{ token: string; migrated: boolean }> {
  if (!hasAdminRights(workspace, userEmail)) {
    return { token: '', migrated: false };
  }
  const secretRef = fioSecretDoc(workspace.id, company.id);
  try {
    const snap = await getDoc(secretRef);
    const existingSecret = snap.exists()
      ? String(snap.data()?.token ?? '').trim().slice(0, 160)
      : '';
    if (existingSecret) {
      return { token: existingSecret, migrated: false };
    }

    const legacyToken = (company.fioApiToken || '').trim().slice(0, 160);
    if (!legacyToken) {
      return { token: '', migrated: false };
    }

    const companyRef = doc(wsRoot(workspace.id), 'companies', company.id);
    const batch = writeBatch(db);
    batch.set(secretRef, {
      token: legacyToken,
      updatedAt: serverTimestamp(),
    });
    batch.update(companyRef, {
      fioApiToken: '',
      updatedAt: serverTimestamp(),
    });
    await batch.commit();
    return { token: legacyToken, migrated: true };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, secretRef.path);
  }
}

export async function saveCompany(workspace: Workspace, company: Company): Promise<void> {
  const path = `workspaces/${workspace.id}/companies/${company.id}`;
  try {
    await updateDoc(doc(wsRoot(workspace.id), 'companies', company.id), {
      name: (company.name.trim() || 'Firma').slice(0, 160),
      ico: company.ico.trim().slice(0, 20),
      dic: company.dic.trim().slice(0, 25),
      street: company.street.trim().slice(0, 160),
      city: company.city.trim().slice(0, 120),
      zip: company.zip.trim().slice(0, 20),
      bankName: company.bankName.trim().slice(0, 80),
      bankAccount: company.bankAccount.trim().slice(0, 40),
      iban: (company.iban.trim() || czechAccountToIban(company.bankAccount) || '')
        .replace(/\s+/g, '')
        .toUpperCase()
        .slice(0, 40),
      bic: company.bic.trim().toUpperCase().slice(0, 20),
      fioApiToken: '',
      lastBankSyncAt: company.lastBankSyncAt.trim().slice(0, 40),
      email: company.email.trim().slice(0, 160),
      phone: company.phone.trim().slice(0, 40),
      invoicePrefix: company.invoicePrefix.trim().slice(0, 20),
      nextInvoiceNumber: Math.max(1, Math.min(99999999, Math.floor(company.nextInvoiceNumber || 1))),
      vatPayer: Boolean(company.vatPayer),
      accentIndex: Math.max(0, Math.min(5, Math.floor(company.accentIndex || 0))),
      invoiceTemplate: company.invoiceTemplate || 'CLASSIC',
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function createCompany(params: {
  workspace: Workspace;
  existingCompanies: Company[];
  draft: {
    name: string;
    ico: string;
    dic: string;
    street: string;
    city: string;
    zip: string;
    bankName: string;
    bankAccount: string;
    iban: string;
    bic: string;
    fioApiToken: string;
    email: string;
    phone: string;
    invoicePrefix: string;
    nextInvoiceNumber: number;
    vatPayer: boolean;
    accentIndex: number;
    invoiceTemplate: Company['invoiceTemplate'];
  };
  createDedicatedWarehouse?: boolean;
}): Promise<string> {
  const { workspace, existingCompanies, draft, createDedicatedWarehouse = true } = params;
  const cleanName = draft.name.trim().slice(0, 160);
  if (!cleanName) throw new Error('Název firmy je povinný.');

  let maxIdx = existingCompanies.length;
  for (const c of existingCompanies) {
    const m = c.id.match(/^company_(\d+)$/);
    if (m) {
      const n = Number(m[1]);
      if (n > maxIdx) maxIdx = n;
    }
  }
  const newCompanyId = `company_${maxIdx + 1}`;
  const root = wsRoot(workspace.id);
  const compRef = doc(root, 'companies', newCompanyId);

  const computedIban = (draft.iban.trim() || czechAccountToIban(draft.bankAccount) || '')
    .replace(/\s+/g, '')
    .toUpperCase()
    .slice(0, 40);

  const batch = writeBatch(db);
  batch.set(compRef, {
    workspaceId: workspace.id,
    memberEmails: workspace.memberEmails,
    name: cleanName,
    ico: draft.ico.trim().slice(0, 20),
    dic: draft.dic.trim().slice(0, 25),
    street: draft.street.trim().slice(0, 160),
    city: draft.city.trim().slice(0, 120),
    zip: draft.zip.trim().slice(0, 20),
    bankName: (draft.bankName.trim() || 'Fio banka').slice(0, 80),
    bankAccount: draft.bankAccount.trim().slice(0, 40),
    iban: computedIban,
    bic: draft.bic.trim().toUpperCase().slice(0, 20),
    fioApiToken: '',
    lastBankSyncAt: '',
    email: draft.email.trim().slice(0, 160),
    phone: draft.phone.trim().slice(0, 40),
    invoicePrefix: (draft.invoicePrefix.trim() || `F${maxIdx + 1}${new Date().getFullYear()}`).slice(0, 20),
    nextInvoiceNumber: Math.max(1, Math.min(99999999, Math.floor(draft.nextInvoiceNumber || 1))),
    vatPayer: Boolean(draft.vatPayer),
    accentIndex: Math.max(0, Math.min(5, Math.floor(draft.accentIndex || 0))),
    invoiceTemplate: draft.invoiceTemplate || 'CLASSIC',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  const cleanFioToken = draft.fioApiToken.trim().slice(0, 160);
  if (cleanFioToken) {
    batch.set(fioSecretDoc(workspace.id, newCompanyId), {
      token: cleanFioToken,
      updatedAt: serverTimestamp(),
    });
  }

  if (createDedicatedWarehouse) {
    const whRef = doc(root, 'warehouses', `wh_${newCompanyId}`);
    batch.set(whRef, {
      workspaceId: workspace.id,
      memberEmails: workspace.memberEmails,
      name: `Oddělený sklad – ${cleanName}`.slice(0, 120),
      code: `SKLAD-F${maxIdx + 1}`.slice(0, 40),
      shared: false,
      ownerCompanyId: newCompanyId,
      location: `Vyhrazeno pro ${cleanName}`.slice(0, 160),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  }

  try {
    await batch.commit();
    return newCompanyId;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, compRef.path);
  }
}

export async function createWarehouse(params: {
  workspace: Workspace;
  name: string;
  code: string;
  shared: boolean;
  ownerCompanyId: string;
  location: string;
}): Promise<void> {
  const { workspace, name, code, shared, ownerCompanyId, location } = params;
  const cleanName = name.trim().slice(0, 120);
  if (!cleanName) throw new Error('Název skladu je povinný.');
  const cleanCode = (code.trim().toUpperCase() || `SKL-${Date.now() % 1000}`).slice(0, 40);

  const ref = doc(collection(wsRoot(workspace.id), 'warehouses'));
  try {
    await setDoc(ref, {
      workspaceId: workspace.id,
      memberEmails: workspace.memberEmails,
      name: cleanName,
      code: cleanCode,
      shared: Boolean(shared),
      ownerCompanyId: shared ? '' : ownerCompanyId.slice(0, 64),
      location: location.trim().slice(0, 160),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, ref.path);
  }
}

// =============================================================================
// INVENTORY & STOCK MOVEMENTS
// =============================================================================
export async function saveInventoryItem(params: {
  workspace: Workspace;
  item: Partial<InventoryItem> & { id?: string };
  activeCompanyId: string;
  documentRef?: string;
}): Promise<void> {
  const { workspace, item, activeCompanyId, documentRef = 'Ruční úprava' } = params;
  const cleanName = (item.name || '').trim().slice(0, 200);
  if (!cleanName) throw new Error('Název zboží je povinný.');
  const cleanSku = (item.sku || '').trim().slice(0, 64) || `SKU-${Date.now() % 100000}`;
  const safeVat = item.vatRate === 0 || item.vatRate === 12 || item.vatRate === 21 ? item.vatRate : 21;
  const safeUnit = (item.unit || 'ks').trim().slice(0, 20) || 'ks';
  const safeWarehouse = (item.warehouseId || 'shared_main').trim().slice(0, 64);

  const root = wsRoot(workspace.id);
  const coll = collection(root, 'inventory');

  try {
    if (!item.id) {
      const ref = doc(coll);
      const qty = round2(Number(item.quantity ?? 0));
      const purchasePrice = Math.max(0, round2(Number(item.purchasePrice ?? 0)));
      const batch = writeBatch(db);

      batch.set(ref, {
        workspaceId: workspace.id,
        memberEmails: workspace.memberEmails,
        sku: cleanSku,
        name: cleanName,
        ean: (item.ean || '').trim().slice(0, 40),
        category: (item.category || '').trim().slice(0, 80),
        unit: safeUnit,
        quantity: qty,
        minQuantity: Math.max(0, round2(Number(item.minQuantity ?? 0))),
        purchasePrice,
        salePrice: Math.max(0, round2(Number(item.salePrice ?? 0))),
        vatRate: safeVat,
        warehouseId: safeWarehouse,
        supplierName: (item.supplierName || '').trim().slice(0, 160),
        notes: (item.notes || '').trim().slice(0, 500),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      if (qty !== 0) {
        batch.set(doc(collection(root, 'stockMovements')), {
          workspaceId: workspace.id,
          memberEmails: workspace.memberEmails,
          itemId: ref.id,
          itemName: cleanName,
          itemSku: cleanSku,
          warehouseId: safeWarehouse,
          companyId: activeCompanyId || 'company_1',
          movementType: 'RECEIPT',
          quantityDelta: qty,
          unit: safeUnit,
          unitPrice: purchasePrice,
          documentRef: documentRef.slice(0, 100),
          note: 'Založení skladové karty',
          createdAt: serverTimestamp(),
        });
      }

      await batch.commit();
    } else {
      await updateDoc(doc(coll, item.id), {
        sku: cleanSku,
        name: cleanName,
        ean: (item.ean || '').trim().slice(0, 40),
        category: (item.category || '').trim().slice(0, 80),
        unit: safeUnit,
        quantity: round2(Number(item.quantity ?? 0)),
        minQuantity: Math.max(0, round2(Number(item.minQuantity ?? 0))),
        purchasePrice: Math.max(0, round2(Number(item.purchasePrice ?? 0))),
        salePrice: Math.max(0, round2(Number(item.salePrice ?? 0))),
        vatRate: safeVat,
        warehouseId: safeWarehouse,
        supplierName: (item.supplierName || '').trim().slice(0, 160),
        notes: (item.notes || '').trim().slice(0, 500),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `workspaces/${workspace.id}/inventory`);
  }
}

export async function adjustInventoryStock(params: {
  workspace: Workspace;
  item: InventoryItem;
  delta: number;
  activeCompanyId: string;
  documentRef?: string;
  note?: string;
}): Promise<void> {
  const { workspace, item, delta, activeCompanyId, documentRef = 'Ruční úprava', note = '' } = params;
  const roundedDelta = round2(delta);
  if (roundedDelta === 0) return;

  const root = wsRoot(workspace.id);
  const newQty = round2(item.quantity + roundedDelta);
  const batch = writeBatch(db);

  batch.update(doc(root, 'inventory', item.id), {
    quantity: newQty,
    updatedAt: serverTimestamp(),
  });

  batch.set(doc(collection(root, 'stockMovements')), {
    workspaceId: workspace.id,
    memberEmails: workspace.memberEmails,
    itemId: item.id,
    itemName: item.name.slice(0, 200),
    itemSku: item.sku.slice(0, 64),
    warehouseId: item.warehouseId || 'shared_main',
    companyId: activeCompanyId || 'company_1',
    movementType: roundedDelta > 0 ? 'RECEIPT' : 'ISSUE',
    quantityDelta: roundedDelta,
    unit: (item.unit || 'ks').slice(0, 20),
    unitPrice: Math.max(0, round2(roundedDelta > 0 ? item.purchasePrice : item.salePrice)),
    documentRef: documentRef.slice(0, 100),
    note: (note || (roundedDelta > 0 ? 'Příjem na sklad' : 'Výdej ze skladu')).slice(0, 300),
    createdAt: serverTimestamp(),
  });

  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(
      error,
      OperationType.UPDATE,
      `workspaces/${workspace.id}/inventory/${item.id}`
    );
  }
}

export async function updateMinQuantity(
  workspaceId: string,
  itemId: string,
  newMinQuantity: number
): Promise<void> {
  const path = `workspaces/${workspaceId}/inventory/${itemId}`;
  try {
    await updateDoc(doc(wsRoot(workspaceId), 'inventory', itemId), {
      minQuantity: Math.max(0, round2(newMinQuantity)),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteInventoryItem(workspaceId: string, itemId: string): Promise<void> {
  const path = `workspaces/${workspaceId}/inventory/${itemId}`;
  try {
    await deleteDoc(doc(wsRoot(workspaceId), 'inventory', itemId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function bulkUpdateInventoryPrices(params: {
  workspace: Workspace;
  items: InventoryItem[];
  targetField: 'SALE' | 'PURCHASE' | 'BOTH';
  mode: 'PERCENT' | 'DELTA' | 'SET' | 'MARGIN_FROM_PURCHASE';
  value: number;
}): Promise<number> {
  const { workspace, items, targetField, mode, value } = params;
  if (items.length === 0) return 0;

  const root = wsRoot(workspace.id);
  const calc = (current: number): number => {
    if (mode === 'PERCENT') return Math.max(0, round2(current * (1 + value / 100)));
    if (mode === 'DELTA') return Math.max(0, round2(current + value));
    if (mode === 'SET') return Math.max(0, round2(value));
    return current;
  };

  for (let i = 0; i < items.length; i += 350) {
    const chunk = items.slice(i, i + 350);
    const batch = writeBatch(db);
    for (const item of chunk) {
      const patch: Record<string, unknown> = { updatedAt: serverTimestamp() };
      if (mode === 'MARGIN_FROM_PURCHASE') {
        patch.salePrice = Math.max(0, round2(item.purchasePrice * (1 + value / 100)));
      } else {
        if (targetField === 'PURCHASE' || targetField === 'BOTH') {
          patch.purchasePrice = calc(item.purchasePrice);
        }
        if (targetField === 'SALE' || targetField === 'BOTH') {
          patch.salePrice = calc(item.salePrice);
        }
      }
      batch.update(doc(root, 'inventory', item.id), patch);
    }
    try {
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `workspaces/${workspace.id}/inventory`);
    }
  }
  return items.length;
}

export async function bulkApplyItemPriceChanges(params: {
  workspace: Workspace;
  changes: Array<{
    itemId: string;
    purchasePrice?: number;
    salePrice?: number;
    notes?: string;
  }>;
}): Promise<number> {
  const { workspace, changes } = params;
  const valid = changes.filter((c) => c.itemId);
  if (valid.length === 0) return 0;

  const root = wsRoot(workspace.id);
  for (let i = 0; i < valid.length; i += 350) {
    const chunk = valid.slice(i, i + 350);
    const batch = writeBatch(db);
    for (const c of chunk) {
      const patch: Record<string, unknown> = { updatedAt: serverTimestamp() };
      if (c.purchasePrice !== undefined && Number.isFinite(c.purchasePrice)) {
        patch.purchasePrice = Math.max(0, round2(c.purchasePrice));
      }
      if (c.salePrice !== undefined && Number.isFinite(c.salePrice)) {
        patch.salePrice = Math.max(0, round2(c.salePrice));
      }
      if (c.notes !== undefined) {
        patch.notes = c.notes.trim().slice(0, 500);
      }
      batch.update(doc(root, 'inventory', c.itemId), patch);
    }
    try {
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `workspaces/${workspace.id}/inventory`);
    }
  }
  return valid.length;
}

export async function bulkAdjustInventoryQuantity(params: {
  workspace: Workspace;
  items: InventoryItem[];
  activeCompanyId: string;
  mode: 'ADD' | 'SUBTRACT' | 'SET';
  value: number;
  documentRef?: string;
  note?: string;
}): Promise<number> {
  const {
    workspace,
    items,
    activeCompanyId,
    mode,
    value,
    documentRef = 'Hromadná úprava',
    note = '',
  } = params;
  if (items.length === 0) return 0;

  const root = wsRoot(workspace.id);
  let updated = 0;

  for (let i = 0; i < items.length; i += 180) {
    const chunk = items.slice(i, i + 180);
    const batch = writeBatch(db);
    let ops = 0;

    for (const item of chunk) {
      let newQty = item.quantity;
      if (mode === 'ADD') newQty = round2(item.quantity + Math.abs(value));
      else if (mode === 'SUBTRACT') newQty = round2(item.quantity - Math.abs(value));
      else if (mode === 'SET') newQty = round2(value);

      const delta = round2(newQty - item.quantity);
      if (delta === 0) continue;

      ops++;
      updated++;
      batch.update(doc(root, 'inventory', item.id), {
        quantity: newQty,
        updatedAt: serverTimestamp(),
      });
      batch.set(doc(collection(root, 'stockMovements')), {
        workspaceId: workspace.id,
        memberEmails: workspace.memberEmails,
        itemId: item.id,
        itemName: item.name.slice(0, 200),
        itemSku: item.sku.slice(0, 64),
        warehouseId: item.warehouseId || 'shared_main',
        companyId: activeCompanyId || 'company_1',
        movementType: delta > 0 ? 'RECEIPT' : 'ISSUE',
        quantityDelta: delta,
        unit: (item.unit || 'ks').slice(0, 20),
        unitPrice: Math.max(0, round2(delta > 0 ? item.purchasePrice : item.salePrice)),
        documentRef: (documentRef.trim() || 'Hromadná úprava').slice(0, 100),
        note: (
          note.trim() ||
          (mode === 'SET'
            ? `Hromadné nastavení stavu (${item.quantity} → ${newQty})`
            : delta > 0
              ? 'Hromadný příjem na sklad'
              : 'Hromadný výdej ze skladu')
        ).slice(0, 300),
        createdAt: serverTimestamp(),
      });
    }

    if (ops > 0) {
      try {
        await batch.commit();
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, `workspaces/${workspace.id}/inventory`);
      }
    }
  }
  return updated;
}

export async function bulkEditInventoryFields(params: {
  workspace: Workspace;
  items: InventoryItem[];
  patch: {
    category?: string;
    vatRate?: number;
    supplierName?: string;
    warehouseId?: string;
    minQuantity?: number;
    unit?: string;
    notes?: string;
  };
}): Promise<number> {
  const { workspace, items, patch } = params;
  if (items.length === 0) return 0;

  const updatePayload: Record<string, unknown> = { updatedAt: serverTimestamp() };
  if (patch.category !== undefined) updatePayload.category = patch.category.trim().slice(0, 80);
  if (patch.vatRate !== undefined) {
    updatePayload.vatRate =
      patch.vatRate === 0 || patch.vatRate === 12 || patch.vatRate === 21 ? patch.vatRate : 21;
  }
  if (patch.supplierName !== undefined) {
    updatePayload.supplierName = patch.supplierName.trim().slice(0, 160);
  }
  if (patch.warehouseId !== undefined && patch.warehouseId.trim()) {
    updatePayload.warehouseId = patch.warehouseId.trim().slice(0, 64);
  }
  if (patch.minQuantity !== undefined) {
    updatePayload.minQuantity = Math.max(0, round2(patch.minQuantity));
  }
  if (patch.unit !== undefined && patch.unit.trim()) {
    updatePayload.unit = patch.unit.trim().slice(0, 20);
  }
  if (patch.notes !== undefined) {
    updatePayload.notes = patch.notes.trim().slice(0, 500);
  }

  if (Object.keys(updatePayload).length <= 1) return 0;

  const root = wsRoot(workspace.id);
  for (let i = 0; i < items.length; i += 350) {
    const chunk = items.slice(i, i + 350);
    const batch = writeBatch(db);
    for (const item of chunk) {
      batch.update(doc(root, 'inventory', item.id), updatePayload);
    }
    try {
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `workspaces/${workspace.id}/inventory`);
    }
  }
  return items.length;
}

export async function bulkAssignItemCategories(params: {
  workspace: Workspace;
  assignments: Array<{ itemId: string; category: string }>;
}): Promise<number> {
  const { workspace, assignments } = params;
  const valid = assignments.filter((a) => a.itemId && a.category.trim().length > 0);
  if (valid.length === 0) return 0;

  const root = wsRoot(workspace.id);
  for (let i = 0; i < valid.length; i += 350) {
    const chunk = valid.slice(i, i + 350);
    const batch = writeBatch(db);
    for (const { itemId, category } of chunk) {
      batch.update(doc(root, 'inventory', itemId), {
        category: category.trim().slice(0, 80),
        updatedAt: serverTimestamp(),
      });
    }
    try {
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `workspaces/${workspace.id}/inventory`);
    }
  }
  return valid.length;
}

export async function bulkDuplicateInventoryItems(params: {
  workspace: Workspace;
  items: InventoryItem[];
  activeCompanyId: string;
  targetWarehouseId: string;
  resetQuantity: boolean;
  skuSuffix: string;
}): Promise<number> {
  const { workspace, items, activeCompanyId, targetWarehouseId, resetQuantity, skuSuffix } = params;
  if (items.length === 0) return 0;

  const root = wsRoot(workspace.id);
  const coll = collection(root, 'inventory');
  const suffix = skuSuffix.trim().slice(0, 16);

  for (let i = 0; i < items.length; i += 180) {
    const chunk = items.slice(i, i + 180);
    const batch = writeBatch(db);

    for (const item of chunk) {
      const targetWh = targetWarehouseId || item.warehouseId || 'shared_main';
      const sameWh = targetWh === item.warehouseId;
      const effSuffix = suffix || (sameWh ? '-KOP' : '');
      const newSku = `${item.sku}${effSuffix}`.slice(0, 64);
      const newName = (sameWh ? `${item.name} (kopie)` : item.name).slice(0, 200);
      const qty = resetQuantity ? 0 : round2(item.quantity);
      const newRef = doc(coll);

      batch.set(newRef, {
        workspaceId: workspace.id,
        memberEmails: workspace.memberEmails,
        sku: newSku,
        name: newName,
        ean: sameWh ? '' : item.ean.slice(0, 40),
        category: item.category.slice(0, 80),
        unit: (item.unit || 'ks').slice(0, 20),
        quantity: qty,
        minQuantity: Math.max(0, round2(item.minQuantity)),
        purchasePrice: Math.max(0, round2(item.purchasePrice)),
        salePrice: Math.max(0, round2(item.salePrice)),
        vatRate: item.vatRate === 0 || item.vatRate === 12 || item.vatRate === 21 ? item.vatRate : 21,
        warehouseId: targetWh.slice(0, 64),
        supplierName: item.supplierName.slice(0, 160),
        notes: item.notes.slice(0, 500),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      if (qty !== 0) {
        batch.set(doc(collection(root, 'stockMovements')), {
          workspaceId: workspace.id,
          memberEmails: workspace.memberEmails,
          itemId: newRef.id,
          itemName: newName,
          itemSku: newSku,
          warehouseId: targetWh.slice(0, 64),
          companyId: activeCompanyId || 'company_1',
          movementType: 'RECEIPT',
          quantityDelta: qty,
          unit: (item.unit || 'ks').slice(0, 20),
          unitPrice: Math.max(0, round2(item.purchasePrice)),
          documentRef: 'Hromadná kopie',
          note: `Zkopírováno z karty ${item.sku}`.slice(0, 300),
          createdAt: serverTimestamp(),
        });
      }
    }

    try {
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, `workspaces/${workspace.id}/inventory`);
    }
  }
  return items.length;
}

export async function bulkDeleteInventoryItems(
  workspaceId: string,
  itemIds: string[]
): Promise<number> {
  if (itemIds.length === 0) return 0;
  const root = wsRoot(workspaceId);
  for (let i = 0; i < itemIds.length; i += 350) {
    const chunk = itemIds.slice(i, i + 350);
    const batch = writeBatch(db);
    for (const id of chunk) {
      batch.delete(doc(root, 'inventory', id));
    }
    try {
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, `workspaces/${workspaceId}/inventory`);
    }
  }
  return itemIds.length;
}

export async function commitInventoryAudit(params: {
  workspace: Workspace;
  activeCompanyId: string;
  adjustments: Array<{ item: InventoryItem; countedQty: number }>;
  documentRef?: string;
}): Promise<number> {
  const { workspace, activeCompanyId, adjustments, documentRef } = params;
  const diffs = adjustments
    .map((a) => ({
      item: a.item,
      countedQty: round2(a.countedQty),
      delta: round2(a.countedQty - a.item.quantity),
    }))
    .filter((d) => d.delta !== 0);

  if (diffs.length === 0) return 0;

  const root = wsRoot(workspace.id);
  const docLabel = (documentRef || `Inventura ${toIsoDate()}`).slice(0, 100);

  for (let i = 0; i < diffs.length; i += 180) {
    const chunk = diffs.slice(i, i + 180);
    const batch = writeBatch(db);

    for (const { item, countedQty, delta } of chunk) {
      batch.update(doc(root, 'inventory', item.id), {
        quantity: countedQty,
        updatedAt: serverTimestamp(),
      });
      batch.set(doc(collection(root, 'stockMovements')), {
        workspaceId: workspace.id,
        memberEmails: workspace.memberEmails,
        itemId: item.id,
        itemName: item.name.slice(0, 200),
        itemSku: item.sku.slice(0, 64),
        warehouseId: item.warehouseId || 'shared_main',
        companyId: activeCompanyId || 'company_1',
        movementType: delta > 0 ? 'RECEIPT' : 'ISSUE',
        quantityDelta: delta,
        unit: (item.unit || 'ks').slice(0, 20),
        unitPrice: Math.max(0, round2(item.purchasePrice)),
        documentRef: docLabel,
        note: `Inventurní ${delta > 0 ? 'přebytek' : 'manko'} (${item.quantity} → ${countedQty})`.slice(
          0,
          300
        ),
        createdAt: serverTimestamp(),
      });
    }

    try {
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `workspaces/${workspace.id}/inventory`);
    }
  }

  return diffs.length;
}

/**
 * Bulk stock-in commit for Smart Stock In (AI Příjemka / CSV Import).
 * Safely accumulates quantities if multiple rows target the same inventory card,
 * deduplicates identical new items within the same batch, and preserves exact warehouse alignment.
 */
export async function commitBulkStockIn(params: {
  workspace: Workspace;
  warehouseId: string;
  companyId: string;
  supplierName: string;
  documentNumber: string;
  defaultCategory?: string;
  currency?: string;
  exchangeRate?: number;
  items: ExtractedLineItem[];
  existingInventory: InventoryItem[];
  onCardMutated?: (card: InventoryItem) => void;
}): Promise<number> {
  const {
    workspace,
    warehouseId,
    companyId,
    supplierName,
    documentNumber,
    defaultCategory = '',
    currency,
    exchangeRate,
    items,
    existingInventory,
    onCardMutated,
  } = params;
  const selected = items.filter(
    (i) => i.selected && i.name.trim() && i.quantity > 0 && !isNonStockRecyclingFee(i.name, i.sku)
  );
  if (selected.length === 0) return 0;

  const invMap = new Map(existingInventory.map((i) => [i.id, i]));
  const root = wsRoot(workspace.id);
  const safeWh = warehouseId || 'shared_main';
  const safeCompany = companyId || 'company_1';
  const docRefLabel = (documentNumber || 'AI Příjemka').slice(0, 100);
  const cleanDefaultCategory = defaultCategory.trim().slice(0, 80);
  const fxTag =
    currency && currency !== 'CZK' && exchangeRate && exchangeRate > 0
      ? ` (${currency}, kurz ${exchangeRate} Kč)`
      : '';

  const normalizeKey = (s: string) =>
    (s || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();

  // Track running quantity across the entire commit so duplicate rows for the same card accumulate
  const runningQty = new Map<string, number>();
  const createdInRunByKey = new Map<
    string,
    { id: string; sku: string; warehouseId: string; qty: number }
  >();
  const takenSkus = new Set(existingInventory.map((i) => normalizeSkuKey(i.sku)).filter(Boolean));

  for (let i = 0; i < selected.length; i += 180) {
    const chunk = selected.slice(i, i + 180);
    const batch = writeBatch(db);

    for (const line of chunk) {
      let existing = line.matchedInventoryId ? invMap.get(line.matchedInventoryId) : undefined;
      const qty = Math.max(0.01, round2(Number(line.quantity || 0)));
      const purchasePrice = Math.max(0, round2(Number(line.purchasePrice || 0)));
      const salePrice = Math.max(0, round2(Number(line.suggestedSalePrice || 0)));
      const vatRate =
        line.vatRate === 0 || line.vatRate === 12 || line.vatRate === 21 ? line.vatRate : 21;
      const unit = (line.unit || 'ks').trim().slice(0, 20) || 'ks';
      const rawSku = (line.sku || '').trim().slice(0, 64);
      const name = line.name.trim().slice(0, 200);
      const ean = (line.ean || '').trim().slice(0, 40);
      const lineCategory = (line.category ?? '').trim().slice(0, 80) || cleanDefaultCategory;

      // Fallback exact/alias/flavor match in target warehouse if user did not explicitly force "new card"
      if (!existing && !line.manualMatchLock) {
        const nameKey = normalizeKey(name);
        existing = existingInventory.find(
          (inv) =>
            inv.warehouseId === safeWh &&
            ((ean.length >= 8 && inv.ean === ean) ||
              (nameKey.length >= 2 && areNamesCompatible(inv.name, name, inv.notes)))
        );
      }

      let itemId: string;
      let itemSku: string;
      let movementWh = safeWh;

      if (existing) {
        itemId = existing.id;
        itemSku = existing.sku || rawSku || generateUniqueSku(name, takenSkus);
        movementWh = existing.warehouseId || safeWh;
        const baseQty = runningQty.has(existing.id)
          ? runningQty.get(existing.id)!
          : Number(existing.quantity || 0);
        const nextQty = round2(baseQty + qty);
        runningQty.set(existing.id, nextQty);

        const nextNotes = appendAliasToInventoryNotes(existing.notes, name, existing.name);
        const updatePatch: Record<string, unknown> = {
          quantity: nextQty,
          purchasePrice: purchasePrice > 0 ? purchasePrice : Number(existing.purchasePrice || 0),
          salePrice: salePrice > 0 ? salePrice : Number(existing.salePrice || 0),
          supplierName: (supplierName || existing.supplierName || '').slice(0, 160),
          updatedAt: serverTimestamp(),
        };
        if (lineCategory && !existing.category) {
          updatePatch.category = lineCategory;
        }
        if (nextNotes !== (existing.notes || '')) {
          updatePatch.notes = nextNotes;
          existing.notes = nextNotes;
        }
        batch.update(doc(root, 'inventory', existing.id), updatePatch);
        onCardMutated?.({
          ...existing,
          quantity: nextQty,
          purchasePrice: purchasePrice > 0 ? purchasePrice : Number(existing.purchasePrice || 0),
          salePrice: salePrice > 0 ? salePrice : Number(existing.salePrice || 0),
          category: existing.category || lineCategory,
          notes: nextNotes,
        });
      } else {
        const dedupKey = `${safeWh}::${normalizeKey(name)}`;
        const alreadyCreated = createdInRunByKey.get(dedupKey);
        if (alreadyCreated) {
          itemId = alreadyCreated.id;
          itemSku = alreadyCreated.sku;
          movementWh = alreadyCreated.warehouseId;
          alreadyCreated.qty = round2(alreadyCreated.qty + qty);
          batch.update(doc(root, 'inventory', itemId), {
            quantity: alreadyCreated.qty,
            updatedAt: serverTimestamp(),
          });
          onCardMutated?.({
            id: itemId,
            workspaceId: workspace.id,
            memberEmails: workspace.memberEmails,
            sku: itemSku,
            name,
            ean,
            category: lineCategory,
            unit,
            quantity: alreadyCreated.qty,
            minQuantity: 0,
            purchasePrice,
            salePrice,
            vatRate,
            warehouseId: safeWh,
            supplierName: supplierName.trim().slice(0, 160),
            notes: '',
          });
        } else {
          const newRef = doc(collection(root, 'inventory'));
          itemId = newRef.id;
          // Never reuse a synthetic (SKU-001..008) or colliding SKU on a brand new card
          const needsUniqueSku =
            !rawSku || isSyntheticSku(rawSku) || takenSkus.has(normalizeSkuKey(rawSku));
          itemSku = needsUniqueSku ? generateUniqueSku(name, takenSkus) : rawSku;
          takenSkus.add(normalizeSkuKey(itemSku));

          movementWh = safeWh;
          createdInRunByKey.set(dedupKey, { id: itemId, sku: itemSku, warehouseId: safeWh, qty });

          batch.set(newRef, {
            workspaceId: workspace.id,
            memberEmails: workspace.memberEmails,
            sku: itemSku,
            name,
            ean,
            category: lineCategory,
            unit,
            quantity: qty,
            minQuantity: 0,
            purchasePrice,
            salePrice,
            vatRate,
            warehouseId: safeWh,
            supplierName: supplierName.trim().slice(0, 160),
            notes: `Naskladněno z dokladu ${docRefLabel}${fxTag}`.slice(0, 500),
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });

          onCardMutated?.({
            id: itemId,
            workspaceId: workspace.id,
            memberEmails: workspace.memberEmails,
            sku: itemSku,
            name,
            ean,
            category: lineCategory,
            unit,
            quantity: qty,
            minQuantity: 0,
            purchasePrice,
            salePrice,
            vatRate,
            warehouseId: safeWh,
            supplierName: supplierName.trim().slice(0, 160),
            notes: `Naskladněno z dokladu ${docRefLabel}${fxTag}`.slice(0, 500),
          });
        }
      }

      batch.set(doc(collection(root, 'stockMovements')), {
        workspaceId: workspace.id,
        memberEmails: workspace.memberEmails,
        itemId,
        itemName: name,
        itemSku,
        warehouseId: movementWh,
        companyId: safeCompany,
        movementType: 'RECEIPT',
        quantityDelta: qty,
        unit,
        unitPrice: purchasePrice,
        documentRef: docRefLabel,
        note: `Příjemka${supplierName ? ` – ${supplierName}` : ''}${fxTag}`.slice(0, 300),
        createdAt: serverTimestamp(),
      });
    }

    try {
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, `workspaces/${workspace.id}/inventory`);
    }
  }

  return selected.length;
}

/**
 * Updates a single inventory item's unified flavor label ([Příchuť: ...]) and supplier name aliases
 * ([Aliasy: ...]) inside `notes` while preserving [Cena: ...] and user notes.
 */
export async function updateInventoryProductMeta(params: {
  workspaceId: string;
  item: InventoryItem;
  flavor?: string;
  aliases?: string[];
  newName?: string;
}): Promise<void> {
  const { workspaceId, item, flavor, aliases, newName } = params;
  const nextNotes = composeInventoryNotesWithMeta(item.notes, { flavor, aliases });
  const patch: Record<string, unknown> = {
    notes: nextNotes,
    updatedAt: serverTimestamp(),
  };
  if (newName && newName.trim() && newName.trim() !== item.name) {
    patch.name = newName.trim().slice(0, 200);
  }
  const path = `workspaces/${workspaceId}/inventory/${item.id}`;
  try {
    await updateDoc(doc(wsRoot(workspaceId), 'inventory', item.id), patch);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

/**
 * Merges duplicate/variant inventory cards from different suppliers into one canonical master card:
 * - Sums stock quantities into the master card
 * - Preserves best non-empty EAN / category / prices
 * - Stores all merged variant names & aliases into master.notes ([Aliasy: ...]) + optional [Příchuť: ...]
 *   so future delivery notes from any supplier automatically map to the unified master card
 * - Re-links stock movements from merged cards to the master card and deletes the duplicate cards
 */
export async function mergeInventoryItemsIntoCanonical(params: {
  workspace: Workspace;
  activeCompanyId: string;
  masterItem: InventoryItem;
  duplicateItems: InventoryItem[];
  canonicalName?: string;
  canonicalFlavor?: string;
  extraAliases?: string[];
  movements?: StockMovement[];
}): Promise<{ mergedCount: number; totalQuantity: number }> {
  const {
    workspace,
    activeCompanyId,
    masterItem,
    duplicateItems,
    canonicalName,
    canonicalFlavor,
    extraAliases = [],
    movements = [],
  } = params;

  const duplicates = duplicateItems.filter((d) => d.id !== masterItem.id);
  if (duplicates.length === 0) {
    return { mergedCount: 0, totalQuantity: masterItem.quantity };
  }

  const root = wsRoot(workspace.id);
  const resolvedName = (canonicalName?.trim() || masterItem.name).slice(0, 200);
  const addedQty = round2(duplicates.reduce((s, d) => s + Number(d.quantity || 0), 0));
  const totalQuantity = round2(Number(masterItem.quantity || 0) + addedQty);

  const bestEan = (
    masterItem.ean?.trim() ||
    duplicates.find((d) => (d.ean || '').replace(/\D/g, '').length >= 8)?.ean?.trim() ||
    ''
  ).slice(0, 40);

  const bestCategory = (
    masterItem.category?.trim() ||
    duplicates.find((d) => (d.category || '').trim())?.category?.trim() ||
    ''
  ).slice(0, 80);

  const bestPurchase =
    masterItem.purchasePrice > 0
      ? masterItem.purchasePrice
      : duplicates.find((d) => d.purchasePrice > 0)?.purchasePrice || 0;
  const bestSale =
    masterItem.salePrice > 0
      ? masterItem.salePrice
      : duplicates.find((d) => d.salePrice > 0)?.salePrice || 0;

  // Collect all aliases: old master name (if renamed), all duplicate names, all existing aliases
  const masterMeta = parseInventoryProductMeta(masterItem.notes);
  const collectedAliases: string[] = [...masterMeta.aliases, ...extraAliases];
  if (masterItem.name.trim() && masterItem.name.trim() !== resolvedName) {
    collectedAliases.push(masterItem.name.trim());
  }
  for (const dup of duplicates) {
    if (dup.name.trim() && dup.name.trim() !== resolvedName) {
      collectedAliases.push(dup.name.trim());
    }
    const dupMeta = parseInventoryProductMeta(dup.notes);
    collectedAliases.push(...dupMeta.aliases);
  }

  const nextFlavor =
    canonicalFlavor !== undefined
      ? canonicalFlavor.trim()
      : masterMeta.flavor ||
        duplicates.map((d) => parseInventoryProductMeta(d.notes).flavor).find(Boolean) ||
        '';

  const nextNotes = composeInventoryNotesWithMeta(masterItem.notes, {
    flavor: nextFlavor,
    aliases: collectedAliases,
  });

  const duplicateIds = new Set(duplicates.map((d) => d.id));
  const linkedMovements = movements.filter((m) => m.itemId && duplicateIds.has(m.itemId));

  // Commit master update + duplicate deletes + audit movement + relinked movements in safe chunks
  const masterBatch = writeBatch(db);
  masterBatch.update(doc(root, 'inventory', masterItem.id), {
    name: resolvedName,
    quantity: totalQuantity,
    ean: bestEan,
    category: bestCategory,
    purchasePrice: round2(bestPurchase),
    salePrice: round2(bestSale),
    notes: nextNotes,
    updatedAt: serverTimestamp(),
  });

  for (const dup of duplicates) {
    masterBatch.delete(doc(root, 'inventory', dup.id));
  }

  if (addedQty !== 0) {
    masterBatch.set(doc(collection(root, 'stockMovements')), {
      workspaceId: workspace.id,
      memberEmails: workspace.memberEmails,
      itemId: masterItem.id,
      itemName: resolvedName,
      itemSku: masterItem.sku,
      warehouseId: masterItem.warehouseId,
      companyId: activeCompanyId || 'company_1',
      movementType: 'ADJUSTMENT',
      quantityDelta: addedQty,
      unit: masterItem.unit || 'ks',
      unitPrice: round2(bestPurchase),
      documentRef: 'SJEDNOCENÍ',
      note: `Sloučeno ${duplicates.length} karet (${duplicates.map((d) => d.name).join(', ')})`.slice(
        0,
        300
      ),
      createdAt: serverTimestamp(),
    });
  }

  try {
    await masterBatch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `workspaces/${workspace.id}/inventory`);
  }

  // Re-link historical stock movements in batches of 400 (non-fatal if skipped)
  for (let i = 0; i < linkedMovements.length; i += 400) {
    const chunk = linkedMovements.slice(i, i + 400);
    const movBatch = writeBatch(db);
    for (const mov of chunk) {
      movBatch.update(doc(root, 'stockMovements', mov.id), {
        itemId: masterItem.id,
        itemSku: masterItem.sku,
      });
    }
    try {
      await movBatch.commit();
    } catch {
      // Non-fatal: master card & duplicate cleanup already succeeded
    }
  }

  return { mergedCount: duplicates.length, totalQuantity };
}

/**
 * Restores one or more orphaned stock receipt movements into inventory (matching an existing
 * compatible card or creating a new card with a unique SKU) and relinks each movement's `itemId`.
 */
export async function restoreOrphanMovementToInventory(params: {
  workspace: Workspace;
  movement: {
    id?: string;
    itemId: string;
    itemName: string;
    itemSku: string;
    warehouseId: string;
    quantityDelta: number;
    unit: string;
    unitPrice: number;
    documentRef: string;
  };
  existingInventory?: InventoryItem[];
  category?: string;
}): Promise<number> {
  const { workspace, movement, existingInventory = [], category = '' } = params;
  return bulkRestoreOrphanMovements({
    workspace,
    movements: [movement],
    existingInventory,
    category,
  });
}

export async function bulkRestoreOrphanMovements(params: {
  workspace: Workspace;
  movements: Array<{
    id?: string;
    itemId: string;
    itemName: string;
    itemSku: string;
    warehouseId: string;
    quantityDelta: number;
    unit: string;
    unitPrice: number;
    documentRef: string;
  }>;
  existingInventory: InventoryItem[];
  category?: string;
}): Promise<number> {
  const { workspace, movements, existingInventory, category = '' } = params;
  const receipts = movements.filter(
    (m) => Number(m.quantityDelta || 0) > 0 && !isNonStockRecyclingFee(m.itemName, m.itemSku)
  );
  if (receipts.length === 0) return 0;

  const root = wsRoot(workspace.id);
  const takenSkus = new Set(existingInventory.map((i) => normalizeSkuKey(i.sku)).filter(Boolean));
  const runningExistingQty = new Map<string, number>();
  const createdByKey = new Map<string, { id: string; sku: string; qty: number }>();

  const normKey = (s: string) =>
    (s || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();

  for (let i = 0; i < receipts.length; i += 150) {
    const chunk = receipts.slice(i, i + 150);
    const batch = writeBatch(db);

    for (const mov of chunk) {
      const safeWh = (mov.warehouseId || 'shared_main').trim().slice(0, 64);
      const qty = Math.max(0.01, round2(Number(mov.quantityDelta || 0)));
      const purchasePrice = Math.max(0, round2(Number(mov.unitPrice || 0)));
      const name = (mov.itemName || 'Obnovená položka').trim().slice(0, 200);
      const unit = (mov.unit || 'ks').trim().slice(0, 20) || 'ks';
      const dedupKey = `${safeWh}::${normKey(name)}`;

      const existingMatch = existingInventory.find(
        (inv) => inv.warehouseId === safeWh && areNamesCompatible(inv.name, name)
      );

      let targetId: string;
      let targetSku: string;

      if (existingMatch) {
        targetId = existingMatch.id;
        targetSku = existingMatch.sku;
        const baseQty = runningExistingQty.has(existingMatch.id)
          ? runningExistingQty.get(existingMatch.id)!
          : Number(existingMatch.quantity || 0);
        const nextQty = round2(baseQty + qty);
        runningExistingQty.set(existingMatch.id, nextQty);
        batch.update(doc(root, 'inventory', existingMatch.id), {
          quantity: nextQty,
          updatedAt: serverTimestamp(),
        });
      } else if (createdByKey.has(dedupKey)) {
        const entry = createdByKey.get(dedupKey)!;
        entry.qty = round2(entry.qty + qty);
        targetId = entry.id;
        targetSku = entry.sku;
        batch.update(doc(root, 'inventory', targetId), {
          quantity: entry.qty,
          updatedAt: serverTimestamp(),
        });
      } else {
        const newRef = doc(collection(root, 'inventory'));
        targetId = newRef.id;
        const rawSku = (mov.itemSku || '').trim();
        targetSku =
          !rawSku || isSyntheticSku(rawSku) || takenSkus.has(normalizeSkuKey(rawSku))
            ? generateUniqueSku(name, takenSkus)
            : rawSku;
        takenSkus.add(normalizeSkuKey(targetSku));
        createdByKey.set(dedupKey, { id: targetId, sku: targetSku, qty });

        batch.set(newRef, {
          workspaceId: workspace.id,
          memberEmails: workspace.memberEmails,
          sku: targetSku,
          name,
          ean: '',
          category: category.trim().slice(0, 80),
          unit,
          quantity: qty,
          minQuantity: 0,
          purchasePrice,
          salePrice: purchasePrice > 0 ? round2(purchasePrice * 1.25) : 0,
          vatRate: 21,
          warehouseId: safeWh,
          supplierName: '',
          notes: `Obnoveno z pohybu ${mov.documentRef || ''}`.trim().slice(0, 500),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      if (mov.id) {
        batch.update(doc(root, 'stockMovements', mov.id), {
          itemId: targetId,
          itemSku: targetSku,
        });
      }
    }

    try {
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, `workspaces/${workspace.id}/inventory`);
    }
  }

  return receipts.length;
}

/**
 * Atomically repairs receipt movements that were previously mis-linked to a different inventory card
 * (e.g. due to generic SKU-001..SKU-008 collisions):
 *  1. Subtracts `movement.quantityDelta` from the wrongly credited card.
 *  2. Adds `movement.quantityDelta` to the true matching card (or creates a new card with unique SKU).
 *  3. Relinks the movement's `itemId` and `itemSku` to the true card.
 */
export async function splitMislinkedMovements(params: {
  workspace: Workspace;
  pairs: Array<{
    movement: {
      id: string;
      itemId: string;
      itemName: string;
      itemSku: string;
      warehouseId: string;
      quantityDelta: number;
      unit: string;
      unitPrice: number;
      documentRef: string;
    };
    wrongCard: InventoryItem;
  }>;
  allInventory: InventoryItem[];
}): Promise<number> {
  const { workspace, pairs, allInventory } = params;
  const valid = pairs.filter((p) => Number(p.movement.quantityDelta || 0) > 0);
  if (valid.length === 0) return 0;

  const root = wsRoot(workspace.id);
  const takenSkus = new Set(allInventory.map((i) => normalizeSkuKey(i.sku)).filter(Boolean));
  const runningCardQty = new Map<string, number>();
  const createdByKey = new Map<string, { id: string; sku: string; qty: number }>();

  const normKey = (s: string) =>
    (s || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();

  for (let i = 0; i < valid.length; i += 120) {
    const chunk = valid.slice(i, i + 120);
    const batch = writeBatch(db);

    for (const { movement, wrongCard } of chunk) {
      const qty = Math.max(0.01, round2(Number(movement.quantityDelta || 0)));
      const safeWh = (movement.warehouseId || wrongCard.warehouseId || 'shared_main').trim().slice(0, 64);
      const name = (movement.itemName || 'Oddělená položka').trim().slice(0, 200);
      const unit = (movement.unit || 'ks').trim().slice(0, 20) || 'ks';
      const purchasePrice = Math.max(0, round2(Number(movement.unitPrice || 0)));

      // 1. Subtract wrongly credited quantity from wrongCard
      const curWrongQty = runningCardQty.has(wrongCard.id)
        ? runningCardQty.get(wrongCard.id)!
        : Number(wrongCard.quantity || 0);
      const nextWrongQty = round2(curWrongQty - qty);
      runningCardQty.set(wrongCard.id, nextWrongQty);

      batch.update(doc(root, 'inventory', wrongCard.id), {
        quantity: nextWrongQty,
        updatedAt: serverTimestamp(),
      });

      // 2. Find or create the true card for movement.itemName
      const dedupKey = `${safeWh}::${normKey(name)}`;
      const trueExisting = allInventory.find(
        (inv) =>
          inv.id !== wrongCard.id &&
          inv.warehouseId === safeWh &&
          areNamesCompatible(inv.name, name)
      );

      let targetId: string;
      let targetSku: string;

      if (trueExisting) {
        targetId = trueExisting.id;
        targetSku = trueExisting.sku;
        const curTargetQty = runningCardQty.has(trueExisting.id)
          ? runningCardQty.get(trueExisting.id)!
          : Number(trueExisting.quantity || 0);
        const nextTargetQty = round2(curTargetQty + qty);
        runningCardQty.set(trueExisting.id, nextTargetQty);
        batch.update(doc(root, 'inventory', trueExisting.id), {
          quantity: nextTargetQty,
          updatedAt: serverTimestamp(),
        });
      } else if (createdByKey.has(dedupKey)) {
        const entry = createdByKey.get(dedupKey)!;
        entry.qty = round2(entry.qty + qty);
        targetId = entry.id;
        targetSku = entry.sku;
        batch.update(doc(root, 'inventory', targetId), {
          quantity: entry.qty,
          updatedAt: serverTimestamp(),
        });
      } else {
        const newRef = doc(collection(root, 'inventory'));
        targetId = newRef.id;
        targetSku = generateUniqueSku(name, takenSkus);
        createdByKey.set(dedupKey, { id: targetId, sku: targetSku, qty });

        batch.set(newRef, {
          workspaceId: workspace.id,
          memberEmails: workspace.memberEmails,
          sku: targetSku,
          name,
          ean: '',
          category: wrongCard.category || '',
          unit,
          quantity: qty,
          minQuantity: 0,
          purchasePrice,
          salePrice: purchasePrice > 0 ? round2(purchasePrice * 1.25) : 0,
          vatRate: 21,
          warehouseId: safeWh,
          supplierName: wrongCard.supplierName || '',
          notes: `Odděleno z chybně spárované karty „${wrongCard.name}“ (doklad ${movement.documentRef || ''})`
            .trim()
            .slice(0, 500),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      // 3. Relink movement to the true card
      batch.update(doc(root, 'stockMovements', movement.id), {
        itemId: targetId,
        itemSku: targetSku,
      });
    }

    try {
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, `workspaces/${workspace.id}/inventory`);
    }
  }

  return valid.length;
}

/**
 * Manually updates a stock movement record and optionally reconciles linked inventory card(s)
 * atomically in a single Firestore writeBatch.
 */
export async function updateStockMovement(params: {
  workspace: Workspace;
  movement: StockMovement;
  existingInventory: InventoryItem[];
  patch: {
    itemName: string;
    itemSku: string;
    warehouseId: string;
    movementType: MovementType;
    quantityDelta: number;
    unit: string;
    unitPrice: number;
    documentRef: string;
    note: string;
    targetItemId: string;
  };
  adjustLinkedStock: boolean;
}): Promise<void> {
  const { workspace, movement, existingInventory, patch, adjustLinkedStock } = params;
  const root = wsRoot(workspace.id);
  const invMap = new Map(existingInventory.map((i) => [i.id, i]));

  const oldCard = movement.itemId ? invMap.get(movement.itemId) : undefined;
  const newCard = patch.targetItemId ? invMap.get(patch.targetItemId) : undefined;
  const oldDelta = round2(Number(movement.quantityDelta || 0));
  const newDelta = round2(Number(patch.quantityDelta || 0));

  const batch = writeBatch(db);

  batch.update(doc(root, 'stockMovements', movement.id), {
    itemId: newCard ? newCard.id : patch.targetItemId ? patch.targetItemId.trim().slice(0, 128) : '',
    itemName: patch.itemName.trim().slice(0, 200) || movement.itemName,
    itemSku: patch.itemSku.trim().slice(0, 64),
    warehouseId: (patch.warehouseId || movement.warehouseId || 'shared_main').trim().slice(0, 64),
    movementType: patch.movementType,
    quantityDelta: newDelta,
    unit: (patch.unit || 'ks').trim().slice(0, 20) || 'ks',
    unitPrice: Math.max(0, round2(Number(patch.unitPrice || 0))),
    documentRef: patch.documentRef.trim().slice(0, 100),
    note: patch.note.trim().slice(0, 300),
  });

  if (adjustLinkedStock) {
    if (oldCard && newCard && oldCard.id === newCard.id) {
      const diff = round2(newDelta - oldDelta);
      if (diff !== 0) {
        const nextQty = Math.max(0, round2(Number(oldCard.quantity || 0) + diff));
        batch.update(doc(root, 'inventory', oldCard.id), {
          quantity: nextQty,
          updatedAt: serverTimestamp(),
        });
      }
    } else {
      if (oldCard && oldDelta !== 0) {
        const revertedQty = Math.max(0, round2(Number(oldCard.quantity || 0) - oldDelta));
        batch.update(doc(root, 'inventory', oldCard.id), {
          quantity: revertedQty,
          updatedAt: serverTimestamp(),
        });
      }
      if (newCard && newDelta !== 0) {
        const appliedQty = Math.max(0, round2(Number(newCard.quantity || 0) + newDelta));
        batch.update(doc(root, 'inventory', newCard.id), {
          quantity: appliedQty,
          updatedAt: serverTimestamp(),
        });
      }
    }
  }

  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(
      error,
      OperationType.UPDATE,
      `workspaces/${workspace.id}/stockMovements/${movement.id}`
    );
  }
}

/**
 * Deletes one or more stock movement records and optionally reverts their quantity effect
 * on linked inventory cards atomically.
 */
export async function deleteStockMovements(params: {
  workspace: Workspace;
  movements: StockMovement[];
  existingInventory: InventoryItem[];
  revertStock: boolean;
}): Promise<number> {
  const { workspace, movements, existingInventory, revertStock } = params;
  if (movements.length === 0) return 0;

  const root = wsRoot(workspace.id);
  const invMap = new Map(existingInventory.map((i) => [i.id, i]));
  const runningCardQty = new Map<string, number>();

  for (let i = 0; i < movements.length; i += 180) {
    const chunk = movements.slice(i, i + 180);
    const batch = writeBatch(db);

    for (const mov of chunk) {
      batch.delete(doc(root, 'stockMovements', mov.id));

      if (revertStock && mov.itemId) {
        const card = invMap.get(mov.itemId);
        const delta = round2(Number(mov.quantityDelta || 0));
        if (card && delta !== 0) {
          const base = runningCardQty.has(card.id)
            ? runningCardQty.get(card.id)!
            : Number(card.quantity || 0);
          const nextQty = Math.max(0, round2(base - delta));
          runningCardQty.set(card.id, nextQty);
          batch.update(doc(root, 'inventory', card.id), {
            quantity: nextQty,
            updatedAt: serverTimestamp(),
          });
        }
      }
    }

    try {
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, `workspaces/${workspace.id}/stockMovements`);
    }
  }

  return movements.length;
}

// =============================================================================
// CLIENTS
// =============================================================================
export async function saveClient(
  workspace: Workspace,
  client: Partial<Client> & { id?: string }
): Promise<string> {
  const cleanName = (client.name || '').trim().slice(0, 200);
  if (!cleanName) throw new Error('Název klienta je povinný.');

  const root = wsRoot(workspace.id);
  const coll = collection(root, 'clients');

  try {
    if (!client.id) {
      const ref = doc(coll);
      await setDoc(ref, {
        workspaceId: workspace.id,
        memberEmails: workspace.memberEmails,
        name: cleanName,
        ico: (client.ico || '').trim().slice(0, 20),
        dic: (client.dic || '').trim().slice(0, 24),
        street: (client.street || '').trim().slice(0, 200),
        city: (client.city || '').trim().slice(0, 120),
        zip: (client.zip || '').trim().slice(0, 20),
        country: (client.country || 'Česká republika').trim().slice(0, 80),
        email: (client.email || '').trim().slice(0, 160),
        phone: (client.phone || '').trim().slice(0, 40),
        bankAccount: (client.bankAccount || '').trim().slice(0, 40),
        notes: (client.notes || '').trim().slice(0, 500),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      return ref.id;
    } else {
      await updateDoc(doc(coll, client.id), {
        name: cleanName,
        ico: (client.ico || '').trim().slice(0, 20),
        dic: (client.dic || '').trim().slice(0, 24),
        street: (client.street || '').trim().slice(0, 200),
        city: (client.city || '').trim().slice(0, 120),
        zip: (client.zip || '').trim().slice(0, 20),
        country: (client.country || 'Česká republika').trim().slice(0, 80),
        email: (client.email || '').trim().slice(0, 160),
        phone: (client.phone || '').trim().slice(0, 40),
        bankAccount: (client.bankAccount || '').trim().slice(0, 40),
        notes: (client.notes || '').trim().slice(0, 500),
        updatedAt: serverTimestamp(),
      });
      return client.id;
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `workspaces/${workspace.id}/clients`);
  }
}

function normalizeClientKey(value: string): string {
  return (value || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ');
}

function isGenericWalkInClientName(name: string): boolean {
  const key = normalizeClientKey(name);
  return (
    !key ||
    key === 'konecny zakaznik' ||
    key === 'konecny zakaznik (prodejka)' ||
    key === 'zakaznik' ||
    key === 'pokladni prodej'
  );
}

export interface InvoiceDerivedClient {
  name: string;
  ico: string;
  dic: string;
  street: string;
  city: string;
  zip: string;
  email: string;
}

/**
 * Extracts unique clients appearing on existing invoices that are not yet saved in the clients directory.
 */
export function findMissingClientsFromInvoices(
  invoices: Invoice[],
  existingClients: Client[],
): InvoiceDerivedClient[] {
  const seenIcos = new Set<string>();
  const seenNames = new Set<string>();

  for (const c of existingClients) {
    const cleanIco = (c.ico || '').replace(/\D/g, '');
    if (cleanIco.length >= 6) seenIcos.add(cleanIco);
    const nameKey = normalizeClientKey(c.name || '');
    if (nameKey) seenNames.add(nameKey);
  }

  // Sort newest invoices first so we capture the most up-to-date client details
  const sorted = [...invoices].sort((a, b) => (b.issueDate || '').localeCompare(a.issueDate || ''));
  const missing: InvoiceDerivedClient[] = [];

  for (const inv of sorted) {
    const rawName = (inv.clientName || '').trim();
    if (isGenericWalkInClientName(rawName)) continue;

    const cleanIco = (inv.clientIco || '').replace(/\D/g, '');
    const nameKey = normalizeClientKey(rawName);
    if ((cleanIco.length >= 6 && seenIcos.has(cleanIco)) || seenNames.has(nameKey)) {
      continue;
    }

    if (cleanIco.length >= 6) seenIcos.add(cleanIco);
    seenNames.add(nameKey);
    missing.push({
      name: rawName.slice(0, 200),
      ico: (inv.clientIco || '').trim().slice(0, 20),
      dic: (inv.clientDic || '').trim().slice(0, 24),
      street: (inv.clientStreet || '').trim().slice(0, 200),
      city: (inv.clientCity || '').trim().slice(0, 120),
      zip: (inv.clientZip || '').trim().slice(0, 20),
      email: (inv.clientEmail || '').trim().slice(0, 160),
    });
  }

  return missing;
}

/**
 * Imports unique clients from issued invoices into /workspaces/{workspaceId}/clients (idempotent).
 */
export async function syncClientsFromInvoices(
  workspace: Workspace,
  invoices: Invoice[],
  existingClients: Client[],
): Promise<number> {
  const missing = findMissingClientsFromInvoices(invoices, existingClients);
  if (missing.length === 0) return 0;

  const root = wsRoot(workspace.id);
  const coll = collection(root, 'clients');
  const CHUNK_SIZE = 400;

  try {
    for (let i = 0; i < missing.length; i += CHUNK_SIZE) {
      const chunk = missing.slice(i, i + CHUNK_SIZE);
      const batch = writeBatch(db);
      for (const c of chunk) {
        const ref = doc(coll);
        batch.set(ref, {
          workspaceId: workspace.id,
          memberEmails: workspace.memberEmails,
          name: c.name,
          ico: c.ico,
          dic: c.dic,
          street: c.street,
          city: c.city,
          zip: c.zip,
          country: 'Česká republika',
          email: c.email,
          phone: '',
          bankAccount: '',
          notes: 'Automaticky doplněno z vystavených faktur',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
    }
    return missing.length;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `workspaces/${workspace.id}/clients`);
  }
}

export async function deleteClient(workspaceId: string, clientId: string): Promise<void> {
  const path = `workspaces/${workspaceId}/clients/${clientId}`;
  try {
    await deleteDoc(doc(wsRoot(workspaceId), 'clients', clientId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

// =============================================================================
// INVOICES
// =============================================================================
export interface CreateInvoicePayload {
  company: Company;
  invoiceNumber: string;
  variableSymbol: string;
  documentType?: InvoiceDocumentType;
  reverseCharge?: boolean;
  relatedInvoiceNumber?: string;
  recurringInterval?: RecurringInterval;
  clientEmail?: string;
  currency?: string;
  exchangeRate?: number;
  legalNotice?: string;
  issueDate: string;
  taxDate: string;
  dueDate: string;
  paymentMethod: PaymentMethod;
  clientId: string;
  clientName: string;
  clientIco: string;
  clientDic: string;
  clientStreet: string;
  clientCity: string;
  clientZip: string;
  introText?: string;
  note: string;
  deductFromStock: boolean;
  markPaidImmediately?: boolean;
  invoiceTemplate: InvoiceTemplateId;
  items: InvoiceLineItem[];
}

/**
 * Doménová chyba s českou hláškou pro uživatele. Na rozdíl od chyb Firestore se
 * nebalí přes handleFirestoreError (ta by z ní udělala technický JSON).
 */
export class InvoiceOperationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvoiceOperationError';
  }
}

function currentUserEmail(): string {
  return (auth.currentUser?.email || '').trim().toLowerCase();
}

function invoiceNumberTakenMessage(invNum: string, clientName?: string, paid?: boolean): string {
  const who = clientName ? ` (${clientName})` : '';
  if (paid) {
    return `Číslo faktury ${invNum} již existuje a je uhrazeno${who}. Nelze vystavit další doklad se stejným číslem.`;
  }
  return `Číslo dokladu ${invNum} již existuje${who}. Zvolte prosím jiné číslo.`;
}

/**
 * Najde existující doklady firmy se stejným číslem přímo v databázi (ne jen v načteném
 * okně seznamu). Starší doklady mají náhodné ID (ne deterministické podle čísla), proto se
 * kontroluje i takto. Dotaz nelze provést uvnitř transakce, proto běží před ní. Porovnání je
 * přesné na oříznuté číslo; varianty s jinou velikostí písmen hlídá klientská kontrola
 * findDuplicateInvoiceNumber a deterministické ID dokladu.
 * Když dotaz selže (offline, chybí index), vrátí null a spoléhá se na deterministické ID.
 */
async function findInvoicesWithNumberInDb(
  workspaceId: string,
  companyId: string,
  invNum: string,
  excludeInvoiceId?: string,
): Promise<Array<{ id: string; status: string; clientName: string }> | null> {
  const email = currentUserEmail();
  if (!email) return null;
  try {
    const snap = await getDocs(
      query(
        collection(wsRoot(workspaceId), 'invoices'),
        where('memberEmails', 'array-contains', email),
        where('invoiceNumber', '==', invNum)
      )
    );
    return snap.docs
      .filter((d) => d.id !== excludeInvoiceId && String(d.data().companyId || '') === companyId)
      .map((d) => ({
        id: d.id,
        status: String(d.data().status || ''),
        clientName: String(d.data().clientName || ''),
      }));
  } catch (error) {
    console.warn('Kontrola čísla dokladu dotazem selhala, spoléhám na deterministické ID dokladu:', error);
    return null;
  }
}

async function assertInvoiceNumberFreeInDb(
  workspaceId: string,
  companyId: string,
  invNum: string,
  excludeInvoiceId?: string,
): Promise<void> {
  const found = await findInvoicesWithNumberInDb(workspaceId, companyId, invNum, excludeInvoiceId);
  if (found && found.length > 0) {
    const paid = found.find((f) => f.status === 'PAID');
    const hit = paid || found[0];
    throw new InvoiceOperationError(invoiceNumberTakenMessage(invNum, hit.clientName, Boolean(paid)));
  }
}

/**
 * Doklad s deterministickým ID podle čísla (inv_{companyId}_{klíč}). Jeho existence znamená,
 * že číslo je obsazené – viz invoiceDocId.ts. Nevyžaduje novou kolekci ani změnu pravidel.
 */
function invoiceNumberDocRef(workspaceId: string, companyId: string, invNum: string) {
  return doc(wsRoot(workspaceId), 'invoices', invoiceDocIdForNumber(companyId, invNum));
}

/** Společné rozhraní zápisu pro WriteBatch i Transaction. */
interface DocWriter {
  set(ref: DocumentReference, data: DocumentData): void;
  update(ref: DocumentReference, data: DocumentData): void;
  delete(ref: DocumentReference): void;
}

function batchWriter(batch: WriteBatch): DocWriter {
  return {
    set: (ref, data) => void batch.set(ref, data),
    update: (ref, data) => void batch.update(ref, data),
    delete: (ref) => void batch.delete(ref),
  };
}

function txWriter(tx: Transaction): DocWriter {
  return {
    set: (ref, data) => void tx.set(ref, data),
    update: (ref, data) => void tx.update(ref, data),
    delete: (ref) => void tx.delete(ref),
  };
}

export async function issueInvoice(params: {
  workspace: Workspace;
  inventory: InventoryItem[];
  payload: CreateInvoicePayload;
  existingCompanyInvoices?: Invoice[];
}): Promise<string> {
  const { workspace, inventory, payload } = params;
  const { company } = payload;
  const docType: InvoiceDocumentType = payload.documentType || 'INVOICE';
  const isReverseCharge = Boolean(payload.reverseCharge);
  const currency = (payload.currency || 'CZK').trim().toUpperCase().slice(0, 3) || 'CZK';
  const exchangeRate =
    currency === 'CZK' ? 1 : Math.max(0.0001, Math.round(Number(payload.exchangeRate || 1) * 10000) / 10000);
  const effectiveVatPayer = company.vatPayer && !isReverseCharge && docType !== 'QUOTE';

  const cleanItems = payload.items
    .filter((i) => i.name.trim().length > 0 && i.quantity > 0)
    .slice(0, 100)
    .map((i) => ({
      inventoryItemId: (i.inventoryItemId || '').slice(0, 64),
      warehouseId: (i.warehouseId || '').slice(0, 64),
      sku: (i.sku || '').slice(0, 64),
      name: i.name.trim().slice(0, 200),
      quantity: round2(i.quantity),
      unit: (i.unit || 'ks').trim().slice(0, 20),
      unitPrice: Math.max(0, round2(i.unitPrice)),
      vatRate: isReverseCharge
        ? 0
        : i.vatRate === 0 || i.vatRate === 12 || i.vatRate === 21
          ? i.vatRate
          : 21,
      discountPercent: Math.min(100, Math.max(0, round2(i.discountPercent || 0))),
    }));

  if (cleanItems.length === 0) {
    throw new Error('Doklad musí obsahovat alespoň jednu položku.');
  }

  const totals = calculateInvoiceTotals(cleanItems, effectiveVatPayer);
  const isSimplified = docType === 'SIMPLIFIED';
  const totalWithVatCzk = round2(totals.totalWithVat * exchangeRate);
  if (isSimplified && totalWithVatCzk > 10000) {
    throw new Error(
      'Zjednodušený daňový doklad (prodejka) může být dle § 30a ZDPH vystaven maximálně do 10 000 Kč s DPH. Přepněte typ dokladu na běžnou fakturu.'
    );
  }

  const resolvedClientName = (
    payload.clientName.trim() || (isSimplified ? 'Konečný zákazník (Prodejka)' : '')
  ).slice(0, 200);
  if (!resolvedClientName) {
    throw new Error('Vyplňte název odběratele.');
  }

  const paidImmediately = Boolean(payload.markPaidImmediately);
  const root = wsRoot(workspace.id);
  const invNum = payload.invoiceNumber.trim().slice(0, 40);
  if (!invNum) {
    throw new Error('Vyplňte číslo dokladu.');
  }
  // Deterministické ID podle čísla: druhý doklad se stejným číslem firmy nemůže vzniknout.
  const invRef = invoiceNumberDocRef(workspace.id, company.id, invNum);
  if (params.existingCompanyInvoices && params.existingCompanyInvoices.length > 0) {
    const dup = findDuplicateInvoiceNumber(invNum, params.existingCompanyInvoices);
    if (dup) {
      if (dup.status === 'PAID') {
        throw new Error(
          `Číslo faktury ${invNum} již existuje a je uhrazeno (${dup.clientName}). Nelze vystavit další doklad se stejným číslem.`
        );
      }
      throw new Error(
        `Číslo dokladu ${invNum} již existuje (${dup.clientName}). Zvolte prosím jiné číslo.`
      );
    }
  }

  const vs = (payload.variableSymbol.trim() || invNum.replace(/\D/g, '')).slice(0, 20);
  const legalNotice = (
    payload.legalNotice ??
    (isReverseCharge
      ? 'Daň odvede zákazník (režim přenesené daňové povinnosti dle § 92a zákona o DPH / čl. 196 směrnice EU).'
      : '')
  )
    .trim()
    .slice(0, 600);
  const packedNote = packInvoiceNoteWithIntro(payload.note, payload.introText);

  const stockSign = stockSignForDocumentType(docType);
  const shouldMoveStock = Boolean(payload.deductFromStock) && stockSign !== 0;

  // Číslo: deterministické ID (atomicky v transakci) + dotaz na starší doklady s náhodným ID
  // (před transakcí).
  const companyRef = doc(root, 'companies', company.id);
  await assertInvoiceNumberFreeInDb(workspace.id, company.id, invNum);

  const invMap = new Map(inventory.map((i) => [i.id, i]));
  const stockEffect = documentStockEffect(docType, shouldMoveStock, cleanItems, new Set(invMap.keys()));

  const writeInvoice = (w: DocWriter, freshCompany: Partial<Company> | null) => {
    w.set(invRef, {
      workspaceId: workspace.id,
      memberEmails: workspace.memberEmails,
      companyId: company.id,
      companyName: (company.name || 'Firma').slice(0, 160),
      companyIco: company.ico.slice(0, 20),
      companyDic: company.dic.slice(0, 24),
      companyAddress: formatCompanyAddress(company).slice(0, 260),
      companyBankAccount: company.bankAccount.slice(0, 40),
      companyIban: (company.iban.trim() || czechAccountToIban(company.bankAccount) || '')
        .replace(/\s+/g, '')
        .toUpperCase()
        .slice(0, 40),
      invoiceNumber: invNum,
      variableSymbol: vs,
      documentType: docType,
      reverseCharge: isReverseCharge,
      relatedInvoiceNumber: (payload.relatedInvoiceNumber || '').trim().slice(0, 40),
      recurringInterval: payload.recurringInterval || 'NONE',
      reminderCount: 0,
      lastReminderDate: '',
      clientEmail: (payload.clientEmail || '').trim().slice(0, 160),
      issueDate: payload.issueDate.slice(0, 20),
      taxDate: payload.taxDate.slice(0, 20),
      dueDate: payload.dueDate.slice(0, 20),
      paymentMethod: payload.paymentMethod,
      status: paidImmediately ? 'PAID' : 'ISSUED',
      clientId: payload.clientId.slice(0, 64),
      clientName: resolvedClientName,
      clientIco: payload.clientIco.trim().slice(0, 20),
      clientDic: payload.clientDic.trim().slice(0, 24),
      clientStreet: payload.clientStreet.trim().slice(0, 200),
      clientCity: payload.clientCity.trim().slice(0, 120),
      clientZip: payload.clientZip.trim().slice(0, 20),
      currency,
      exchangeRate,
      legalNotice,
      sentAt: '',
      totalWithoutVat: totals.totalWithoutVat,
      totalVat: totals.totalVat,
      totalWithVat: totals.totalWithVat,
      paidAmount: paidImmediately ? totals.totalWithVat : 0,
      paidDate: paidImmediately ? payload.issueDate.slice(0, 20) : '',
      matchedTransactionId: '',
      note: packedNote,
      deductedFromStock: shouldMoveStock,
      exportedToPohoda: false,
      invoiceTemplate: payload.invoiceTemplate || company.invoiceTemplate || 'CLASSIC',
      items: cleanItems,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    // Číselná řada se posouvá jen u běžných faktur, z čerstvě načtené firmy v transakci.
    if (freshCompany) {
      const counterSource = {
        invoicePrefix: freshCompany.invoicePrefix ?? company.invoicePrefix,
        nextInvoiceNumber: freshCompany.nextInvoiceNumber ?? company.nextInvoiceNumber,
      };
      w.update(companyRef, {
        nextInvoiceNumber: Math.min(9999999, Math.max(1, Math.floor(extractNextCompanyCounter(counterSource, invNum)))),
        updatedAt: serverTimestamp(),
      });
    }

    // Pohyb skladu podle znaménka typu dokladu; stav se mění přes increment (bez přepisu).
    const isCreditNote = docType === 'CREDIT_NOTE';
    const refPrefix = isCreditNote ? 'DOB' : isSimplified ? 'PRO' : 'FA';
    const notePrefix = isCreditNote
      ? 'Vratka z dobropisu'
      : isSimplified
        ? 'Prodejka'
        : 'Výdej k faktuře';
    for (const [itemId, delta] of stockEffect) {
      const stockItem = invMap.get(itemId);
      if (!stockItem) continue;
      w.update(doc(root, 'inventory', itemId), {
        quantity: increment(delta),
        updatedAt: serverTimestamp(),
      });
      w.set(doc(collection(root, 'stockMovements')), {
        workspaceId: workspace.id,
        memberEmails: workspace.memberEmails,
        itemId,
        itemName: stockItem.name.slice(0, 200),
        itemSku: stockItem.sku.slice(0, 64),
        warehouseId: stockItem.warehouseId || 'shared_main',
        companyId: company.id,
        movementType: movementTypeForDelta(delta),
        quantityDelta: delta,
        unit: stockItem.unit.slice(0, 20),
        unitPrice: stockItem.salePrice,
        documentRef: `${refPrefix} ${invNum}`.slice(0, 100),
        note: `${notePrefix} pro ${resolvedClientName}`.slice(0, 300),
        createdAt: serverTimestamp(),
      });
    }
  };

  try {
    await runTransaction(db, async (tx) => {
      const existingSnap = await tx.get(invRef);
      if (existingSnap.exists()) {
        const taken = existingSnap.data() as Partial<Invoice>;
        throw new InvoiceOperationError(
          invoiceNumberTakenMessage(
            String(taken.invoiceNumber || invNum),
            String(taken.clientName || ''),
            taken.status === 'PAID'
          )
        );
      }
      let freshCompany: Partial<Company> | null = null;
      if (docType === 'INVOICE') {
        const companySnap = await tx.get(companyRef);
        freshCompany = companySnap.exists() ? (companySnap.data() as Partial<Company>) : {};
      }
      writeInvoice(txWriter(tx), freshCompany);
    });
    return invRef.id;
  } catch (error) {
    if (error instanceof InvoiceOperationError) throw error;
    handleFirestoreError(error, OperationType.CREATE, invRef.path);
  }
}

export async function editInvoice(params: {
  workspace: Workspace;
  originalInvoice: Invoice;
  inventory: InventoryItem[];
  isAdmin: boolean;
  payload: CreateInvoicePayload;
  existingCompanyInvoices?: Invoice[];
}): Promise<string> {
  const { workspace, originalInvoice, inventory, isAdmin, payload } = params;
  if (originalInvoice.status === 'CANCELLED') {
    throw new Error('Stornovanou fakturu nelze upravovat. Použijte funkci Duplikovat.');
  }

  const { company } = payload;
  const docType: InvoiceDocumentType =
    payload.documentType || originalInvoice.documentType || 'INVOICE';
  const isReverseCharge = Boolean(payload.reverseCharge);
  const cleanItems = payload.items
    .filter((i) => i.name.trim().length > 0 && i.quantity > 0)
    .slice(0, 100)
    .map((i) => ({
      inventoryItemId: (i.inventoryItemId || '').slice(0, 64),
      warehouseId: (i.warehouseId || '').slice(0, 64),
      sku: (i.sku || '').slice(0, 64),
      name: i.name.trim().slice(0, 200),
      quantity: round2(i.quantity),
      unit: (i.unit || 'ks').trim().slice(0, 20),
      unitPrice: Math.max(0, round2(i.unitPrice)),
      vatRate: isReverseCharge
        ? 0
        : i.vatRate === 0 || i.vatRate === 12 || i.vatRate === 21
          ? i.vatRate
          : 21,
      discountPercent: Math.min(100, Math.max(0, round2(i.discountPercent || 0))),
    }));

  if (cleanItems.length === 0) {
    throw new Error('Faktura musí obsahovat alespoň jednu položku.');
  }

  const root = wsRoot(workspace.id);
  const invNum = payload.invoiceNumber.trim().slice(0, 40);
  if (!invNum) {
    throw new Error('Vyplňte číslo dokladu.');
  }
  if (params.existingCompanyInvoices && params.existingCompanyInvoices.length > 0) {
    const dup = findDuplicateInvoiceNumber(
      invNum,
      params.existingCompanyInvoices,
      originalInvoice.id,
    );
    if (dup) {
      if (dup.status === 'PAID') {
        throw new Error(
          `Číslo faktury ${invNum} již existuje a je uhrazeno (${dup.clientName}). Stejné číslo nelze použít.`
        );
      }
      throw new Error(
        `Číslo dokladu ${invNum} již existuje (${dup.clientName}). Zvolte prosím jiné číslo.`
      );
    }
  }
  const vs = (payload.variableSymbol.trim() || invNum.replace(/\D/g, '')).slice(0, 20);

  // Změna skladu = nový vliv dokladu − starý vliv (znaménko podle typu dokladu).
  // Pokrývá i dobropis (dřív opačný směr) a změnu typu dokladu.
  const invMap = new Map(inventory.map((i) => [i.id, i]));
  const newMovesStock = Boolean(payload.deductFromStock) && stockSignForDocumentType(docType) !== 0;
  const stockDeltas = stockDeltasForEdit(
    {
      documentType: originalInvoice.documentType || 'INVOICE',
      movesStock: Boolean(originalInvoice.deductedFromStock),
      lines: originalInvoice.items || [],
    },
    { documentType: docType, movesStock: newMovesStock, lines: cleanItems },
    new Set(invMap.keys())
  );
  const stockAdjustments: Array<{ item: InventoryItem; delta: number }> = [];
  for (const [itemId, delta] of stockDeltas) {
    const stockItem = invMap.get(itemId);
    if (stockItem) stockAdjustments.push({ item: stockItem, delta });
  }

  const applyStockDeltas = (w: DocWriter) => {
    for (const { item: stockItem, delta } of stockAdjustments) {
      w.update(doc(root, 'inventory', stockItem.id), {
        quantity: increment(delta),
        updatedAt: serverTimestamp(),
      });
      w.set(doc(collection(root, 'stockMovements')), {
        workspaceId: workspace.id,
        memberEmails: workspace.memberEmails,
        itemId: stockItem.id,
        itemName: stockItem.name.slice(0, 200),
        itemSku: stockItem.sku.slice(0, 64),
        warehouseId: stockItem.warehouseId || 'shared_main',
        companyId: company.id,
        movementType: movementTypeForDelta(delta),
        quantityDelta: delta,
        unit: stockItem.unit.slice(0, 20),
        unitPrice: stockItem.salePrice,
        documentRef: `Oprava FA ${invNum}`.slice(0, 100),
        note: `Úprava položek faktury pro ${payload.clientName}`.slice(0, 300),
        createdAt: serverTimestamp(),
      });
    }
  };

  // Unikátnost čísla při úpravě: doklad si nechává své ID. Při změně čísla se kromě dotazu
  // na starší doklady v transakci přečte doklad s deterministickým ID nového čísla – když
  // existuje a není to tento doklad, číslo je obsazené. Přejmenovaný doklad pro nové číslo
  // žádný záznam o obsazení nevytváří (známé omezení, hlídá ho jen dotaz).
  const numberCompanyId = originalInvoice.companyId || company.id;
  const numberChanged =
    normalizeInvoiceNumber(invNum) !== normalizeInvoiceNumber(originalInvoice.invoiceNumber || '');
  const newNumberRef = invoiceNumberDocRef(workspace.id, numberCompanyId, invNum);
  if (numberChanged) {
    await assertInvoiceNumberFreeInDb(workspace.id, numberCompanyId, invNum, originalInvoice.id);
  }
  const numberTakenError = () =>
    new InvoiceOperationError(
      `Číslo dokladu ${invNum} je již použité jiným dokladem. Zvolte prosím jiné číslo.`
    );

  const currency =
    (payload.currency || originalInvoice.currency || 'CZK').trim().toUpperCase().slice(0, 3) || 'CZK';
  const exchangeRate =
    currency === 'CZK'
      ? 1
      : Math.max(0.0001, Math.round(Number(payload.exchangeRate || 1) * 10000) / 10000);
  const effectiveVatPayer = company.vatPayer && !isReverseCharge && docType !== 'QUOTE';
  const recomputedTotals = calculateInvoiceTotals(cleanItems, effectiveVatPayer);
  const legalNotice = (
    payload.legalNotice ??
    (isReverseCharge
      ? 'Daň odvede zákazník (režim přenesené daňové povinnosti dle § 92a zákona o DPH / čl. 196 směrnice EU).'
      : '')
  )
    .trim()
    .slice(0, 600);
  const packedNote = packInvoiceNoteWithIntro(
    payload.note,
    payload.introText ?? originalInvoice.introText ?? ''
  );

  const editableFields = {
    invoiceNumber: invNum,
    variableSymbol: vs,
    documentType: docType,
    reverseCharge: isReverseCharge,
    relatedInvoiceNumber: (payload.relatedInvoiceNumber ?? originalInvoice.relatedInvoiceNumber ?? '')
      .trim()
      .slice(0, 40),
    recurringInterval: payload.recurringInterval ?? originalInvoice.recurringInterval ?? 'NONE',
    clientEmail: (payload.clientEmail ?? originalInvoice.clientEmail ?? '').trim().slice(0, 160),
    currency,
    exchangeRate,
    legalNotice,
    issueDate: payload.issueDate.slice(0, 20),
    taxDate: payload.taxDate.slice(0, 20),
    dueDate: payload.dueDate.slice(0, 20),
    paymentMethod: payload.paymentMethod,
    clientId: payload.clientId.slice(0, 64),
    clientName: payload.clientName.trim().slice(0, 200),
    clientIco: payload.clientIco.trim().slice(0, 20),
    clientDic: payload.clientDic.trim().slice(0, 24),
    clientStreet: payload.clientStreet.trim().slice(0, 200),
    clientCity: payload.clientCity.trim().slice(0, 120),
    clientZip: payload.clientZip.trim().slice(0, 20),
    totalWithoutVat: recomputedTotals.totalWithoutVat,
    totalVat: recomputedTotals.totalVat,
    totalWithVat: recomputedTotals.totalWithVat,
    note: packedNote,
    deductedFromStock: newMovesStock,
    invoiceTemplate: payload.invoiceTemplate || company.invoiceTemplate || 'CLASSIC',
    items: cleanItems,
    updatedAt: serverTimestamp(),
  };

  // Attempt 1: Direct update (works for ALL team members once Firestore rules allow direct invoice editing)
  const oldRef = doc(root, 'invoices', originalInvoice.id);
  try {
    if (numberChanged) {
      // Změna čísla potřebuje čtení dokladu s deterministickým ID nového čísla → transakce.
      await runTransaction(db, async (tx) => {
        const takenSnap = await tx.get(newNumberRef);
        if (takenSnap.exists() && takenSnap.id !== originalInvoice.id) {
          throw numberTakenError();
        }
        const w = txWriter(tx);
        w.update(oldRef, editableFields);
        applyStockDeltas(w);
      });
    } else {
      // Číslo beze změny: obyčejný batch (funguje i offline).
      const directBatch = writeBatch(db);
      const w = batchWriter(directBatch);
      w.update(oldRef, editableFields);
      applyStockDeltas(w);
      await directBatch.commit();
    }
    return originalInvoice.id;
  } catch (error) {
    if (error instanceof InvoiceOperationError) throw error;
    const msg = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
    const isPerm = msg.includes('permission') || msg.includes('insufficient');
    if (!isPerm) {
      handleFirestoreError(error, OperationType.UPDATE, oldRef.path);
    }

    if (!isAdmin) {
      throw new Error(
        'Přímá editace vystavené faktury vyžaduje aktualizaci pravidel Firestore pro běžné členy, nebo práva administrátora. Můžete použít tlačítko Duplikovat.'
      );
    }
  }

  // Attempt 2: Admin atomic delete + recreate fallback (preserves all newer Android fields).
  // Náhrada musí dostat nové ID (smazání + zápis na stejné ID je pro pravidla update). Pokud to
  // jde, použije se deterministické ID čísla (doklad tím získá záznam o obsazení čísla).
  const { id: _ignoredId, introText: _ignoredIntro, ...originalFields } = originalInvoice as Invoice & Record<string, unknown>;
  const writeReplacement = (w: DocWriter, newRef: DocumentReference) => {
    w.delete(oldRef);
    w.set(newRef, {
      ...originalFields,
      workspaceId: workspace.id,
      memberEmails: workspace.memberEmails,
      companyId: originalInvoice.companyId || company.id,
      companyName: (originalInvoice.companyName || company.name || 'Firma').slice(0, 160),
      companyIco: (originalInvoice.companyIco || company.ico).slice(0, 20),
      companyDic: (originalInvoice.companyDic || company.dic).slice(0, 25),
      companyAddress: (originalInvoice.companyAddress || formatCompanyAddress(company)).slice(0, 260),
      companyBankAccount: (originalInvoice.companyBankAccount || company.bankAccount).slice(0, 40),
      companyIban: (originalInvoice.companyIban || company.iban).slice(0, 40),
      ...editableFields,
      status: originalInvoice.status,
      currency: originalInvoice.currency || 'CZK',
      paidAmount: originalInvoice.paidAmount || 0,
      paidDate: originalInvoice.paidDate || '',
      matchedTransactionId: originalInvoice.matchedTransactionId || '',
      exportedToPohoda: Boolean(originalInvoice.exportedToPohoda),
      createdAt: originalInvoice.createdAt || serverTimestamp(),
    });

    if (originalInvoice.matchedTransactionId) {
      w.update(doc(root, 'bankTransactions', originalInvoice.matchedTransactionId), {
        matchedInvoiceId: newRef.id,
        matchedInvoiceNumber: invNum,
        matchStatus: 'MATCHED',
        updatedAt: serverTimestamp(),
      });
    }

    applyStockDeltas(w);
  };

  try {
    // Transakce kvůli kontrole obsazení čísla (deterministické ID).
    return await runTransaction(db, async (tx) => {
      let targetRef: DocumentReference = doc(collection(root, 'invoices'));
      if (newNumberRef.id !== originalInvoice.id) {
        const takenSnap = await tx.get(newNumberRef);
        if (!takenSnap.exists()) {
          targetRef = newNumberRef;
        } else if (numberChanged) {
          throw numberTakenError();
        }
        // Číslo beze změny a deterministické ID už patří jinému (historickému) dokladu se stejným
        // číslem: úprava nesmí selhat, náhrada dostane náhodné ID jako dřív.
      }
      writeReplacement(txWriter(tx), targetRef);
      return targetRef.id;
    });
  } catch (error) {
    if (error instanceof InvoiceOperationError) throw error;
    console.error('editInvoice fallback error:', error);
    const errText = error instanceof Error ? error.message : String(error);
    throw new Error(`Nepodařilo se uložit úpravu faktury: ${errText}`);
  }
}

export async function markInvoicePaid(workspaceId: string, invoice: Invoice): Promise<void> {
  const path = `workspaces/${workspaceId}/invoices/${invoice.id}`;
  try {
    await updateDoc(doc(wsRoot(workspaceId), 'invoices', invoice.id), {
      status: 'PAID',
      paidAmount: invoice.totalWithVat,
      paidDate: toIsoDate(),
      matchedTransactionId: invoice.matchedTransactionId || '',
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function markInvoiceUnpaid(workspaceId: string, invoice: Invoice): Promise<void> {
  const path = `workspaces/${workspaceId}/invoices/${invoice.id}`;
  try {
    await updateDoc(doc(wsRoot(workspaceId), 'invoices', invoice.id), {
      status: 'ISSUED',
      paidAmount: 0,
      paidDate: '',
      matchedTransactionId: '',
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export interface CancelInvoiceResult {
  /** Doklad už byl stornovaný – nic se nezměnilo. */
  alreadyCancelled: boolean;
  /** Počet skladových položek, jejichž stav se stornem změnil. */
  returnedItemCount: number;
  /** Počet bankovních transakcí vrácených do stavu UNMATCHED. */
  releasedTransactionCount: number;
}

/**
 * Storno dokladu – proběhne právě jednou:
 * - v transakci přečte doklad; když je už CANCELLED, nic nedělá (žádné nové pole – stačí status),
 * - vrátí opačný skladový vliv dokladu (faktura/prodejka → příjem, dobropis → výdej)
 *   přes increment s pohybem „Storno dokladu {číslo}“,
 * - uvolní spárované bankovní transakce (matchedInvoiceId) zpět na UNMATCHED,
 * - nastaví status CANCELLED a deductedFromStock=false (sklad už doklad neovlivňuje).
 * Historická storna (CANCELLED, deductedFromStock=true, sklad nevrácen) se neopravují.
 * Uhrazená částka a datum úhrady zůstávají beze změny (jako dřív).
 */
export async function cancelInvoice(workspaceId: string, invoice: Invoice): Promise<CancelInvoiceResult> {
  const root = wsRoot(workspaceId);
  const invRef = doc(root, 'invoices', invoice.id);
  const path = `workspaces/${workspaceId}/invoices/${invoice.id}`;

  // Kandidáti spárovaných transakcí (dotaz nejde v transakci, v ní se každá znovu ověří).
  const candidateTxIds = new Set<string>();
  if (invoice.matchedTransactionId) candidateTxIds.add(invoice.matchedTransactionId);
  const email = currentUserEmail();
  if (email) {
    try {
      const snap = await getDocs(
        query(
          collection(root, 'bankTransactions'),
          where('memberEmails', 'array-contains', email),
          where('matchedInvoiceId', '==', invoice.id)
        )
      );
      snap.docs.forEach((d) => candidateTxIds.add(d.id));
    } catch (error) {
      console.warn('Dohledání spárovaných transakcí selhalo, uvolním jen matchedTransactionId:', error);
    }
  }

  try {
    return await runTransaction(db, async (tx): Promise<CancelInvoiceResult> => {
      const snap = await tx.get(invRef);
      if (!snap.exists()) {
        throw new InvoiceOperationError('Doklad už neexistuje, nelze jej stornovat.');
      }
      const data = snap.data() as Partial<Invoice>;
      if (data.status === 'CANCELLED') {
        return { alreadyCancelled: true, returnedItemCount: 0, releasedTransactionCount: 0 };
      }

      const invNum = String(data.invoiceNumber || invoice.invoiceNumber || '');
      const memberEmails = Array.isArray(data.memberEmails) ? data.memberEmails : invoice.memberEmails;
      const deltas = stockDeltasForCancel(
        data.documentType,
        Boolean(data.deductedFromStock),
        Array.isArray(data.items) ? data.items : []
      );

      // Všechna čtení před zápisy.
      const itemSnaps = await Promise.all(
        [...deltas.keys()].map(async (itemId) => ({
          itemId,
          delta: deltas.get(itemId) || 0,
          snap: await tx.get(doc(root, 'inventory', itemId)),
        }))
      );
      const txSnaps = await Promise.all(
        [...candidateTxIds].map((id) => tx.get(doc(root, 'bankTransactions', id)))
      );

      let returnedItemCount = 0;
      for (const { itemId, delta, snap: itemSnap } of itemSnaps) {
        if (!itemSnap.exists() || delta === 0) continue; // smazaná položka – není kam vracet
        const item = itemSnap.data() as Partial<InventoryItem>;
        tx.update(itemSnap.ref, {
          quantity: increment(delta),
          updatedAt: serverTimestamp(),
        });
        tx.set(doc(collection(root, 'stockMovements')), {
          workspaceId,
          memberEmails,
          itemId,
          itemName: (item.name || 'Položka').slice(0, 200),
          itemSku: (item.sku || '').slice(0, 64),
          warehouseId: item.warehouseId || 'shared_main',
          companyId: String(data.companyId || invoice.companyId || ''),
          movementType: movementTypeForDelta(delta),
          quantityDelta: delta,
          unit: (item.unit || 'ks').slice(0, 20),
          unitPrice: Math.max(0, Number(item.salePrice) || 0),
          documentRef: `Storno ${invNum}`.slice(0, 100),
          note: `Storno dokladu ${invNum}`.slice(0, 300),
          createdAt: serverTimestamp(),
        });
        returnedItemCount++;
      }

      let releasedTransactionCount = 0;
      for (const txSnap of txSnaps) {
        if (!txSnap.exists()) continue;
        if (String(txSnap.data().matchedInvoiceId || '') !== invoice.id) continue;
        tx.update(txSnap.ref, {
          matchedInvoiceId: '',
          matchedInvoiceNumber: '',
          matchStatus: 'UNMATCHED',
          updatedAt: serverTimestamp(),
        });
        releasedTransactionCount++;
      }

      tx.update(invRef, {
        status: 'CANCELLED',
        matchedTransactionId: '',
        deductedFromStock: false,
        updatedAt: serverTimestamp(),
      });

      return { alreadyCancelled: false, returnedItemCount, releasedTransactionCount };
    });
  } catch (error) {
    if (error instanceof InvoiceOperationError) throw error;
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteCancelledInvoice(workspaceId: string, invoice: Invoice): Promise<void> {
  if (invoice.status !== 'CANCELLED') {
    throw new Error('Trvale smazat lze pouze stornovanou fakturu.');
  }
  const path = `workspaces/${workspaceId}/invoices/${invoice.id}`;
  try {
    await deleteDoc(doc(wsRoot(workspaceId), 'invoices', invoice.id));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function recordInvoiceEmailAction(
  workspaceId: string,
  invoice: Invoice,
  isReminder: boolean
): Promise<void> {
  try {
    const today = toIsoDate();
    if (isReminder) {
      await updateDoc(doc(wsRoot(workspaceId), 'invoices', invoice.id), {
        reminderCount: (invoice.reminderCount || 0) + 1,
        lastReminderDate: today,
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(doc(wsRoot(workspaceId), 'invoices', invoice.id), {
        sentAt: today,
        updatedAt: serverTimestamp(),
      });
    }
  } catch {
    // Non-blocking: live rules may restrict custom keys for non-admin updates; email client still opens cleanly
  }
}

export async function updateInvoiceTemplate(
  workspaceId: string,
  invoiceId: string,
  template: InvoiceTemplateId
): Promise<void> {
  const path = `workspaces/${workspaceId}/invoices/${invoiceId}`;
  try {
    await updateDoc(doc(wsRoot(workspaceId), 'invoices', invoiceId), {
      invoiceTemplate: template,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function markInvoicesExportedToPohoda(
  workspaceId: string,
  invoiceIds: string[]
): Promise<void> {
  if (invoiceIds.length === 0) return;
  const root = wsRoot(workspaceId);
  try {
    for (let i = 0; i < invoiceIds.length; i += 400) {
      const batch = writeBatch(db);
      invoiceIds.slice(i, i + 400).forEach((id) => {
        batch.update(doc(root, 'invoices', id), {
          exportedToPohoda: true,
          updatedAt: serverTimestamp(),
        });
      });
      await batch.commit();
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `workspaces/${workspaceId}/invoices`);
  }
}

export interface BulkInvoicePatch {
  status?: InvoiceStatus;
  paidDate?: string;
  paymentMethod?: PaymentMethod;
  dueDate?: string;
  dueDateShiftDays?: number;
  invoiceTemplate?: InvoiceTemplateId;
  note?: string;
  appendNote?: boolean;
  exportedToPohoda?: boolean;
}

export async function bulkUpdateInvoices(
  workspaceId: string,
  targetInvoices: Invoice[],
  patch: BulkInvoicePatch
): Promise<void> {
  if (targetInvoices.length === 0) return;

  // Hromadné storno jde stejnou cestou jako cancelInvoice (vrací sklad, uvolní banku,
  // právě jednou). Ostatní pole patche se zapíší běžným hromadným zápisem.
  if (patch.status === 'CANCELLED') {
    const { status: _status, paidDate: _paidDate, ...rest } = patch;
    if (Object.values(rest).some((v) => v !== undefined)) {
      await bulkUpdateInvoices(workspaceId, targetInvoices, rest);
    }
    for (const inv of targetInvoices) {
      if (inv.status === 'CANCELLED') continue;
      await cancelInvoice(workspaceId, inv);
    }
    return;
  }

  const root = wsRoot(workspaceId);
  try {
    for (let i = 0; i < targetInvoices.length; i += 400) {
      const batch = writeBatch(db);
      targetInvoices.slice(i, i + 400).forEach((inv) => {
        const updates: Record<string, unknown> = {
          updatedAt: serverTimestamp(),
        };

        // Stornovaný doklad nelze hromadně „odstornovat“ (sklad už byl vrácen).
        if (patch.status !== undefined && inv.status !== 'CANCELLED') {
          updates.status = patch.status;
          if (patch.status === 'PAID') {
            updates.paidAmount = round2(inv.totalWithVat || 0);
            updates.paidDate = (patch.paidDate || inv.paidDate || toIsoDate()).slice(0, 20);
          } else if (patch.status === 'ISSUED') {
            updates.paidAmount = 0;
            updates.paidDate = '';
          }
        } else if (patch.paidDate !== undefined && inv.status === 'PAID') {
          updates.paidDate = patch.paidDate.slice(0, 20);
        }

        if (patch.paymentMethod !== undefined) {
          updates.paymentMethod = patch.paymentMethod;
        }

        if (patch.dueDate) {
          updates.dueDate = patch.dueDate.slice(0, 20);
        } else if (
          patch.dueDateShiftDays !== undefined &&
          Number.isFinite(patch.dueDateShiftDays) &&
          patch.dueDateShiftDays !== 0
        ) {
          const baseDate = inv.dueDate || inv.issueDate || toIsoDate();
          updates.dueDate = addDaysIso(baseDate, Math.round(patch.dueDateShiftDays)).slice(0, 20);
        }

        if (patch.invoiceTemplate !== undefined) {
          updates.invoiceTemplate = patch.invoiceTemplate;
        }

        if (patch.exportedToPohoda !== undefined) {
          updates.exportedToPohoda = patch.exportedToPohoda;
        }

        if (patch.note !== undefined) {
          const trimmed = patch.note.trim();
          if (patch.appendNote && inv.note?.trim()) {
            updates.note = `${inv.note.trim()}\n${trimmed}`.slice(0, 1000);
          } else {
            updates.note = trimmed.slice(0, 1000);
          }
        }

        batch.update(doc(root, 'invoices', inv.id), updates);
      });
      await batch.commit();
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `workspaces/${workspaceId}/invoices`);
  }
}

export interface BulkDeleteInvoicesResult {
  deletedCount: number;
  /** Doklady přeskočené, protože nejsou stornované. */
  skippedCount: number;
}

/** Trvale smaže jen stornované doklady; ostatní přeskočí a vrátí jejich počet. */
export async function bulkDeleteInvoices(
  workspaceId: string,
  invoices: Invoice[]
): Promise<BulkDeleteInvoicesResult> {
  const deletable = invoices.filter((inv) => inv.status === 'CANCELLED');
  const skippedCount = invoices.length - deletable.length;
  if (deletable.length === 0) return { deletedCount: 0, skippedCount };
  const root = wsRoot(workspaceId);
  try {
    for (let i = 0; i < deletable.length; i += 400) {
      const batch = writeBatch(db);
      deletable.slice(i, i + 400).forEach((inv) => {
        batch.delete(doc(root, 'invoices', inv.id));
      });
      await batch.commit();
    }
    return { deletedCount: deletable.length, skippedCount };
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `workspaces/${workspaceId}/invoices`);
  }
}

// =============================================================================
// BANK TRANSACTIONS & AUTOMATIC VS MATCHING
// =============================================================================
export async function importAndMatchBankTransactions(params: {
  workspace: Workspace;
  companyId: string;
  newTransactions: ParsedBankTx[];
  unpaidCompanyInvoices: Invoice[];
}): Promise<{ importedCount: number; matchedCount: number }> {
  const { workspace, companyId, newTransactions, unpaidCompanyInvoices } = params;
  const root = wsRoot(workspace.id);
  const remainingUnpaid = [...unpaidCompanyInvoices];
  let importedCount = 0;
  let matchedCount = 0;

  try {
    for (let i = 0; i < newTransactions.length; i += 180) {
      const chunk = newTransactions.slice(i, i + 180);
      const batch = writeBatch(db);

      for (const tx of chunk) {
        const txRef = doc(collection(root, 'bankTransactions'));
        const matched = findBestMatchingInvoice(tx, remainingUnpaid);
        const isMatched = matched !== null;

        if (matched) {
          matchedCount++;
          const idx = remainingUnpaid.findIndex((inv) => inv.id === matched.id);
          if (idx >= 0) remainingUnpaid.splice(idx, 1);

          const paidIncrement = round2(Math.max(0, tx.amount));
          // Stav úhrady jen odhadem z načtených dat; částka se přičítá atomicky (increment).
          const newPaid = round2(Math.max(0, matched.paidAmount + paidIncrement));
          const fullyPaid = newPaid + 1.0 >= matched.totalWithVat;

          batch.update(doc(root, 'invoices', matched.id), {
            status: fullyPaid ? 'PAID' : 'ISSUED',
            paidAmount: increment(paidIncrement),
            paidDate: tx.date.slice(0, 20),
            matchedTransactionId: txRef.id,
            updatedAt: serverTimestamp(),
          });
        }

        batch.set(txRef, {
          workspaceId: workspace.id,
          memberEmails: workspace.memberEmails,
          companyId,
          externalId: tx.externalId.slice(0, 100),
          date: tx.date.slice(0, 20),
          amount: round2(tx.amount),
          currency: (tx.currency || 'CZK').slice(0, 10),
          variableSymbol: tx.variableSymbol.slice(0, 30),
          counterpartyName: tx.counterpartyName.slice(0, 200),
          counterpartyAccount: tx.counterpartyAccount.slice(0, 60),
          message: tx.message.slice(0, 300),
          matchedInvoiceId: matched?.id || '',
          matchedInvoiceNumber: matched?.invoiceNumber || '',
          matchStatus: isMatched ? 'MATCHED' : 'UNMATCHED',
          source: tx.source,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        importedCount++;
      }

      await batch.commit();
    }

    if (companyId) {
      await updateDoc(doc(root, 'companies', companyId), {
        lastBankSyncAt: nowSyncLabel(),
        updatedAt: serverTimestamp(),
      });
    }

    return { importedCount, matchedCount };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `workspaces/${workspace.id}/bankTransactions`);
  }
}

export async function pairTransactionToInvoice(params: {
  workspaceId: string;
  tx: BankTransaction;
  invoice: Invoice;
}): Promise<void> {
  const { workspaceId, tx, invoice } = params;
  const root = wsRoot(workspaceId);
  const paidIncrement = round2(Math.max(0, tx.amount));
  const newPaid = round2(Math.max(0, invoice.paidAmount + paidIncrement));
  const fullyPaid = newPaid + 1.0 >= invoice.totalWithVat;

  const batch = writeBatch(db);
  batch.update(doc(root, 'bankTransactions', tx.id), {
    matchedInvoiceId: invoice.id,
    matchedInvoiceNumber: invoice.invoiceNumber.slice(0, 40),
    matchStatus: 'MATCHED',
    updatedAt: serverTimestamp(),
  });
  batch.update(doc(root, 'invoices', invoice.id), {
    status: fullyPaid ? 'PAID' : 'ISSUED',
    paidAmount: increment(paidIncrement),
    paidDate: (tx.date || toIsoDate()).slice(0, 20),
    matchedTransactionId: tx.id,
    updatedAt: serverTimestamp(),
  });

  try {
    await batch.commit();
  } catch (error) {
    handleFirestoreError(
      error,
      OperationType.UPDATE,
      `workspaces/${workspaceId}/bankTransactions/${tx.id}`
    );
  }
}

export async function ignoreBankTransaction(workspaceId: string, txId: string): Promise<void> {
  const path = `workspaces/${workspaceId}/bankTransactions/${txId}`;
  try {
    await updateDoc(doc(wsRoot(workspaceId), 'bankTransactions', txId), {
      matchedInvoiceId: '',
      matchedInvoiceNumber: '',
      matchStatus: 'IGNORED',
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function autoMatchUnmatchedTransactionsByVs(params: {
  workspaceId: string;
  unmatchedTransactions: BankTransaction[];
  unpaidCompanyInvoices: Invoice[];
}): Promise<number> {
  const { workspaceId, unmatchedTransactions, unpaidCompanyInvoices } = params;
  const remainingUnpaid = [...unpaidCompanyInvoices];
  const pairs: Array<{ tx: BankTransaction; inv: Invoice }> = [];

  for (const tx of unmatchedTransactions) {
    if (tx.matchStatus !== 'UNMATCHED' || tx.amount <= 0) continue;
    const match = findBestMatchingInvoice(
      {
        externalId: tx.externalId,
        date: tx.date,
        amount: tx.amount,
        currency: tx.currency,
        variableSymbol: tx.variableSymbol,
        counterpartyName: tx.counterpartyName,
        counterpartyAccount: tx.counterpartyAccount,
        message: tx.message,
        source: tx.source,
      },
      remainingUnpaid
    );
    if (match) {
      const idx = remainingUnpaid.findIndex((i) => i.id === match.id);
      if (idx >= 0) remainingUnpaid.splice(idx, 1);
      pairs.push({ tx, inv: match });
    }
  }

  if (pairs.length === 0) return 0;

  const root = wsRoot(workspaceId);
  try {
    for (let i = 0; i < pairs.length; i += 180) {
      const batch = writeBatch(db);
      for (const { tx, inv } of pairs.slice(i, i + 180)) {
        const paidIncrement = round2(Math.max(0, tx.amount));
        const newPaid = round2(Math.max(0, inv.paidAmount + paidIncrement));
        const fullyPaid = newPaid + 1.0 >= inv.totalWithVat;
        batch.update(doc(root, 'bankTransactions', tx.id), {
          matchedInvoiceId: inv.id,
          matchedInvoiceNumber: inv.invoiceNumber.slice(0, 40),
          matchStatus: 'MATCHED',
          updatedAt: serverTimestamp(),
        });
        batch.update(doc(root, 'invoices', inv.id), {
          status: fullyPaid ? 'PAID' : 'ISSUED',
          paidAmount: increment(paidIncrement),
          paidDate: (tx.date || toIsoDate()).slice(0, 20),
          matchedTransactionId: tx.id,
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
    }
    return pairs.length;
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `workspaces/${workspaceId}/bankTransactions`);
  }
}
