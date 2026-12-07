import { describe, expect, it } from 'vitest';
import { MIGRATIONS } from '../src/db/database.js';
import { applyCandy, reverseTxn } from '../src/domain/candy.js';
import {
  adjustXp,
  awardXp,
  createBooster,
  multiplierFor,
  progressFor,
  rankOf,
  resetPeriod,
  setXpRole,
  setXpRoleList,
  standings,
  totalXp,
  updateXpSettings,
  xpForLevel,
} from '../src/domain/xp.js';
import { hasGif, onMessageXp, onReactionXp } from '../src/discord/handlers/xp.js';
import { findCustomId, text, World } from './fake-discord.js';
import { GUILD } from './helpers.js';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

function world(iso = '2026-12-02T12:00:00Z') {
  const w = new World(iso);
  w.channel('levels');
  return w;
}

/** A fake message from a member. */
function msg(w: World, userId: string, content = 'hi', extra: Record<string, unknown> = {}) {
  return { guildId: GUILD, channelId: 'general', author: { id: userId }, member: w.members.get(userId), content, attachments: new Map(), embeds: [], ...extra } as never;
}

describe('XP: earning', () => {
  it('gives message XP in the set range, once per cooldown', () => {
    const w = world();
    updateXpSettings(w.ctx, GUILD, { sources: { message: { enabled: true, min: 10, max: 20, cooldownS: 60 } } as never }, 'owner');
    w.ctx.rolls = [0];
    onMessageXp(w.bot, msg(w, 'alice'));
    expect(totalXp(w.ctx, GUILD, 'alice')).toBe(10);
    onMessageXp(w.bot, msg(w, 'alice'));
    expect(totalXp(w.ctx, GUILD, 'alice')).toBe(10); // cooldown
    w.ctx.advance(61_000);
    w.ctx.rolls = [0.99];
    onMessageXp(w.bot, msg(w, 'alice'));
    expect(totalXp(w.ctx, GUILD, 'alice')).toBe(30);
  });

  it('can turn a source off', () => {
    const w = world();
    updateXpSettings(w.ctx, GUILD, { sources: { message: { enabled: false, min: 10, max: 10, cooldownS: 0 } } as never }, 'owner');
    onMessageXp(w.bot, msg(w, 'alice'));
    expect(totalXp(w.ctx, GUILD, 'alice')).toBe(0);
  });

  it('gives GIF XP on top of message XP, and reaction / Super Reaction XP', () => {
    const w = world();
    expect(hasGif({ content: 'look https://tenor.com/view/abc', attachments: new Map(), embeds: [] } as never)).toBe(true);
    expect(hasGif({ content: '', attachments: new Map([['1', { name: 'cat.gif', contentType: 'image/gif' }]]), embeds: [] } as never)).toBe(true);
    expect(hasGif({ content: 'no gif here', attachments: new Map(), embeds: [] } as never)).toBe(false);
    onMessageXp(w.bot, msg(w, 'alice', 'https://giphy.com/gifs/x'));
    expect(totalXp(w.ctx, GUILD, 'alice', 'life', 'gif')).toBe(5);
    expect(totalXp(w.ctx, GUILD, 'alice', 'life', 'message')).toBeGreaterThanOrEqual(15);
    onReactionXp(w.bot, GUILD, 'bob', 'general', false);
    onReactionXp(w.bot, GUILD, 'bob', 'general', true);
    expect(totalXp(w.ctx, GUILD, 'bob', 'life', 'reaction')).toBe(2);
    expect(totalXp(w.ctx, GUILD, 'bob', 'life', 'super_reaction')).toBe(5);
  });

  it('gives voice XP per minute only with enough people, not deafened', async () => {
    const w = world();
    const vs = (id: string, channelId: string, extra = {}) => [id, { id, channelId, member: w.members.get(id), selfDeaf: false, serverDeaf: false, ...extra }];
    w.guild.voiceStates = { cache: new Map([vs('alice', 'vc1'), vs('bob', 'vc1'), vs('carol', 'vc2'), vs('mod', 'vc1', { selfDeaf: true })] as never) };
    await w.tick(); // starts the clock
    w.ctx.advance(2 * 60_000 + 5_000);
    await w.tick();
    expect(totalXp(w.ctx, GUILD, 'alice', 'life', 'voice')).toBe(20); // 2 minutes × 10
    expect(totalXp(w.ctx, GUILD, 'carol')).toBe(0); // alone
    expect(totalXp(w.ctx, GUILD, 'mod')).toBe(0); // deafened
  });

  it('turns game rewards into XP (scaled by the game setting), and undoing one takes back exactly that', () => {
    const w = world();
    updateXpSettings(w.ctx, GUILD, { gameMultiplier: 2 }, 'owner');
    const { txn } = applyCandy(w.ctx, { guildId: GUILD, userId: 'alice', amount: 10, source: 'advent', idemKey: 'door1' });
    expect(totalXp(w.ctx, GUILD, 'alice', 'life', 'game')).toBe(20);
    reverseTxn(w.ctx, GUILD, txn.id, 'mistake', 'owner');
    expect(totalXp(w.ctx, GUILD, 'alice')).toBe(0);
  });

  it('carries existing candy balances over as XP once', () => {
    const w = world();
    const db = w.ctx.db;
    db.exec(`DROP TABLE xp_settings; DROP TABLE xp_events; DROP TABLE xp_totals; DROP TABLE xp_roles; DROP TABLE xp_role_grants; DROP TABLE xp_member_roles;
             DROP TABLE xp_pending; DROP TABLE xp_members; DROP TABLE xp_boosters; DROP TABLE xp_period_resets;`);
    db.prepare('INSERT INTO candy_balances (guild_id, user_id, balance) VALUES (?, ?, ?)').run(GUILD, 'alice', 42);
    // Run the XP migration again, as an older database would.
    db.exec(MIGRATIONS.find((m) => m.includes('CREATE TABLE xp_settings'))!);
    expect(totalXp(w.ctx, GUILD, 'alice')).toBe(42);
  });
});

