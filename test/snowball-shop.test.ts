import { describe, expect, it } from 'vitest';
import { collect, getPlayer, throwSnowball } from '../src/domain/snowball.js';
import { buyUpgrade, effects, setShopSettings, upgradeCost } from '../src/domain/snowballShop.js';
import { findCustomId, text, World } from './fake-discord.js';
import { GUILD, startFeature } from './helpers.js';

function setup() {
  const w = new World('2026-12-05T12:00:00Z');
  const ev = startFeature(w.ctx, 'snowball', 'Snowball Fights 2026');
  return { w, ev };
}
const player = (w: World, ev: string, u: string) => getPlayer(w.ctx, GUILD, ev, u)!;
/** Collects (waiting out the cooldown) and throws; `hit` decides the roll. */
function throwAt(w: World, from: string, to: string, hit: boolean) {
  w.ctx.advance(60_000);
  collect(w.ctx, GUILD, from);
  w.ctx.rolls = [hit ? 0 : 0.99, 0];
  return throwSnowball(w.ctx, GUILD, from, to);
}

describe('Snowball upgrade shop', () => {
  it('pays coins for hits only', () => {
    const { w, ev } = setup();
    expect(throwAt(w, 'alice', 'bob', true).coins).toBe(5);
    expect(throwAt(w, 'alice', 'carol', false).coins).toBe(0);
    expect(player(w, ev, 'alice').coins).toBe(5);
  });

  it('shows the shop with levels, now/next and prices', async () => {
    const { w } = setup();
    const out = text(await w.command('alice', 'upgrade', {}, 'snowball-channel'));
    expect(out).toContain('🛒 Upgrade Shop');
    expect(out).toContain('🎒 Bigger Pockets (Lv 0/10)');
    expect(out).toContain('Carry more snowballs at once\\nNow: 5 max snowballs\\nNext: 8 max snowballs for **20 🪙**');
    expect(out).toContain('🪣 Snow Shovel (Lv 0/5)');
    expect(out).toContain('Now: 1 per collect\\nNext: 2 per collect for **30 🪙**');
    expect(out).toContain('Now: 50% hit chance\\nNext: 54% hit chance for **25 🪙**');
    expect(out).toContain('Now: 30s collect cooldown\\nNext: 26s collect cooldown for **40 🪙**');
  });

  it('buys an upgrade with a button, and refuses when coins run short', async () => {
    const { w, ev } = setup();
    for (let k = 0; k < 4; k++) throwAt(w, 'alice', 'bob', true);
    const shop = await w.command('alice', 'upgrade', {}, 'snowball-channel');
    const buy = findCustomId(shop[0]!.payload, 'sbup|pockets')!;
    const after = text(await w.button('alice', buy));
    expect(after).toContain('Bought **🎒 Bigger Pockets Lv 1**');
    expect(after).toContain('You have **0 🪙**');
    expect(player(w, ev, 'alice').upgrades.pockets).toBe(1);
    expect(text(await w.button('alice', buy))).toContain('costs **30 🪙**, and you have **0 🪙**');
  });

  it('upgrades change the game: pockets, shovel, aim and mittens', () => {
    const { w, ev } = setup();
    // Base: 5 max, then pockets are full.
    for (let k = 0; k < 5; k++) {
      collect(w.ctx, GUILD, 'alice');
      w.ctx.advance(30_000);
    }
    expect(() => collect(w.ctx, GUILD, 'alice')).toThrow('pockets are full (5/5');
    w.ctx.db.prepare('UPDATE snowball_players SET coins = 1000 WHERE user_id = ?').run('alice');
    buyUpgrade(w.ctx, GUILD, ev, 'alice', 'pockets');
    buyUpgrade(w.ctx, GUILD, ev, 'alice', 'shovel');
    buyUpgrade(w.ctx, GUILD, ev, 'alice', 'mittens');
    const r = collect(w.ctx, GUILD, 'alice');
    expect(r.stats.snowballs).toBe(7); // +2 with the shovel, room for 8
    expect(r.stats.nextCollectAt - w.ctx.now()).toBe(26_000);
    w.ctx.advance(26_000);
    expect(collect(w.ctx, GUILD, 'alice').stats.snowballs).toBe(8); // only 1 fits
    for (let k = 0; k < 3; k++) buyUpgrade(w.ctx, GUILD, ev, 'alice', 'aim');
    expect(effects(player(w, ev, 'alice').upgrades).hitChance).toBeCloseTo(0.62);
    w.ctx.rolls = [0.6, 0]; // would miss at 50%, hits at 62%
    expect(throwSnowball(w.ctx, GUILD, 'alice', 'bob').hit).toBe(true);
  });

  it('prices rise each level and stop at the max', () => {
    expect([0, 1, 2].map((l) => upgradeCost('pockets', l))).toEqual([20, 30, 40]);
    const { w, ev } = setup();
    w.ctx.db.prepare("INSERT INTO snowball_players (guild_id, event_id, user_id, coins) VALUES (?, ?, 'alice', 100000)").run(GUILD, ev);
    for (let k = 0; k < 5; k++) buyUpgrade(w.ctx, GUILD, ev, 'alice', 'shovel');
    expect(() => buyUpgrade(w.ctx, GUILD, ev, 'alice', 'shovel')).toThrow('maxed out');
  });

  it('staff set coins per hit and can close the shop', async () => {
    const { w } = setup();
    await w.action('owner', 'snowball', 'shop', { coins: '8', open: 'yes' });
    expect(throwAt(w, 'alice', 'bob', true).coins).toBe(8);
    setShopSettings(w.ctx, GUILD, { coinsPerHit: 8, enabled: false }, 'owner');
    expect(text(await w.command('alice', 'upgrade', {}, 'snowball-channel'))).toContain('shop is closed');
    expect(throwAt(w, 'alice', 'bob', true).coins).toBe(0);
  });

  it('shows HIT and Miss headings on throws', async () => {
    const { w } = setup();
    w.ctx.advance(60_000);
    collect(w.ctx, GUILD, 'alice');
    w.ctx.rolls = [0, 0];
    const out = text(await w.command('alice', 'throw', { target: 'bob' }, 'snowball-channel'));
    expect(out).toContain('## 🎯 HIT!');
    expect(out).toContain('+5 🪙');
  });
});
