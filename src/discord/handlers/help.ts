import { getConfig } from '../../domain/config.js';
import { currencyFor, currencyTitle } from '../../domain/currency.js';
import { COLLECT_COOLDOWN_MS, WARMUP_MS } from '../../domain/snowball.js';
import { formatSeconds } from '../../util/time.js';
import { reply, type HandlerSet } from '../interaction.js';
import { isAdmin, isModerator } from '../runtime.js';
import { COLORS, embed, field } from '../ui.js';
import { townleHelp } from './townle.js';
import { xpHelp } from './xp.js';

/** Staff commands, shown in /help only to people who can use them. */
const ADMIN_HELP = [
  '`/admin server` Timezone, staff roles, log channel, support link, and the setup checklist',
  '`/admin game` also: set up, start, end and announce each game; Halloween visitors, items and rewards; Advent doors; content files; export',
  '`/admin player` also: give or take XP, undo a game reward, correct snowball stats',
  '`/xp-admin settings` also: XP amounts, levels, level/multiplier/no-XP roles, leaderboards, rank cards, Import XP · `/xp-admin give`',
  '`/pullroom admin` Pullroom on/off, category, log channel, moderators',
  '`/insights settings` Insights on/off, weekly report, channels left out, privacy requests',
].join('\n');
const STAFF_HELP = [
  '`/admin game` Pick a game: pause or resume it, preview any message, and that game\'s tools (e.g. send a visitor away, repost a door)',
  "`/admin player` A member's history; give, remove or wipe their items; clear a snowball warm-up; exclude or include",
  '`/xp-admin settings` Start or end an XP booster',
  '`/pullroom pull` · `/pullroom end` Pull a member into a private room (Pullroom moderators)',
  '`/insights` Server statistics: overview, peak hours, members, content, channels, growth, games',
  'Menus only list what you may do. Pick an action and fill in the form.',
].join('\n');

export const helpHandlers: HandlerSet = {
  chat: {
    help: async (bot, i) => {
      const game = i.options.getString('game');
      const cfg = getConfig(bot.ctx, i.guildId);
      const cur = currencyFor(bot.ctx, i.guildId);
      const hw = currencyFor(bot.ctx, i.guildId, 'halloween');
      const adv = currencyFor(bot.ctx, i.guildId, 'advent');
      const support = field('Need help?', cfg.supportDestination ? `Ask in ${cfg.supportDestination}.` : 'Ask the event staff.');
      if (game === 'snowball') {
        return reply(i, {
          embeds: [
            embed(COLORS.snow, '❄️ Snowball Fights').addFields(
              field('/collect', `Make a snowball. You can collect every ${COLLECT_COOLDOWN_MS / 1000} seconds and carry 5 at first.`),
              field('/throw', 'Spend one snowball on someone. Half of all throws hit (more with Aim Training), and everyone sees the result.'),
              field('Getting hit', `You can't collect for ${WARMUP_MS / 1000} seconds, but you can still throw snowballs you already have.`),
              field('/stats · /leaderboard', 'Your hits, misses and snowballs. The leaderboard ranks by hits.'),
              field('/upgrade', 'Every hit earns 🪙 coins (misses don\'t). Spend them on Bigger Pockets, a Snow Shovel, Aim Training and Warm Mittens. Upgrades last for the season.'),
              field('/snowball leave · /snowball join', "Don't want to play? Leave, and nobody can throw at you. Your stats are kept."),
              support,
            ),
          ],
        });
      }
      if (game === 'halloween') {
        return reply(i, {
          embeds: [
            embed(COLORS.halloween, '🎃 Trick or Treat').addFields(
              field('Visitors', `Keep chatting and visitors drop by every ${formatSeconds(cfg.hwSpawnMinS)}–${formatSeconds(cfg.hwSpawnMaxS)}. Each asks for a **Trick** or a **Treat**.`),
              field('Answering', 'Press the button (or `/trick` / `/treat`). The first right answer wins. A wrong answer uses up your try for that visitor.'),
              field('Classes', `Visitors are Common, Uncommon, Rare or Legendary. Rarer visitors show up less often and give bonus ${hw.name}.`),
              field('Items', 'Each win gives you that visitor\'s collectible. Duplicates don\'t raise your score.'),
              field(currencyTitle(hw), `${cfg.candyPerHalloweenWin} ${hw.name} per win, up to ${cfg.candyHalloweenDailyLimit} a day.`),
              field('Champion', 'Whoever owns the most different items holds the Champion role. Ties keep the current Champion.'),
              field('/inventory · /leaderboard', 'See your collection (with Missing items and Visitors buttons) and the standings.'),
              support,
            ),
          ],
        });
      }
      if (game === 'townle') return reply(i, { embeds: [townleHelp(bot, i.guildId).addFields(support)] });
      if (game === 'advent') {
        return reply(i, {
          embeds: [
            embed(COLORS.advent, '🎄 Advent Calendar').addFields(
              field('Doors', `A new door opens every day at ${cfg.adventUnlockTime} (${cfg.timezone}).`),
              field('/advent', `Opens today's door. Add \`day:\` to open an earlier one. Each door gives its ${adv.name} once.`),
              field(
                'Missed a day?',
                cfg.adventPolicy === 'catch-up' ? 'Earlier doors can still be claimed until the calendar ends.' : 'Each door can only be claimed on its own day.',
              ),
              support,
            ),
          ],
        });
      }
      if (game === 'xp' || game === 'candy') return reply(i, { embeds: [xpHelp(bot, i.guildId).addFields(support)] });
      if (game === 'candy') {
        return reply(i, {
          embeds: [
            embed(COLORS.candy, `${cur.emoji} ${currencyTitle(cur)}`).addFields(
              field('Earning', 'Win Halloween visitors, open Advent doors, and take part in staff events.'),
              field('/candy · /leaderboard game:Candy', 'Your balance and history, and the standings.'),
              field('Good to know', `Your balance carries over between seasons. ${currencyTitle(cur)} has no shop, trading or cash value.`),
              support,
            ),
          ],
        });
      }
      const staffFields = [
        ...(isModerator(bot, i.member) ? [field('🧰 Event staff commands', STAFF_HELP)] : []),
        ...(isAdmin(i.member) ? [field('🛠️ Admin commands (only admins see this)', ADMIN_HELP)] : []),
      ];
      return reply(i, {
        embeds: [
          embed(COLORS.brand, '✨ emojitown games', 'Use `/help game:` for details on one game.').addFields(
            field('❄️ Snowball Fights', '`/collect` · `/throw` · `/upgrade` · `/stats` · `/snowball leave|join`'),
            field('🎃 Trick or Treat', '`/trick` · `/treat` · `/inventory`'),
            field('🎄 Advent Calendar', '`/advent`'),
            field('⭐ XP and levels', '`/xp rank` · `/xp leaderboard` · `/xp boost` · `/xp privacy` · `/xp ping`'),
            field('🏙️ Townle', '`/townle play` · `/townle guess` · `/townle stats` (while it runs)'),
            field('For everything', "`/leaderboard` · `/events` (what's running) · `/mydata` (what the bot records about you)"),
            support,
            ...staffFields,
          ),
        ],
      });
    },
  },
};