describe('XP: levels', () => {
  it('follows the level curve, growing or flat', () => {
    const grow = { levelBase: 100, levelStep: 50 };
    expect([1, 2, 3].map((l) => xpForLevel(grow, l))).toEqual([100, 250, 450]);
    expect(progressFor(grow, 260)).toEqual({ level: 2, into: 10, needed: 200 });
    const flat = { levelBase: 100, levelStep: 0 };
    expect(progressFor(flat, 1000).level).toBe(10);
  });

  it('gives level roles (highest only or all), never takes roles it did not give, and announces level-ups', async () => {
    const w = world();
    for (const r of ['lv1', 'lv2', 'own']) w.role(r);
    updateXpSettings(w.ctx, GUILD, { announceChannelId: 'levels', levelBase: 100, levelStep: 0 }, 'owner');
    setXpRole(w.ctx, GUILD, 'level', 'lv1', { level: 1 }, 'owner');
    setXpRole(w.ctx, GUILD, 'level', 'lv2', { level: 2 }, 'owner');
    const alice = w.members.get('alice');
    adjustXp(w.ctx, GUILD, 'alice', 100, 'owner', 'test');
    await w.tick();
    expect([...alice.roles.cache.keys()]).toEqual(['lv1']);
    expect(text(w.sent.filter((s) => s.channelId === 'levels'))).toContain('reached **level 1**');
    adjustXp(w.ctx, GUILD, 'alice', 100, 'owner', 'test');
    await w.tick();
    expect([...alice.roles.cache.keys()]).toEqual(['lv2']); // highest only
    updateXpSettings(w.ctx, GUILD, { roleMode: 'stack' }, 'owner');
    setXpRole(w.ctx, GUILD, 'level', 'lv1', { level: 1 }, 'owner'); // any level-role change rechecks members
    await w.tick();
    expect([...alice.roles.cache.keys()].sort()).toEqual(['lv1', 'lv2']);

    // Bob already had lv1 before reaching it: it's never taken away.
    const bob = w.members.get('bob');
    bob.roles.cache.set('lv1', true);
    updateXpSettings(w.ctx, GUILD, { roleMode: 'highest' }, 'owner');
    adjustXp(w.ctx, GUILD, 'bob', 200, 'owner', 'test');
    await w.tick();
    expect([...bob.roles.cache.keys()].sort()).toEqual(['lv1', 'lv2']);
  });
});

