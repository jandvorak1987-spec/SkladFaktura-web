// Limity vstupu pro AI importy dokladů (ai-stock-import, ai-expense-import).
// Vercel sám omezuje tělo požadavku na ~4,5 MB; lokální Express povoluje 20 MB.
// Tyto limity platí shodně v obou prostředích.

export const MAX_AI_RAW_TEXT_CHARS = 100_000;
export const MAX_AI_FILE_BYTES = 10 * 1024 * 1024; // 10 MB po dekódování base64
const MAX_FILE_NAME_CHARS = 255;
const MIME_REGEX = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i;

/**
 * Vrací { status, error } s českou hláškou, pokud vstup neprojde limity, jinak null.
 */
export function validateAiDocumentInput({ rawText = '', base64Data = '', mimeType = '', fileName = '' } = {}) {
  if (String(rawText).length > MAX_AI_RAW_TEXT_CHARS) {
    return { status: 413, error: 'Text dokladu je příliš dlouhý (maximum je 100 000 znaků).' };
  }
  if (base64Data) {
    const approxBytes = Math.floor((String(base64Data).length * 3) / 4);
    if (approxBytes > MAX_AI_FILE_BYTES) {
      return { status: 413, error: 'Soubor je příliš velký (maximum je 10 MB).' };
    }
    if (mimeType && (String(mimeType).length > 100 || !MIME_REGEX.test(String(mimeType)))) {
      return { status: 400, error: 'Nepodporovaný typ souboru.' };
    }
  }
  if (String(fileName).length > MAX_FILE_NAME_CHARS) {
    return { status: 400, error: 'Název souboru je příliš dlouhý.' };
  }
  return null;
}
