import { audit } from './audit.js';
import { tx, type Ctx } from './context.js';
import { UserError } from './errors.js';

// The snowball upgrade shop. Hits earn coins (🪙); coins buy upgrades that
// make collecting and throwing better. Coins and upgrades belong to one
// season, so every season starts fresh.

export const UPGRADE_KEYS = ['pockets', 'shovel', 'aim', 'mittens'] as const;
export type UpgradeKey = (typeof UPGRADE_KEYS)[number];

export interface UpgradeDef {
  emoji: string;
  name: string;
  blurb: string;
  maxLevel: number;
  /** Price of the first level; each later level costs half of this more. */
  baseCost: number;
  /** The upgrade's effect at a level. */
  value(level: number): number;
  /** How the effect reads, e.g. "8 max snowballs". */
  describe(value: number): string;
}

export const UPGRADES: Record<UpgradeKey, UpgradeDef> = {
  pockets: { emoji: '🎒', name: 'Bigger Pockets', blurb: 'Carry more snowballs at once', maxLevel: 10, baseCost: 20, value: (l) => 5 + 3 * l, describe: (v) => `${v} max snowballs` },
  shovel: { emoji: '🪣', name: 'Snow Shovel', blurb: 'Scoop more snowballs per /collect', maxLevel: 5, baseCost: 30, value: (l) => 1 + l, describe: (v) => `${v} per collect` },
  aim: { emoji: '🎯', name: 'Aim Training', blurb: 'Hit your target more often', maxLevel: 10, baseCost: 25, value: (l) => 50 + 4 * l, describe: (v) => `${v}% hit chance` },
  mittens: { emoji: '🧤', name: 'Warm Mittens', blurb: 'Collect again sooner', maxLevel: 5, baseCost: 40, value: (l) => 30 - 4 * l, describe: (v) => `${v}s collect cooldown` },
};

export const COIN = '🪙';

/** What the next level costs: 20, 30, 40, … for a base of 20. */
export function upgradeCost(key: UpgradeKey, level: number): number {
  return Math.round(UPGRADES[key].baseCost * (1 + 0.5 * level));
}

export type Upgrades = Record<UpgradeKey, number>;

export const NO_UPGRADES: Upgrades = { pockets: 0, shovel: 0, aim: 0, mittens: 0 };

export function upgradesFromRow(r: Record<string, any> | undefined): Upgrades {
  return { pockets: r?.up_pockets ?? 0, shovel: r?.up_shovel ?? 0, aim: r?.up_aim ?? 0, mittens: r?.up_mittens ?? 0 };
}

/** The numbers a player actually plays with. */
export function effects(u: Upgrades): { maxSnowballs: number; perCollect: number; hitChance: number; cooldownMs: number } {
  return {
    maxSnowballs: UPGRADES.pockets.value(u.pockets),
    perCollect: UPGRADES.shovel.value(u.shovel),
    hitChance: UPGRADES.aim.value(u.aim) / 100,
    cooldownMs: UPGRADES.mittens.value(u.mittens) * 1000,
  };
}

export interface ShopSettings {
  coinsPerHit: number;
  enabled: boolean;
}

export function getShopSettings(ctx: Ctx, guildId: string): ShopSettings {
  const r = ctx.db.prepare('SELECT coins_per_hit, shop_enabled FROM snowball_settings WHERE guild_id = ?').get(guildId) as { coins_per_hit: number; shop_enabled: number } | undefined;
  return { coinsPerHit: r?.coins_per_hit ?? 5, enabled: r ? !!r.shop_enabled : true };
}

export function setShopSettings(ctx: Ctx, guildId: string, next: ShopSettings, actorId: string): ShopSettings {
  if (!Number.isInteger(next.coinsPerHit) || next.coinsPerHit < 0 || next.coinsPerHit > 1000) throw new UserError('Coins per hit must be a whole number from 0 to 1000.');
  return tx(ctx, () => {
    const before = getShopSettings(ctx, guildId);
    ctx.db
      .prepare(
        `INSERT INTO snowball_settings (guild_id, coins_per_hit, shop_enabled) VALUES (?, ?, ?)
         ON CONFLICT (guild_id) DO UPDATE SET coins_per_hit = excluded.coins_per_hit, shop_enabled = excluded.shop_enabled`,
      )
      .run(guildId, next.coinsPerHit, next.enabled ? 1 : 0);
    audit(ctx, { guildId, actorId, action: 'snowball.shop', before, after: next });
    return next;
  });
}

const COLUMN: Record<UpgradeKey, string> = { pockets: 'up_pockets', shovel: 'up_shovel', aim: 'up_aim', mittens: 'up_mittens' };

/** Buys the next level of an upgrade. Returns the new level and coins left. */
export function buyUpgrade(ctx: Ctx, guildId: string, eventId: string, userId: string, key: UpgradeKey): { level: number; coins: number; cost: number } {
  if (!UPGRADE_KEYS.includes(key)) throw new UserError('That upgrade no longer exists.');
  return tx(ctx, () => {
    ctx.db.prepare('INSERT OR IGNORE INTO snowball_players (guild_id, event_id, user_id) VALUES (?, ?, ?)').run(guildId, eventId, userId);
    const r = ctx.db.prepare('SELECT * FROM snowball_players WHERE guild_id = ? AND event_id = ? AND user_id = ?').get(guildId, eventId, userId) as Record<string, any>;
    const level = upgradesFromRow(r)[key];
    const def = UPGRADES[key];
    if (level >= def.maxLevel) throw new UserError(`${def.emoji} ${def.name} is already maxed out!`);
    const cost = upgradeCost(key, level);
    if (r.coins < cost) throw new UserError(`${def.emoji} ${def.name} costs **${cost} ${COIN}**, and you have **${r.coins} ${COIN}**. Hit ${cost - r.coins > 0 ? 'some more people' : 'someone'} with snowballs to earn more!`);
    ctx.db.prepare(`UPDATE snowball_players SET coins = coins - ?, ${COLUMN[key]} = ${COLUMN[key]} + 1 WHERE guild_id = ? AND event_id = ? AND user_id = ?`).run(cost, guildId, eventId, userId);
    return { level: level + 1, coins: r.coins - cost, cost };
  });
}
