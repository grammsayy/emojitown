import type { SnowballPack } from '../../content/types.js';
import { ButtonStyle, PermissionFlagsBits, UserSelectMenuBuilder, type GuildMember, type GuildTextBasedChannel, type User } from 'discord.js';
import { getChannels } from '../../domain/config.js';
import { fill } from '../../domain/content.js';
import { UserError } from '../../domain/errors.js';
import { getCurrentOrLatestEvent } from '../../domain/events.js';
import { isSnowballOptedOut, setSnowballParticipation } from '../../domain/members.js';
import {
  applyCorrection,
  collect,
  collectReadyAt,
  getPlayer,
  leaderboard,
  packFor,
  planCorrection,
  stats,
  throwSnowball,
  WARMUP_MS,
  type CorrectionField,
  type CorrectionPlan,
} from '../../domain/snowball.js';
import { getPack } from '../../domain/content.js';
import { buyUpgrade, COIN, effects, getShopSettings, setShopSettings, UPGRADE_KEYS, UPGRADES, upgradeCost, type UpgradeKey } from '../../domain/snowballShop.js';
import { requireActiveEvent } from '../../domain/events.js';
import { discordTime } from '../../util/time.js';
import { askConfirm, publicReply, reply, type Button, type ChatInput, type Component, type HandlerSet } from '../interaction.js';
import { memberName, type Bot } from '../runtime.js';
import { button, cid, COLORS, embed, field, pager, rankLabel, row, withImage } from '../ui.js';

function assertSnowballChannel(bot: Bot, guildId: string, channelId: string): void {
  const channels = getChannels(bot.ctx, guildId, 'snowball');
  if (!channels.includes(channelId)) {
    throw new UserError(
      channels.length ? `Snowball fights happen in ${channels.map((c) => `<#${c}>`).join(', ')}. Head over there to play!` : 'No snowball channel is set up yet.',
    );
  }
}

/** Rejects bots, departed members and members who can't see the playing channel, before anything is spent. */
function validateTarget(user: User, member: GuildMember | null, channel: GuildTextBasedChannel | null): GuildMember {
  if (user.bot) throw new UserError("Bots don't play in the snow. Pick a member instead!");
  if (!member) throw new UserError("That member isn't in the server. Pick someone else.");
  if (channel && !member.permissionsIn(channel).has(PermissionFlagsBits.ViewChannel)) {
    throw new UserError("That member can't see this channel, so they can't dodge! Pick someone who's here.");
  }
  return member;
}

const throwButton = () => button(cid('sb', 'throw'), 'Throw', ButtonStyle.Primary, '❄️');
const collectButton = () => button(cid('sb', 'collect'), 'Collect', ButtonStyle.Secondary, '🧤');

async function doCollect(bot: Bot, i: ChatInput | Component): Promise<void> {
  assertSnowballChannel(bot, i.guildId, i.channelId!);
  const r = collect(bot.ctx, i.guildId, i.user.id);
  await reply(i, collectMessage(packFor(bot.ctx, r.event), r.message, r.stats.snowballs, r.stats.nextCollectAt, effects(r.stats.upgrades).maxSnowballs));
}

/** The private reply after collecting a snowball. */
export function collectMessage(pack: SnowballPack, message: string, snowballs: number, nextCollectAt: number, max?: number) {
  const e = withImage(embed(COLORS.snow, 'Snowball collected! ❄️', message), pack.images.collect).addFields(
    field('Snowballs', max ? `${snowballs}/${max}` : String(snowballs), true),
    field('Next collect', discordTime(nextCollectAt, 'R'), true),
  );
  return { embeds: [e], components: [row(throwButton())] };
}

/** The big headline on every throw, so a hit or a miss is clear at a glance. */
export const HIT_HEADING = '## 🎯 HIT!';
export const MISS_HEADING = '## 💨 Miss…';