describe('XP: roles and boosters', () => {
  it('blacklisted roles get no XP at all, even from staff', () => {
    const w = world();
    w.members.get('alice').roles.cache.set('muted', true);
    setXpRoleList(w.ctx, GUILD, 'blacklist', ['muted'], 'owner');
    onMessageXp(w.bot, msg(w, 'alice'));
    applyCandy(w.ctx, { guildId: GUILD, userId: 'alice', amount: 10, source: 'advent', idemKey: 'd' });
    expect(() => adjustXp(w.ctx, GUILD, 'alice', 50, 'owner', 'x')).toThrow('blacklist');
    expect(totalXp(w.ctx, GUILD, 'alice')).toBe(0);
  });

  it('uses the highest multiplier role, or multiplies them when stacking, capped by the maximum', () => {
    const w = world();
    setXpRole(w.ctx, GUILD, 'multiplier', 'vip', { multiplier: 2 }, 'owner');
    setXpRole(w.ctx, GUILD, 'multiplier', 'nitro', { multiplier: 3 }, 'owner');
    const roles = ['vip', 'nitro'];
    expect(multiplierFor(w.ctx, GUILD, 'alice', 'message', null, roles).total).toBe(3);
    updateXpSettings(w.ctx, GUILD, { multiplierStack: true }, 'owner');
    expect(multiplierFor(w.ctx, GUILD, 'alice', 'message', null, roles).total).toBe(5); // 6, capped at the default max of 5
    updateXpSettings(w.ctx, GUILD, { maxMultiplier: 10 }, 'owner');
    expect(multiplierFor(w.ctx, GUILD, 'alice', 'message', null, roles).total).toBe(6);
    expect(awardXp(w.ctx, { guildId: GUILD, userId: 'alice', source: 'message', base: 10, roles }).amount).toBe(60);
  });

  it('applies boosters by target, source and priority, with their own maximum', () => {
    const w = world();
    const now = w.ctx.now();
    const b = (patch: Record<string, unknown>) =>
      createBooster(w.ctx, GUILD, { name: 'b', multiplier: 2, startsAt: now, endsAt: now + DAY, targetType: 'guild', targetId: null, sources: [], priority: 0, maxTotal: null, reason: null, ...patch } as never, 'mod');
    b({});
    b({ multiplier: 3 }); // same priority: only the biggest counts
    expect(multiplierFor(w.ctx, GUILD, 'alice', 'message').total).toBe(3);
    b({ multiplier: 1.5, priority: 1, targetType: 'channel', targetId: 'general' });
    expect(multiplierFor(w.ctx, GUILD, 'alice', 'message', 'general').total).toBe(4.5);
    expect(multiplierFor(w.ctx, GUILD, 'alice', 'message', 'snow').total).toBe(3);
    b({ multiplier: 2, priority: 2, targetType: 'member', targetId: 'alice', sources: ['voice'], maxTotal: 4 });
    expect(multiplierFor(w.ctx, GUILD, 'alice', 'voice', 'general').total).toBe(4);
    expect(multiplierFor(w.ctx, GUILD, 'bob', 'voice', 'general').total).toBe(4.5);
    // Staff XP is exact.
    expect(adjustXp(w.ctx, GUILD, 'alice', 10, 'owner', 'x').amount).toBe(10);
  });

  it('announces server-wide boosters when they start and end', async () => {
    const w = world();
    updateXpSettings(w.ctx, GUILD, { announceChannelId: 'levels' }, 'owner');
    await w.action('owner', 'xp', 'booster-create', { name: 'Double XP weekend', multiplier: '2', when: 'now for 2h', target: 'server', rules: 'all' });
    await w.tick();
    await w.tick();
    const posts = () => text(w.sent.filter((s) => s.channelId === 'levels'));
    expect(posts()).toContain('Double XP weekend is on');
    expect(posts().match(/is on/g)).toHaveLength(1);
    w.ctx.advance(3 * HOUR);
    await w.tick();
    expect(posts()).toContain('Double XP weekend has ended');
  });

  it('reads booster forms: times, targets, sources and rules', async () => {
    const w = world();
    w.role('vip');
    const calls = await w.action('owner', 'xp', 'booster-create', { name: 'VIP voice', multiplier: '1.5', when: '2026-12-24 18:00 to 2026-12-26 00:00', target: '<@&123456789012345678>', rules: 'voice, game · priority 2 · max 4' });
    expect(text(calls)).toContain('**VIP voice** ×1.5 · <@&123456789012345678> · Voice, Game wins');
    expect(text(calls)).toContain('priority 2 · max ×4');
    const bad = await w.action('owner', 'xp', 'booster-create', { name: 'x', multiplier: '2', when: 'soonish', target: 'server', rules: 'all' });
    expect(text(bad)).toContain('now for 2h');
  });
});

