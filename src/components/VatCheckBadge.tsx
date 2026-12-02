import React from 'react';
import { AlertTriangle, CheckCircle2, Globe, ShieldAlert, ShieldCheck } from 'lucide-react';
import type { VatCheckResult } from '../types';

interface VatCheckPanelProps {
  result: VatCheckResult | null;
  compact?: boolean;
  onSelectPublishedAccount?: (account: string) => void;
}

export function VatCheckPanel({
  result,
  compact = false,
  onSelectPublishedAccount,
}: VatCheckPanelProps) {
  if (!result) return null;

  const adis = result.adis;
  const vies = result.vies;
  const isUnreliable = adis?.status === 'UNRELIABLE';
  const isReliable = adis?.status === 'RELIABLE';
  const accountMismatch = adis?.accountVerified === false;

  const containerTone = isUnreliable
    ? 'bg-red-50 border-red-200 text-red-950'
    : accountMismatch
      ? 'bg-amber-50 border-amber-200 text-amber-950'
      : isReliable || vies?.valid
        ? 'bg-emerald-50/70 border-emerald-200 text-emerald-950'
        : 'bg-slate-50 border-slate-200 text-slate-800';

  return (
    <div className={`rounded-lg border p-3 text-xs space-y-2 ${containerTone}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 font-semibold">
          {isUnreliable ? (
            <ShieldAlert className="w-4 h-4 text-red-600 shrink-0" />
          ) : accountMismatch ? (
            <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
          ) : isReliable || vies?.valid ? (
            <ShieldCheck className="w-4 h-4 text-emerald-700 shrink-0" />
          ) : (
            <Globe className="w-4 h-4 text-slate-500 shrink-0" />
          )}
          <span>
            Lustrace DIČ <span className="font-mono">{result.dic}</span>
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          {adis && (
            <span>
              ADIS MFČR:{' '}
              <strong>
                {adis.status === 'RELIABLE'
                  ? 'Spolehlivý plátce DPH'
                  : adis.status === 'UNRELIABLE'
                    ? `NESPOLEHLIVÝ PLÁTCE${adis.unreliableSince ? ` (od ${adis.unreliableSince})` : ''}`
                    : adis.status === 'NOT_FOUND'
                      ? 'Nenalezen v registru plátců DPH'
                      : adis.error || 'Nedostupné'}
              </strong>
            </span>
          )}
          {adis && vies && <span aria-hidden="true">·</span>}
          {vies && (
            <span>
              EU VIES:{' '}
              <strong>
                {vies.valid === true
                  ? 'Platné EU DIČ'
                  : vies.valid === false
                    ? 'Neplatné DIČ ve VIES'
                    : vies.error || 'Nedostupné'}
              </strong>
            </span>
          )}
        </div>
      </div>

      {isUnreliable && (
        <p className="text-red-800 leading-relaxed">
          Pozor: Subjekt je veden jako <strong>nespolehlivý plátce DPH</strong>. Při úhradě
          faktury ručíte za nezaplacenou DPH dle § 109 ZDPH (zvažte přímou úhradu DPH na účet FÚ).
        </p>
      )}

      {adis?.accountVerified === true && (
        <p className="flex items-center gap-1.5 text-emerald-800">
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
          Zadaný bankovní účet je zveřejněn v registru plátců DPH.
        </p>
      )}

      {accountMismatch && (
        <p className="text-amber-900 leading-relaxed">
          Upozornění (§ 109 ZDPH): Zadaný bankovní účet <strong>není</strong> mezi zveřejněnými
          účty plátce v ADIS. Při platbě nad 540 000 Kč vzniká zákonné ručení za DPH.
        </p>
      )}

      {!compact && vies?.name && (
        <p className="text-[11px] opacity-85">
          VIES subjekt: <strong>{vies.name}</strong>
          {vies.address ? ` · ${vies.address}` : ''}
        </p>
      )}

      {!compact && adis && adis.publishedAccounts.length > 0 && (
        <div className="pt-1 border-t border-black/10">
          <p className="text-[11px] font-medium opacity-80 mb-1">
            Zveřejněné bankovní účty v ADIS ({adis.publishedAccounts.length}):
          </p>
          <div className="flex flex-wrap gap-1.5">
            {adis.publishedAccounts.slice(0, 6).map((acc) => (
              <button
                key={acc}
                type="button"
                onClick={() => onSelectPublishedAccount?.(acc)}
                disabled={!onSelectPublishedAccount}
                className="px-2 py-0.5 font-mono text-[11px] bg-white/80 border border-black/15 rounded hover:bg-white disabled:cursor-default"
                title={onSelectPublishedAccount ? 'Kliknutím vyplnit bankovní účet' : acc}
              >
                {acc}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