/** The public throw result. */
export function throwMessage(hit: boolean, message: string, image: string | undefined, throwerName: string, left: number, targetMention: string, warmUntil: number, coins = 0) {
  const text = `${hit ? HIT_HEADING : MISS_HEADING}\n${message}${coins ? `\n**+${coins} ${COIN}** for the hit` : ''}`;
  const e = withImage(embed(hit ? COLORS.hit : COLORS.miss, undefined, text), image).addFields(
    field(`${throwerName} has`, `${left} snowball${left === 1 ? '' : 's'} left`, true),
  );
  if (hit) e.addFields(field('Warming up', `${targetMention} can collect again ${discordTime(warmUntil, 'R')}`, true));
  return { embeds: [e], components: [row(collectButton())] };
}

async function doThrow(bot: Bot, i: ChatInput | Component, target: User, member: GuildMember | null): Promise<void> {
  assertSnowballChannel(bot, i.guildId, i.channelId!);
  validateTarget(target, member, i.channel);
  const names = { thrower: memberName(bot, i.guildId, i.user.id), target: memberName(bot, i.guildId, target.id) };
  const r = throwSnowball(bot.ctx, i.guildId, i.user.id, target.id, names);
  await publicReply(i, throwMessage(r.hit, r.message, r.image, i.member?.displayName ?? i.user.displayName, r.thrower.snowballs, names.target, r.target.warmUntil, r.coins), r.hit ? [target.id] : []);
}

async function statsCmd(bot: Bot, i: ChatInput): Promise<void> {
  const target = i.options.getUser('member') ?? i.user;
  const { event, stats: s } = stats(bot.ctx, i.guildId, target.id, i.options.getString('season'));
  const readyAt = collectReadyAt(s);
  const now = bot.ctx.now();
  const availability =
    event.state !== 'active' ? `Not available (${event.state})` : readyAt <= now ? 'Ready now' : `${discordTime(readyAt, 'R')}${s.warmUntil > now ? ' (warming up)' : ''}`;
  const e = embed(COLORS.snow, `❄️ Snowball stats: ${target.displayName}`, `Event: **${event.name}** (\`${event.id}\`)`).addFields(
    field('Hits', String(s.hits), true),
    field('Misses', String(s.misses), true),
    field('KOs received', String(s.kosReceived), true),
    field('Snowballs available', String(s.snowballs), true),
    field('Total collected', String(s.collected), true),
    field('Collect', availability, true),
    field(`Coins ${COIN}`, String(s.coins), true),
    field('Upgrades', UPGRADE_KEYS.map((k) => `${UPGRADES[k].emoji} ${s.upgrades[k]}/${UPGRADES[k].maxLevel}`).join(' · '), true),
  );
  await reply(i, { embeds: [e] });
}

export function leaderboardView(bot: Bot, guildId: string, eventId: string | null, page: number) {
  const { event, page: p } = leaderboard(bot.ctx, guildId, eventId, page);
  const lines = p.items.map((r) => `**${rankLabel(r.rank)}** ${memberName(bot, guildId, r.row.userId)} · ${r.row.hits} hit${r.row.hits === 1 ? '' : 's'}`);
  const e = embed(COLORS.snow, `🏆 Snowball leaderboard: ${event.name}`, lines.join('\n') || 'No hits yet. Be the first!');
  return { embeds: [e], components: p.pages > 1 ? [pager(p, (n) => cid('sb', 'lb', event.id, n))] : [] };
}

async function participation(bot: Bot, i: ChatInput, join: boolean): Promise<void> {
  const wasIn = !isSnowballOptedOut(bot.ctx, i.guildId, i.user.id);
  setSnowballParticipation(bot.ctx, i.guildId, i.user.id, join);
  if (wasIn === join) {
    await reply(i, join ? "You're already playing snowball fights. Nothing changed. Use `/collect` to make a snowball! ❄️" : "You'd already left snowball fights. Nothing changed. Use `/snowball join` to play again.");
    return;
  }
  await reply(
    i,
    join
      ? "**Snowball fights: left → playing.** You're back in! Use `/collect` to make a snowball. ❄️"
      : "**Snowball fights: playing → left.** Nobody can throw at you and you can't throw. Your stats are saved. Use `/snowball join` to come back.",
  );
}