describe('XP: leaderboards', () => {
  it('ranks lifetime, weekly and per source, and shows movement since last week', () => {
    const w = world('2026-11-25T12:00:00Z'); // a Wednesday
    adjustXp(w.ctx, GUILD, 'alice', 100, 'owner', 'x');
    adjustXp(w.ctx, GUILD, 'bob', 50, 'owner', 'x');
    w.ctx.advance(7 * DAY); // next week
    adjustXp(w.ctx, GUILD, 'bob', 80, 'owner', 'x');
    awardXp(w.ctx, { guildId: GUILD, userId: 'carol', source: 'voice', base: 10 });
    const life = standings(w.ctx, GUILD, 'lifetime');
    expect(life.map((s) => [s.userId, s.xp, s.change])).toEqual([
      ['bob', 130, 1],
      ['alice', 100, -1],
      ['carol', 10, null],
    ]);
    expect(standings(w.ctx, GUILD, 'weekly').map((s) => s.userId)).toEqual(['bob', 'carol']);
    expect(standings(w.ctx, GUILD, 'voice').map((s) => s.userId)).toEqual(['carol']);
    expect(standings(w.ctx, GUILD, 'improved')[0]).toMatchObject({ userId: 'bob', xp: 30 });
  });

  it('starts the week on the set weekday, and staff can reset a week early; lifetime stays', () => {
    const w = world('2026-12-01T12:00:00Z'); // Tuesday
    updateXpSettings(w.ctx, GUILD, { weekStart: 3 }, 'owner'); // Wednesdays
    adjustXp(w.ctx, GUILD, 'alice', 10, 'owner', 'x');
    w.ctx.advance(DAY); // Wednesday: a new week
    expect(rankOf(w.ctx, GUILD, 'alice', 'weekly')).toBeNull();
    adjustXp(w.ctx, GUILD, 'alice', 10, 'owner', 'x');
    expect(rankOf(w.ctx, GUILD, 'alice', 'weekly')).toBe(1);
    resetPeriod(w.ctx, GUILD, 'week', 'owner', 'event');
    w.ctx.advance(1000);
    expect(rankOf(w.ctx, GUILD, 'alice', 'weekly')).toBeNull();
    expect(totalXp(w.ctx, GUILD, 'alice')).toBe(20);
  });

  it('leaves out members who hide themselves and roles staff exclude', async () => {
    const w = world();
    adjustXp(w.ctx, GUILD, 'alice', 10, 'owner', 'x');
    adjustXp(w.ctx, GUILD, 'bob', 20, 'owner', 'x');
    awardXp(w.ctx, { guildId: GUILD, userId: 'carol', source: 'message', base: 30, roles: ['bots'] });
    setXpRoleList(w.ctx, GUILD, 'hidden', ['bots'], 'owner');
    await w.command('bob', 'xp privacy', { leaderboard: 'hide' });
    expect(standings(w.ctx, GUILD, 'lifetime').map((s) => s.userId)).toEqual(['alice']);
    const board = text(await w.command('alice', 'xp leaderboard', {}));
    expect(board).toContain('**Alice**');
    expect(board).not.toContain('**Bob**');
  });

  it('pages through a long leaderboard', async () => {
    const w = world();
    for (let k = 0; k < 15; k++) adjustXp(w.ctx, GUILD, `u${k}`, 100 + k, 'owner', 'x');
    const first = await w.command('alice', 'xp leaderboard', { type: 'lifetime' });
    const next = findCustomId(first[0]!.payload, 'xplb|lifetime|2')!;
    expect(text(await w.button('alice', next))).toContain('Page 2 of 2');
  });
});

describe('XP: commands', () => {
  it('/xp rank sends a rank card image and remembers the theme', async () => {
    const w = world();
    adjustXp(w.ctx, GUILD, 'alice', 260, 'owner', 'x');
    const calls = await w.command('alice', 'xp rank', { theme: 'light' });
    expect(calls[0]!.payload.files[0].name).toBe('rank.png');
    expect(calls[0]!.payload.content).toContain('level **2**');
    expect(calls[0]!.payload.content).toContain('**light** theme');
  });

  it('/xp-admin give is for admins; /xp-admin settings opens the staff menu', async () => {
    const w = world();
    expect(text(await w.command('alice', 'xp-admin give', { member: 'bob', amount: 5, reason: 'x' }))).toContain('Only server administrators');
    expect(text(await w.command('owner', 'xp-admin give', { member: 'bob', amount: 5, reason: 'x' }))).toContain('Gave **5 XP**');
    expect(text(await w.command('alice', 'xp-admin settings'))).toContain('Only event staff');
    expect(text(await w.command('owner', 'xp-admin settings'))).toContain('panel|xp');
  });

  it('saves activity settings from the menu, and explains a typo', async () => {
    const w = world();
    await w.action('owner', 'xp', 'activity', { message: '5-10 every 30s', voice: '3 per minute, 3 people', reaction: 'off' });
    const menu = text(await w.command('owner', 'xp-admin settings'));
    expect(menu).toContain('Messages: 5-10 every 30s');
    expect(menu).toContain('Voice: 3 per minute, 3 people');
    expect(menu).toContain('Reactions: off');
    expect(text(await w.action('owner', 'xp', 'activity', { message: 'lots' }))).toContain('15-25 every 60s');
  });

  it('/xp boost lists boosters and the member\'s multiplier', async () => {
    const w = world();
    createBooster(w.ctx, GUILD, { name: 'Party', multiplier: 2, startsAt: w.ctx.now(), endsAt: w.ctx.now() + HOUR, targetType: 'guild', targetId: null, sources: [], priority: 0, maxTotal: null, reason: null }, 'mod');
    const out = text(await w.command('alice', 'xp boost'));
    expect(out).toContain('**Party** ×2');
    expect(out).toContain('×2');
  });
});
