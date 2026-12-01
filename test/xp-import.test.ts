import { describe, expect, it } from 'vitest';
import { getXpSettings, totalXp, progressFor, adjustXp } from '../src/domain/xp.js';
import { applyImport, parseAmount, parseImport, planImport } from '../src/domain/xpImport.js';
import { findCustomId, text, World } from './fake-discord.js';
import { GUILD } from './helpers.js';

// What you get when you select Arcane's leaderboard page in a browser and copy it.
const ARCANE_COPY = `
Leaderboard
1.
@alice
67
232.7K
20.2K
-
-
2.
@Bob
12
4,512
900
3.
@someone-who-left
5
1.1K
40
`;

describe('XP import: reading files', () => {
  it('reads shortened amounts', () => {
    expect(parseAmount('232.7K')).toEqual({ value: 232700, rounded: true });
    expect(parseAmount('1.2M')).toEqual({ value: 1200000, rounded: true });
    expect(parseAmount('12,345')).toEqual({ value: 12345, rounded: false });
    expect(parseAmount('abc')).toBeNull();
  });

  it("reads Arcane's copied leaderboard page", () => {
    expect(parseImport(ARCANE_COPY)).toEqual([
      { userId: null, name: 'alice', level: 67, xp: 232700, rounded: true },
      { userId: null, name: 'Bob', level: 12, xp: 4512, rounded: false },
      { userId: null, name: 'someone-who-left', level: 5, xp: 1100, rounded: true },
    ]);
  });

  it('reads one member per line (CSV or plain), with IDs or names', () => {
    const rows = parseImport('user,level,xp\n123456789012345678, 10, 5000\n@carol;3;800\n<@223456789012345678> 7');
    expect(rows).toEqual([
      { userId: '123456789012345678', name: null, level: 10, xp: 5000, rounded: false },
      { userId: null, name: 'carol', level: 3, xp: 800, rounded: false },
      { userId: '223456789012345678', name: null, level: 7, xp: null, rounded: false },
    ]);
  });

  it('reads JSON from converters', () => {
    const rows = parseImport(JSON.stringify({ levels: [{ userId: '123456789012345678', tag: 'x', level: 4, xp: 900, messageCount: 3 }, { user: { username: 'bob' }, level: 2 }] }));
    expect(rows.map((r) => [r.userId, r.name, r.level, r.xp])).toEqual([
      ['123456789012345678', 'x', 4, 900],
      [null, 'bob', 2, null],
    ]);
  });

  it('explains an unreadable file', () => {
    expect(() => parseImport('hello there')).toThrow("Couldn't find any members");
  });
});

describe('XP import: applying', () => {
  it('keeps levels (using our level curve) or keeps XP, never lowers anyone, and is safe to repeat', () => {
    const w = new World('2026-12-01T12:00:00Z');
    const s = getXpSettings(w.ctx, GUILD);
    adjustXp(w.ctx, GUILD, 'bob', 999_999, 'owner', 'already high');
    const plan = planImport(w.ctx, GUILD, [{ userId: 'alice', level: 5, xp: 99 }, { userId: 'bob', level: 1, xp: 10 }], 'level');
    expect(applyImport(w.ctx, GUILD, plan, 'owner', 'test')).toBe(1);
    expect(progressFor(s, totalXp(w.ctx, GUILD, 'alice')).level).toBe(5);
    expect(totalXp(w.ctx, GUILD, 'bob')).toBe(999_999);
    expect(applyImport(w.ctx, GUILD, planImport(w.ctx, GUILD, [{ userId: 'alice', level: 5, xp: null }], 'level'), 'owner', 'again')).toBe(0);
    applyImport(w.ctx, GUILD, planImport(w.ctx, GUILD, [{ userId: 'carol', level: 50, xp: 1234 }], 'xp'), 'owner', 'xp mode');
    expect(totalXp(w.ctx, GUILD, 'carol')).toBe(1234);
    // Level 0 members keep their few XP; progress inside a level is kept where it fits.
    applyImport(w.ctx, GUILD, planImport(w.ctx, GUILD, [{ userId: 'mod', level: 0, xp: 72 }, { userId: 'owner', level: 1, xp: 180 }], 'level'), 'owner', 'small');
    expect(totalXp(w.ctx, GUILD, 'mod')).toBe(72);
    expect(totalXp(w.ctx, GUILD, 'owner')).toBe(180);
  });

  it('imports through /xp admin: matches names to members, previews, then applies on confirm', async () => {
    const w = new World('2026-12-01T12:00:00Z');
    const calls = await w.action('owner', 'xp', 'import', { text: ARCANE_COPY, mode: 'level' });
    const preview = text(calls);
    expect(preview).toContain('Import XP for 2 members?');
    expect(preview).toContain('level 0 → **67**');
    expect(preview).toContain('Not matched (1)');
    expect(preview).toContain('someone-who-left');
    expect(totalXp(w.ctx, GUILD, 'alice')).toBe(0); // nothing until confirmed
    const done = await w.button('owner', findCustomId(calls.at(-1)!.payload, 'cf|')!);
    expect(text(done)).toContain('2 members went up');
    expect(progressFor(getXpSettings(w.ctx, GUILD), totalXp(w.ctx, GUILD, 'alice')).level).toBe(67);
    expect(progressFor(getXpSettings(w.ctx, GUILD), totalXp(w.ctx, GUILD, 'bob')).level).toBe(12);
    expect(text(await w.action('mod', 'xp', 'import', { text: ARCANE_COPY }))).toContain('Only server administrators');
  });
});
