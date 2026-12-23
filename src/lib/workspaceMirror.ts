import { doc, getFirestore, serverTimestamp, setDoc } from 'firebase/firestore';
import { firebaseApp } from './firebase';

/**
 * Zrcadlí seznam členů workspace do výchozí (default) Firestore databáze.
 * Storage pravidla umí přes firestore.get() číst jen (default) databázi,
 * zatímco aplikace běží v pojmenované databázi sdílené s Androidem.
 * Bez zrcadla by pravidla odmítla všechny přílohy v Cloud Storage.
 * Best-effort: selhání nesmí rozbít aplikaci, přílohy zůstanou lokální.
 */
export async function mirrorWorkspaceMembers(
  workspaceId: string,
  memberEmails: string[],
  ownerEmail: string
): Promise<void> {
  if (!workspaceId || memberEmails.length === 0) return;
  const defaultDb = getFirestore(firebaseApp);
  await setDoc(
    doc(defaultDb, 'workspaces', workspaceId),
    {
      memberEmails: [...memberEmails].map((e) => e.trim().toLowerCase()).sort(),
      ownerEmail: ownerEmail.trim().toLowerCase(),
      mirroredAt: serverTimestamp(),
    },
    { merge: true }
  );
}