/** Every snowball message with the current branding, for staff previews. */
export function snowballPreview(bot: Bot, guildId: string, userMention: string, botMention: string) {
  const ev = getCurrentOrLatestEvent(bot.ctx, guildId, 'snowball');
  const pack = ev ? packFor(bot.ctx, ev) : getPack(bot.ctx, guildId, 'snowball');
  const vars = { thrower: userMention, target: botMention, when: discordTime(bot.ctx.now() + WARMUP_MS, 'R'), count: 3, s: 's' };
  return [
    withImage(embed(COLORS.snow, 'Snowball collected! ❄️', fill(pack.collect, vars)), pack.images.collect),
    withImage(embed(COLORS.hit, undefined, `${HIT_HEADING}\n${fill(pack.hit[0]!, vars)}`), pack.images.hit),
    withImage(embed(COLORS.miss, undefined, `${MISS_HEADING}\n${fill(pack.miss[0]!, vars)}`), pack.images.miss),
    embed(COLORS.snow, 'Warming up', fill(pack.warmup, vars)),
  ];
}

/** Staff: coins per hit, and whether the shop is open. */
export async function shopSettingsAction(bot: Bot, i: ChatInput): Promise<void> {
  const next = { coinsPerHit: i.options.getInteger('coins', true)!, enabled: i.options.getBoolean('open', true)! };
  const before = getShopSettings(bot.ctx, i.guildId);
  setShopSettings(bot.ctx, i.guildId, next, i.user.id);
  const lines = [];
  if (before.coinsPerHit !== next.coinsPerHit) lines.push(`**Coins per hit:** ${before.coinsPerHit} → ${next.coinsPerHit}`);
  if (before.enabled !== next.enabled) lines.push(`**Shop:** ${before.enabled ? 'open' : 'closed'} → ${next.enabled ? 'open' : 'closed'}`);
  await reply(i, lines.length ? `**What changed**\n${lines.join('\n')}` : 'Nothing changed.');
}

/** Shows a before/after preview of a snowball stat correction with Confirm/Cancel. */
export async function askStatsFix(bot: Bot, i: ChatInput, eventId: string, member: User, statField: CorrectionField, value: number, reason: string): Promise<void> {
  const plan = planCorrection(bot.ctx, i.guildId, eventId, member.id, statField, value);
  const fmt = (s: CorrectionPlan['before']) =>
    `hits ${s.hits} · misses ${s.misses} · KOs received ${s.kosReceived} · collected ${s.collected} · available ${s.snowballs}`;
  await askConfirm(
    bot,
    i,
    'snowball.correct',
    { plan, reason },
    embed(COLORS.warn, `Change ${member.displayName}'s snowball stats?`, `Season \`${plan.eventId}\``).addFields(
      field('Before', fmt(plan.before)),
      field('After', fmt(plan.after)),
      field('Reason', reason),
    ),
  );
}

/** The upgrade shop: each upgrade's level, what it does now and next, and a Buy button. */
export function shopView(bot: Bot, guildId: string, userId: string, note?: string) {
  const ev = requireActiveEvent(bot.ctx, guildId, 'snowball');
  const p = getPlayer(bot.ctx, guildId, ev.id, userId);
  const coins = p?.coins ?? 0;
  const ups = p?.upgrades ?? { pockets: 0, shovel: 0, aim: 0, mittens: 0 };
  const shop = getShopSettings(bot.ctx, guildId);
  const e = embed(COLORS.snow, '🛒 Upgrade Shop', `${note ? `${note}\n\n` : ''}You have **${coins} ${COIN}**. Every hit earns **${shop.coinsPerHit} ${COIN}**. Upgrades last until this season ends.`);
  const buttons = UPGRADE_KEYS.map((k) => {
    const d = UPGRADES[k];
    const lvl = ups[k];
    const maxed = lvl >= d.maxLevel;
    const cost = upgradeCost(k, lvl);
    e.addFields(
      field(
        `${d.emoji} ${d.name} (Lv ${lvl}/${d.maxLevel})`,
        [d.blurb, `Now: ${d.describe(d.value(lvl))}`, maxed ? '**Maxed out!**' : `Next: ${d.describe(d.value(lvl + 1))} for **${cost} ${COIN}**`].join('\n'),
      ),
    );
    return button(cid('sbup', k), maxed ? `${d.name}: max` : `${d.name} · ${cost}`, maxed || coins < cost ? ButtonStyle.Secondary : ButtonStyle.Success, d.emoji, maxed || coins < cost);
  });
  return { embeds: [e], components: [row(...buttons)] };
}

