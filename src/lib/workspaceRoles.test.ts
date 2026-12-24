import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { isListedAccountant, nextAccountantEmails, MAX_ACCOUNTANT_EMAILS } from './workspaceRoles.ts';

const owner = 'owner@firma.cz';

describe('nextAccountantEmails', () => {
  test('role ACCOUNTANT e-mail přidá (normalizovaně)', () => {
    assert.deepEqual(
      nextAccountantEmails({ current: undefined, targetEmail: ' Ucetni@Firma.cz ', role: 'ACCOUNTANT', ownerEmail: owner }),
      ['ucetni@firma.cz']
    );
  });

  test('jiná role e-mail odebere', () => {
    for (const role of ['MEMBER', 'ADMIN'] as const) {
      assert.deepEqual(
        nextAccountantEmails({
          current: ['ucetni@firma.cz', 'jina@firma.cz'],
          targetEmail: 'ucetni@firma.cz',
          role,
          ownerEmail: owner,
        }),
        ['jina@firma.cz']
      );
    }
  });

  test('odebrání kolegy (role null) e-mail odebere', () => {
    assert.deepEqual(
      nextAccountantEmails({ current: ['ucetni@firma.cz'], targetEmail: 'UCETNI@firma.cz', role: null, ownerEmail: owner }),
      []
    );
  });

  test('nezdvojuje a nikdy nezapíše vlastníka', () => {
    assert.deepEqual(
      nextAccountantEmails({ current: ['a@x.cz', 'A@x.cz', owner], targetEmail: 'a@x.cz', role: 'ACCOUNTANT', ownerEmail: owner }),
      ['a@x.cz']
    );
    assert.deepEqual(
      nextAccountantEmails({ current: [], targetEmail: owner, role: 'ACCOUNTANT', ownerEmail: owner }),
      []
    );
  });

  test('doplní starší účetní z týmu (role ACCOUNTANT i fallback MEMBER + [Účetní])', () => {
    const res = nextAccountantEmails({
      current: [],
      targetEmail: 'novy@x.cz',
      role: 'MEMBER',
      ownerEmail: owner,
      members: [
        { email: owner, role: 'OWNER', displayName: 'Vlastník' },
        { email: 'stary@x.cz', role: 'ACCOUNTANT', displayName: 'Starý' },
        { email: 'fallback@x.cz', role: 'MEMBER', displayName: 'Jana [Účetní]' },
        { email: 'kolega@x.cz', role: 'MEMBER', displayName: 'Petr' },
        { email: 'admin@x.cz', role: 'ADMIN', displayName: 'Admin [Účetní]' },
      ],
    });
    assert.deepEqual(res.sort(), ['fallback@x.cz', 'stary@x.cz']);
  });

  test('cílového člena neobnoví ze starého stavu týmu, když mu role mizí', () => {
    const res = nextAccountantEmails({
      current: ['jana@x.cz'],
      targetEmail: 'jana@x.cz',
      role: 'MEMBER',
      ownerEmail: owner,
      members: [{ email: 'jana@x.cz', role: 'MEMBER', displayName: 'Jana [Účetní]' }],
    });
    assert.deepEqual(res, []);
  });

  test('nad limit pravidel vyhodí chybu', () => {
    const current = Array.from({ length: MAX_ACCOUNTANT_EMAILS }, (_, i) => `u${i}@x.cz`);
    assert.throws(() =>
      nextAccountantEmails({ current, targetEmail: 'navic@x.cz', role: 'ACCOUNTANT', ownerEmail: owner })
    );
  });
});

describe('isListedAccountant', () => {
  test('porovnává bez ohledu na velikost písmen', () => {
    assert.equal(isListedAccountant(['Ucetni@Firma.cz'], 'ucetni@firma.cz'), true);
    assert.equal(isListedAccountant(undefined, 'ucetni@firma.cz'), false);
    assert.equal(isListedAccountant(['a@x.cz'], null), false);
  });
});