async function upgradeCmd(bot: Bot, i: ChatInput | Component): Promise<void> {
  if (!getShopSettings(bot.ctx, i.guildId).enabled) throw new UserError('The upgrade shop is closed right now.');
  await reply(i, shopView(bot, i.guildId, i.user.id));
}

export const snowballHandlers: HandlerSet = {
  chat: {
    collect: (bot, i) => doCollect(bot, i),
    throw: (bot, i) => doThrow(bot, i, i.options.getUser('target', true), i.options.getMember('target')),
    stats: statsCmd,
    'snowball join': (bot, i) => participation(bot, i, true),
    'snowball leave': (bot, i) => participation(bot, i, false),
    upgrade: upgradeCmd,
  },
  components: {
    // Buy button in the shop: `sbup|<upgrade>`.
    sbup: async (bot, i, [key]) => {
      if (!i.isButton()) return;
      if (!getShopSettings(bot.ctx, i.guildId).enabled) throw new UserError('The upgrade shop is closed right now.');
      if (isSnowballOptedOut(bot.ctx, i.guildId, i.user.id)) throw new UserError("You've opted out of snowball fights. Use `/snowball join` to play again.");
      const ev = requireActiveEvent(bot.ctx, i.guildId, 'snowball');
      const d = UPGRADES[key as UpgradeKey];
      const r = buyUpgrade(bot.ctx, i.guildId, ev.id, i.user.id, key as UpgradeKey);
      await i.update(shopView(bot, i.guildId, i.user.id, `✅ Bought **${d.emoji} ${d.name} Lv ${r.level}** for ${r.cost} ${COIN}: now ${d.describe(d.value(r.level))}.`));
    },
    sb: async (bot, i, [action, ...rest]) => {
      if (action === 'collect') return doCollect(bot, i);
      if (action === 'throw') {
        if (isSnowballOptedOut(bot.ctx, i.guildId, i.user.id)) {
          throw new UserError("You've opted out of snowball fights. Use `/snowball join` to play again.");
        }
        return reply(i, {
          content: 'Who do you want to throw at?',
          components: [row(new UserSelectMenuBuilder().setCustomId(cid('sb', 'target')).setPlaceholder('Pick a target').setMaxValues(1))],
        });
      }
      if (action === 'target' && i.isUserSelectMenu()) {
        const user = i.users.first()!;
        return doThrow(bot, i, user, await i.guild.members.fetch(user.id).catch(() => null));
      }
      if (action === 'lb' && i.isButton()) {
        const [eventId, page] = rest;
        return void (await (i as Button).update(leaderboardView(bot, i.guildId, eventId!, Number(page))));
      }
    },
  },
  confirms: {
    'snowball.correct': {
      level: 'admin',
      run: async (bot, i, { plan, reason }: { plan: CorrectionPlan; reason: string }) => {
        applyCorrection(bot.ctx, i.guildId, plan, reason, i.user.id);
        const after = getPlayer(bot.ctx, i.guildId, plan.eventId, plan.userId)!;
        return `Saved. <@${plan.userId}>'s snowball stats are now: hits ${after.hits} · misses ${after.misses} · KOs received ${after.kosReceived} · collected ${after.collected} · available ${after.snowballs}.`;
      },
    },
  },
};
