import { ButtonStyle, ChannelType, ModalBuilder, TextInputBuilder, TextInputStyle, LabelBuilder, type EmbedBuilder, type Guild, type GuildTextBasedChannel } from 'discord.js';
import { currencyFor, amountText } from '../../domain/currency.js';
import { UserError } from '../../domain/errors.js';
import { addDays, discordTime, parseDate, parseTime } from '../../util/time.js';
import { contentDir, getPuzzle, importContent, loadContentDir, parseContentFile, type ImportReport, type Puzzle } from '../../domain/townle/content.js';
import { graphemes, isEmoji } from '../../domain/townle/normalize.js';
import {
  cluesShown,
  daySummary,
  distributionChart,
  forgetPlayer,
  getRun,
  grid,
  guess,
  markShared,
  play,
  playerStats,
  recentMetrics,
  recordInviteUses,
  resetPlayer,
  scoreText,
  shareText,
  skip,
  streakFor,
  suggestions,
  type DaySummary,
  type MoveResult,
  type Run,
  type Session,
} from '../../domain/townle/play.js';
import {
  ensureToday,
  fillSchedule,
  getDay,
  markSummaryPosted,
  setDayMessage,
  setDayThread,
  stock,
  todayNumber,
  upcoming,
  voidToday,
  type Day,
} from '../../domain/townle/schedule.js';
import {
  ATTEMPTS,
  CATEGORIES,
  CATEGORY_LABEL,
  dayStartMs,
  getSettings,
  parseFallback,
  parseInvite,
  parseRotation,
  puzzleDate,
  rotationText,
  updateSettings,
  type TownleSettings,
} from '../../domain/townle/settings.js';
import { syncGuildCommands } from '../commandSync.js';
import { askConfirm, reply, type ChatInput, type Component, type HandlerSet } from '../interaction.js';
import type { Action, Panel } from '../panels.js';
import { alertStaff, fetchTextChannel, memberName, type Bot } from '../runtime.js';
import { button, cid, COLORS, embed, field, row, truncate } from '../ui.js';
import { fetchAttachmentText } from './season.js';

// Townle: a daily emoji puzzle. Each day the bot posts the puzzle with a Play
// button and a spoiler thread; players get a private panel, guess with
// /townle guess, and can post their spoiler-free grid in the thread.

const BRAND_EMOJI_HELP = 'one Unicode emoji, like 🏙️ (custom server emoji are not allowed, so the result can be pasted anywhere)';

function categoryText(puzzle: Puzzle): string {
  return `${CATEGORY_LABEL[puzzle.category]}${puzzle.creditUserId ? ' · a fan-made puzzle' : ''}`;
}

function nextPuzzleAt(s: TownleSettings, now: number): number {
  return dayStartMs(s, addDays(puzzleDate(s, now), 1));
}

/** The clues a player may see; the rest are hidden. Never includes the answer. */
function clueLine(puzzle: Puzzle, shown: number): string {
  return puzzle.clues.map((c, i) => (i < shown ? c : '❔')).join('  ·  ');
}

function triesText(run: Run): string {
  if (!run.attempts.length) return 'No tries yet.';
  return run.attempts.map((a, n) => `${n + 1}. ${a.kind === 'skip' ? '⏭️ skipped' : `${a.correct ? '✅' : '❌'} ${truncate(a.text ?? '', 60)}`}`).join('\n');
}

const HOWTO_BUTTON = (n?: number) => button(cid('tw', 'howto', n ?? 0), 'How to play', ButtonStyle.Secondary, '❓');

/** The private game panel: the clues so far and the player's tries, or their result once finished. */
function gameView(bot: Bot, guildId: string, s: Session | MoveResult) {
  const { settings, day, puzzle, run } = s;
  const title = `${settings.emoji} ${settings.name} #${day.number}`;
  if (run.status === 'playing') {
    const e = embed(COLORS.townle, title, `Today: **${categoryText(puzzle)}**\n\n## ${clueLine(puzzle, cluesShown(run))}`)
      .addFields(field('Your tries', triesText(run)))
      .setFooter({ text: `Try ${run.attempts.length + 1} of ${ATTEMPTS} · Guess with the button or /townle guess. A wrong guess or a skip shows the next clue.` });
    return {
      embeds: [e],
      components: [
        row(
          button(cid('tw', 'guess', day.number), 'Guess', ButtonStyle.Primary, '✍️'),
          button(cid('tw', 'skip', day.number), 'Skip', ButtonStyle.Secondary, '⏭️'),
          HOWTO_BUTTON(day.number),
        ),
      ],
    };
  }
  const streak = streakFor(bot.ctx, guildId, run.userId);
  const solved = run.status === 'solved';
  const lines = [
    solved ? `You got it in **${scoreText(run)}**!` : 'Out of tries this time.',
    `The answer was **${puzzle.answer}**.`,
    `## ${clueLine(puzzle, ATTEMPTS)}`,
    `🔥 Streak: **${streak.current}** (best ${streak.best})`,
  ];
  const candy = 'candy' in s ? s.candy : 0;
  if (candy > 0) lines.push(`+${amountText(currencyFor(bot.ctx, guildId), candy)}`);
  lines.push('', 'Copy and share your result:', '```', shareText(settings, run, streak.current), '```', `Next puzzle ${discordTime(nextPuzzleAt(settings, bot.ctx.now()), 'R')}.`);
  const e = embed(solved ? COLORS.hit : COLORS.miss, `${title} · ${solved ? '🎉 Solved' : 'X/6'}`, lines.join('\n'));
  return {
    embeds: [e],
    components: [row(button(cid('tw', 'share', day.number), run.sharedAt ? 'Result posted' : 'Post my result', ButtonStyle.Success, '📣', !!run.sharedAt), HOWTO_BUTTON(day.number))],
  };
}

function howToPlay(bot: Bot, guildId: string): EmbedBuilder {
  const s = getSettings(bot.ctx, guildId);
  const cur = currencyFor(bot.ctx, guildId);
  return embed(COLORS.townle, `${s.emoji} How to play ${s.name}`).addFields(
    field('Every day', `One puzzle for everyone, new at ${s.resetTime} UTC. You start with one emoji clue and the category.`),
    field('Six tries', 'Each try is a guess or a skip. A wrong guess or a skip shows the next clue. Solve it in as few tries as you can.'),
    field('Guessing', 'Press **Guess**, or use `/townle guess` and pick from the suggestions (you can also type anything). Spelling, capitals, accents and "the" don\'t matter.'),
    field('Streaks', 'Solve on consecutive days to build your 🔥 streak. A fail or a missed day resets it.'),
    field('Sharing', 'When you finish, copy your emoji grid or press **Post my result** to post it in the spoiler thread. It never shows the answer.'),
    ...(s.candyReward ? [field('Reward', `Solving gives ${cur.emoji} ${cur.name}: 6 for 1 try, down to 1 for 6 tries.`)] : []),
    field('Commands', '`/townle play` · `/townle guess` · `/townle stats`'),
  );
}

export function townleHelp(bot: Bot, guildId: string): EmbedBuilder {
  return howToPlay(bot, guildId);
}

// ── Daily post ──────────────────────────────────────────────────────

function announcement(s: TownleSettings, day: Day, puzzle: Puzzle) {
  const e = embed(
    COLORS.townle,
    `${s.emoji} ${s.name} #${day.number}`,
    [
      `Today: **${categoryText(puzzle)}**`,
      '',
      `Six emoji clues, six tries. Press **Play**: only you see your game.`,
      'Chat about it in the thread below. Spoilers are allowed there.',
    ].join('\n'),
  );
  return { embeds: [e], components: [row(button(cid('tw', 'play'), 'Play', ButtonStyle.Primary, '▶️'))] };
}

function summaryEmbed(bot: Bot, guildId: string, s: TownleSettings, sum: DaySummary): EmbedBuilder {
  const e = embed(COLORS.townle, `${s.emoji} ${s.name} #${sum.number}: how it went`);
  if (!sum.players) e.setDescription('Nobody played this one.');
  else {
    const rate = Math.round((sum.solved / sum.players) * 100);
    e.setDescription(
      [
        `**${sum.players}** played · **${rate}%** solved${sum.average !== null ? ` · **${sum.average.toFixed(1)}** tries on average` : ''}`,
        '```',
        distributionChart(sum.distribution),
        '```',
      ].join('\n'),
    );
  }
  e.addFields(field('Answer', `||${sum.puzzle.answer}||\n||${sum.puzzle.clues.join(' ')}||`));
  if (sum.puzzle.creditUserId) e.addFields(field('Puzzle by', memberName(bot, guildId, sum.puzzle.creditUserId)));
  return e;
}

/** Alerts staff once per key per day. */
const alertedToday = new Map<string, string>();
async function alertOnce(bot: Bot, guildId: string, key: string, date: string, title: string, text: string): Promise<void> {
  const k = `${guildId}:${key}`;
  if (alertedToday.get(k) === date) return;
  alertedToday.set(k, date);
  await alertStaff(bot, guildId, title, text);
}

/** Uses of the Townle invite, if the bot can see them (needs Manage Server). */
async function inviteUses(guild: Guild, s: TownleSettings): Promise<number | null> {
  if (!s.inviteUrl) return null;
  const code = parseInvite(s.inviteUrl).code;
  try {
    const invites = await guild.invites.fetch();
    const inv = invites.find((x) => x.code === code);
    if (inv) return inv.uses ?? null;
    if (guild.vanityURLCode === code) return (await guild.fetchVanityData()).uses;
  } catch {
    // No Manage Server permission: skip counting.
  }
  return null;
}

async function createThread(bot: Bot, guild: Guild, channel: GuildTextBasedChannel, day: Day): Promise<void> {
  try {
    const msg = await channel.messages.fetch(day.messageId!);
    const thread = await msg.startThread({ name: `#${day.number} spoilers`, autoArchiveDuration: 1440 });
    setDayThread(bot.ctx, guild.id, day.number, thread.id);
  } catch (err) {
    setDayThread(bot.ctx, guild.id, day.number, '');
    console.warn(`[${guild.id}] could not create the Townle thread`, err);
    await alertStaff(
      bot,
      guild.id,
      'Townle thread not created',
      `The bot couldn't start today's spoiler thread in <#${channel.id}>. Give its role **Create Public Threads** and **Send Messages in Threads** there. Results are posted in the channel until then.`,
    );
  }
}

/** Daily work: start today's puzzle, post yesterday's summary, the puzzle and its thread. Safe to repeat. */
export async function tickTownle(bot: Bot, guild: Guild): Promise<void> {
  const s = getSettings(bot.ctx, guild.id);
  if (!s.enabled || !s.channelId) return;
  const date = puzzleDate(s, bot.ctx.now());
  const r = ensureToday(bot.ctx, guild.id);
  if (!r.day) {
    if (r.reason === 'no-puzzle') {
      await alertOnce(bot, guild.id, 'no-puzzle', date, `No ${s.name} puzzle today`, `There is no ready puzzle for today, not even in the fallback categories (${s.fallback.join(', ')}). Import content with \`/admin game:Townle\` → **Import content**.`);
    }
    return;
  }
  let day = r.day;
  if (r.created && day.fallback) {
    // Only the call that started the day sees `created`, so this alerts once.
    await alertStaff(bot, guild.id, `${s.name} used a fallback puzzle`, `Today's category had no puzzles left, so #${day.number} came from ${s.fallback.join('/')}. Add more content.`);
  }
  await stockCheck(bot, guild.id, s, date);
  const channel = await fetchTextChannel(guild, s.channelId);
  if (!channel) {
    await alertOnce(bot, guild.id, 'channel', date, `${s.name} can't post`, `The bot can't use <#${s.channelId}>. Pick a channel it can post in with \`/admin game:Townle\` → **Set up Townle**.`);
    return;
  }
  const prev = getDay(bot.ctx, guild.id, day.number - 1);
  if (prev && !prev.summaryPosted) {
    const sum = daySummary(bot.ctx, guild.id, prev.number)!;
    await channel.send({ embeds: [summaryEmbed(bot, guild.id, s, sum)], allowedMentions: { parse: [] } });
    markSummaryPosted(bot.ctx, guild.id, prev.number);
  }
  if (!day.messageId) {
    const uses = await inviteUses(guild, s);
    if (uses !== null) recordInviteUses(bot.ctx, guild.id, day.number, uses);
    const msg = await channel.send(announcement(s, day, getPuzzle(bot.ctx, guild.id, day.puzzleId)!));
    setDayMessage(bot.ctx, guild.id, day.number, channel.id, msg.id);
    day = getDay(bot.ctx, guild.id, day.number)!;
  }
  if (day.threadId === null) await createThread(bot, guild, channel, day);
}

async function stockCheck(bot: Bot, guildId: string, s: TownleSettings, date: string): Promise<void> {
  if (s.stockAlertDate === date) return;
  updateSettings(bot.ctx, guildId, { stockAlertDate: date });
  const st = stock(bot.ctx, guildId);
  const lines = [
    ...st.low.map((k) => `• **${k}**: ${st.ready[k]} unscheduled puzzle${st.ready[k] === 1 ? '' : 's'} left (want ${s.scheduleAhead})`),
    ...st.smallDictionaries.map((c) => `• **${c}** dictionary: ${st.dictionaries[c]} entries (needs ${s.minDictionary})`),
  ];
  if (lines.length) await alertStaff(bot, guildId, `${s.name} content running low`, `${lines.join('\n')}\nAdd content in content/townle and run \`/admin game:Townle\` → **Import content**.`);
}

// ── Member commands and buttons ─────────────────────────────────────

async function showGame(bot: Bot, i: ChatInput | Component, view: ReturnType<typeof gameView>, update: boolean): Promise<void> {
  if (update && (i.isButton() || (i.isModalSubmit() && i.isFromMessage()))) await i.update(view);
  else await reply(i, view);
}

async function postResult(bot: Bot, i: Component, number: number): Promise<void> {
  const s = getSettings(bot.ctx, i.guildId);
  const run = getRun(bot.ctx, i.guildId, number, i.user.id);
  if (!run || run.status === 'playing') throw new UserError('Finish the puzzle first.');
  if (run.sharedAt) throw new UserError('You already posted this result.');
  const day = getDay(bot.ctx, i.guildId, number)!;
  const target = (day.threadId ? await fetchTextChannel(i.guild, day.threadId) : null) ?? (await fetchTextChannel(i.guild, day.channelId ?? s.channelId));
  if (!target) throw new UserError("The bot can't find today's thread or channel to post in.");
  const streak = streakFor(bot.ctx, i.guildId, i.user.id).current;
  await target.send({ content: `${memberName(bot, i.guildId, i.user.id)}\n${shareText(s, run, streak, false)}`, allowedMentions: { parse: [] } });
  markShared(bot.ctx, i.guildId, number, i.user.id);
  if (todayNumber(bot.ctx, i.guildId, s) === number) await showGame(bot, i, gameView(bot, i.guildId, play(bot.ctx, i.guildId, i.user.id)), true);
  await reply(i, `Posted in <#${target.id}>.`);
}

function guessModal(number: number): ModalBuilder {
  return new ModalBuilder()
    .setCustomId(cid('tw', 'g', number))
    .setTitle('Your guess')
    .addLabelComponents(
      new LabelBuilder()
        .setLabel('Answer')
        .setDescription('Spelling, capitals and "the" don\'t matter. /townle guess has suggestions.')
        .setTextInputComponent(new TextInputBuilder().setCustomId('answer').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(100)),
    );
}

/** `/townle guess` autocomplete: the day's category dictionary, never anything about the answer. */
export function townleSuggestions(bot: Bot, guildId: string, typed: string): { name: string; value: string }[] {
  if (!getSettings(bot.ctx, guildId).enabled) return [];
  return suggestions(bot.ctx, guildId, typed).map((e) => ({ name: truncate(e, 100), value: truncate(e, 100) }));
}

// ── Staff menu: /admin game:Townle ──────────────────────────────────

function statusEmbed(bot: Bot, guildId: string): EmbedBuilder {
  const s = getSettings(bot.ctx, guildId);
  const n = todayNumber(bot.ctx, guildId, s);
  const day = n !== null ? getDay(bot.ctx, guildId, n) : null;
  const st = stock(bot.ctx, guildId);
  const state = s.enabled ? (day ? `▶️ Running · today is **#${n}**` : '▶️ On · today\'s puzzle starts on the next check') : s.launchDate ? '⏸️ Paused' : '⏹️ Not started';
  const setup = [
    `${s.channelId ? '✅' : '❌'} Channel: ${s.channelId ? `<#${s.channelId}>` : 'not set'}`,
    `✅ Name: ${s.emoji} ${s.name}`,
    `${s.inviteUrl ? '✅' : '➖'} Invite in share text: ${s.inviteUrl ?? 'none'}`,
    `✅ New puzzle at ${s.resetTime} UTC · launch ${s.launchDate ?? 'when started'}`,
  ];
  const pools = [...new Set(s.rotation)].map((k) => `${st.low.includes(k) ? '⚠️' : '✅'} ${k}: ${st.ready[k]}`);
  return embed(COLORS.townle, `${s.emoji} ${s.name}`, state).addFields(
    field('Setup', setup.join('\n')),
    field('Puzzles ready (unscheduled)', pools.join(' · ') || '—'),
    field('Dictionaries', CATEGORIES.map((c) => `${st.smallDictionaries.includes(c) ? '⚠️' : ''}${c}: ${st.dictionaries[c]}`).join(' · ')),
  );
}

function importReport(r: ImportReport, source: string): EmbedBuilder {
  const lines = [
    `From ${source}.`,
    `**${r.added.length}** added · **${r.updated.length}** updated · **${r.rejected.length}** rejected${r.locked.length ? ` · ${r.locked.length} already used (unchanged)` : ''}${r.ignored.length ? ` · ${r.ignored.length} not approved yet (skipped)` : ''}`,
  ];
  if (Object.keys(r.dictionaries).length) lines.push(`Dictionaries: ${Object.entries(r.dictionaries).map(([c, n]) => `${c} ${n}`).join(', ')}`);
  if (r.blocklist !== null) lines.push(`Blocklist: ${r.blocklist} entries`);
  const e = embed(r.rejected.length ? COLORS.warn : COLORS.hit, 'Content imported', lines.join('\n'));
  if (r.rejected.length) {
    const text = r.rejected.map((x) => `**${x.id}**: ${x.errors.join('; ')}`).join('\n');
    e.addFields(field('Rejected', truncate(text, 1024)));
  }
  if (r.warnings.length) e.addFields(field('Warnings', truncate(r.warnings.map((w) => `• ${w}`).join('\n'), 1024)));
  return e;
}

function puzzleEmbed(bot: Bot, guildId: string, p: Puzzle): EmbedBuilder {
  return embed(COLORS.townle, `Puzzle ${p.id}`).addFields(
    field('Category', p.category, true),
    field('Status', `${p.status}${p.scheduledDate ? ` (${p.scheduledDate})` : ''}`, true),
    field('Answer', `||${p.answer}||${p.aliases.length ? `\nAlso accepted: ||${p.aliases.join(', ')}||` : ''}`),
    field('Clues (hardest first)', p.clues.map((c, i) => `${i + 1}. ${c}`).join('\n')),
    field('Credit', p.creditUserId ? memberName(bot, guildId, p.creditUserId) : 'none'),
  );
}

const weekday = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' });

async function startTownle(bot: Bot, i: ChatInput): Promise<void> {
  let s = getSettings(bot.ctx, i.guildId);
  if (!s.channelId) throw new UserError('Pick a channel first: **Set up Townle**.');
  if (s.enabled) throw new UserError(`${s.name} is already running.`);
  s = updateSettings(bot.ctx, i.guildId, { enabled: true, launchDate: s.launchDate ?? puzzleDate(s, bot.ctx.now()) }, i.user.id);
  fillSchedule(bot.ctx, i.guildId);
  await tickTownle(bot, i.guild);
  await syncGuildCommands(bot, i.guild);
  const day = getDay(bot.ctx, i.guildId, todayNumber(bot.ctx, i.guildId, s) ?? 0);
  await reply(
    i,
    day
      ? `▶️ ${s.name} is on. Puzzle **#${day.number}** is posted in <#${s.channelId}>, and \`/townle\` is now available to members.`
      : `▶️ ${s.name} is on, but there's no puzzle for today yet. Run **Import content**; it posts on the next check.`,
  );
}

async function pauseTownle(bot: Bot, i: ChatInput): Promise<void> {
  const s = getSettings(bot.ctx, i.guildId);
  if (!s.enabled) throw new UserError(`${s.name} isn't running.`);
  updateSettings(bot.ctx, i.guildId, { enabled: false }, i.user.id);
  await syncGuildCommands(bot, i.guild);
  await reply(i, `⏸️ ${s.name} is paused: no daily posts, and \`/townle\` is hidden. Streaks and history are kept. Pick **Start** to turn it back on.`);
}

const A = (a: Omit<Action, 'run'> & { run: (bot: Bot, i: ChatInput) => Promise<void> }): Action => a;

export const townlePanel: Panel = {
  name: 'townle',
  intro: (bot, guild) => statusEmbed(bot, guild.id),
  actions: [
    A({
      id: 'setup',
      label: 'Set up Townle',
      description: 'Channel, name, emoji, invite link and reset time',
      emoji: '⚙️',
      level: 'admin',
      fields: (bot, guild) => {
        const s = getSettings(bot.ctx, guild.id);
        return [
          { kind: 'channel', id: 'channel', label: 'Channel for the daily puzzle', required: true, types: [ChannelType.GuildText], value: s.channelId ? [s.channelId] : [] },
          { kind: 'text', id: 'name', label: 'Game name', value: s.name, required: true, max: 30 },
          { kind: 'text', id: 'emoji', label: 'Game emoji', description: BRAND_EMOJI_HELP.slice(0, 100), value: s.emoji, required: true, max: 20 },
          { kind: 'text', id: 'invite', label: 'Invite link (optional)', description: 'Shown under shared results. Use a dedicated invite so joins can be counted', value: s.inviteUrl, max: 100, placeholder: 'discord.gg/emojitown' },
          { kind: 'text', id: 'reset', label: 'New puzzle at (UTC, HH:MM)', value: s.resetTime, required: true, max: 5 },
        ];
      },
      run: async (bot, i) => {
        const o = i.options;
        const channel = o.getChannel('channel', true) as { id: string };
        const name = o.getString('name', true)!.trim();
        const emoji = o.getString('emoji', true)!.trim();
        const g = graphemes(emoji);
        if (g.length !== 1 || !isEmoji(g[0]!)) throw new UserError(`The game emoji must be ${BRAND_EMOJI_HELP}.`);
        const inviteText = o.getString('invite');
        const invite = inviteText ? parseInvite(inviteText).url : null;
        const reset = parseTime(o.getString('reset', true)!);
        if (!reset) throw new UserError('Write the reset time as HH:MM, like 00:00.');
        const before = getSettings(bot.ctx, i.guildId);
        if (before.enabled && reset !== before.resetTime && todayNumber(bot.ctx, i.guildId, before) !== null) {
          // Changing the reset time moves the day boundary; refuse if it would skip or repeat a puzzle number.
          const after = { ...before, resetTime: reset };
          if (puzzleDate(after, bot.ctx.now()) !== puzzleDate(before, bot.ctx.now())) throw new UserError("That reset time would change today's puzzle date. Change it right after a new puzzle starts, or pause first.");
        }
        updateSettings(bot.ctx, i.guildId, { channelId: channel.id, name, emoji, inviteUrl: invite, resetTime: reset }, i.user.id);
        await reply(i, { embeds: [statusEmbed(bot, i.guildId).setTitle('Saved')] });
      },
    }),
    A({
      id: 'rotation',
      label: 'Puzzle rotation',
      description: 'Which category runs each weekday, fallbacks, launch date',
      emoji: '🗓️',
      level: 'admin',
      fields: (bot, guild) => {
        const s = getSettings(bot.ctx, guild.id);
        return [
          { kind: 'text', id: 'rotation', label: 'Weekday categories', description: `Categories: ${[...CATEGORIES, 'fan'].join(', ')}`.slice(0, 100), value: rotationText(s.rotation), required: true, long: true, max: 300 },
          { kind: 'text', id: 'fallback', label: 'Fallback categories (in order)', description: "Used when a day's category has no puzzles left", value: s.fallback.join(', '), required: true, max: 100 },
          { kind: 'number', id: 'ahead', label: 'Days to schedule ahead', value: s.scheduleAhead, min: 1, max: 60, required: true },
          { kind: 'number', id: 'min_dictionary', label: 'Smallest dictionary allowed', description: 'Staff are warned when a category has fewer possible answers', value: s.minDictionary, min: 1, max: 1000, required: true },
          { kind: 'text', id: 'launch', label: 'Launch date (puzzle #1, YYYY-MM-DD)', description: "Can't change once a puzzle has run. Empty: the day you start", value: s.launchDate, max: 10 },
        ];
      },
      run: async (bot, i) => {
        const o = i.options;
        const s = getSettings(bot.ctx, i.guildId);
        const rotation = parseRotation(o.getString('rotation', true)!, s.rotation);
        const fallback = parseFallback(o.getString('fallback', true)!);
        const launchText = o.getString('launch');
        let launchDate = s.launchDate;
        if ((launchText ?? null) !== (s.launchDate ?? null)) {
          if (bot.ctx.db.prepare('SELECT 1 FROM townle_days WHERE guild_id = ? LIMIT 1').get(i.guildId)) throw new UserError("Puzzles have already run, so the launch date (and puzzle numbers) can't change.");
          launchDate = launchText ? parseDate(launchText) : null;
          if (launchText && !launchDate) throw new UserError('Write the launch date as YYYY-MM-DD.');
        }
        updateSettings(bot.ctx, i.guildId, { rotation, fallback, scheduleAhead: o.getInteger('ahead', true)!, minDictionary: o.getInteger('min_dictionary', true)!, launchDate }, i.user.id);
        fillSchedule(bot.ctx, i.guildId);
        await reply(i, { embeds: [statusEmbed(bot, i.guildId).setTitle('Saved')] });
      },
    }),
    A({
      id: 'candy',
      label: 'Townle candy',
      description: 'Whether solving gives candy (6 for 1 try down to 1 for 6)',
      emoji: '🍬',
      level: 'admin',
      fields: (bot, guild) => [
        {
          kind: 'select',
          id: 'reward',
          label: 'Give candy for solving?',
          required: true,
          options: [
            { label: 'Yes', value: 'yes', default: getSettings(bot.ctx, guild.id).candyReward } as never,
            { label: 'No', value: 'no', default: !getSettings(bot.ctx, guild.id).candyReward } as never,
          ],
        },
      ],
      run: async (bot, i) => {
        const on = i.options.getBoolean('reward', true)!;
        updateSettings(bot.ctx, i.guildId, { candyReward: on }, i.user.id);
        await reply(i, on ? 'Solving Townle now gives candy.' : 'Solving Townle no longer gives candy.');
      },
    }),
    A({ id: 'start', label: 'Start', description: 'Turn Townle on: posts today\'s puzzle and shows /townle to members', emoji: '▶️', level: 'admin', run: startTownle }),
    A({ id: 'pause', label: 'Pause', description: 'Stop daily posts and hide /townle. Streaks are kept', emoji: '⏸️', level: 'moderator', run: pauseTownle }),
    A({
      id: 'announce',
      label: 'Announce',
      description: 'Post how-to-play instructions. Shows a preview first',
      emoji: '📣',
      level: 'moderator',
      run: async (bot, i) => {
        const s = getSettings(bot.ctx, i.guildId);
        if (!s.channelId) throw new UserError('Pick a channel first: **Set up Townle**.');
        await askConfirm(bot, i, 'townle.announce', {}, howToPlay(bot, i.guildId).setFooter({ text: `Preview: this will be posted in #${i.guild.channels.cache.get(s.channelId)?.name ?? 'the Townle channel'}` }));
      },
    }),
    A({
      id: 'preview-messages',
      label: 'Preview messages',
      description: 'See the daily post, summary and a shared result',
      emoji: '👀',
      level: 'moderator',
      run: async (bot, i) => {
        const s = getSettings(bot.ctx, i.guildId);
        const sample: Puzzle = { id: 'sample', category: 'phrase', answer: 'Piece of cake', aliases: [], clues: ['🍰', '😌', '✅', '🔪', '🎂', '🍽️'], creditUserId: null, status: 'used', scheduledDate: null };
        const day: Day = { number: 37, date: '', puzzleId: 'sample', fallback: false, voided: [], channelId: null, messageId: null, threadId: null, summaryPosted: false };
        const run: Run = { number: 37, userId: i.user.id, puzzleId: 'sample', attempts: [{ kind: 'guess', text: 'cake', correct: false }, { kind: 'skip' }, { kind: 'guess', text: 'piece of cake', correct: true }], status: 'solved', startedAt: 0, finishedAt: 0, sharedAt: null };
        const sum: DaySummary = { number: 36, puzzle: sample, players: 42, solved: 35, failed: 7, average: 3.4, distribution: [2, 6, 12, 9, 4, 2, 7] };
        await reply(i, {
          content: '**Daily post** (the bot posts yesterday\'s summary, then the new puzzle with a spoiler thread), and a **shared result**:',
          embeds: [summaryEmbed(bot, i.guildId, s, sum), announcement(s, day, sample).embeds[0]!, embed(COLORS.townle, 'Shared result', `\`\`\`\n${shareText(s, run, 12)}\n\`\`\`\nGrid: ${grid(run)} = wrong guess, skip, solved.`)],
        });
      },
    }),
    A({
      id: 'import',
      label: 'Import content',
      description: 'Load puzzles, dictionaries and the blocklist, and check them',
      emoji: '📥',
      level: 'moderator',
      fields: () => [
        {
          kind: 'select',
          id: 'source',
          label: 'Load puzzles from',
          required: true,
          options: [
            { label: 'The puzzles that come with the bot', value: 'builtin', description: 'Nothing to upload: just press Submit', default: true },
            { label: 'A file I upload below', value: 'file', description: 'A .json content file' },
          ] as never,
        },
        { kind: 'file', id: 'file', label: 'Content file (only if you picked "A file")', description: 'Some Discord apps hide this box; use the desktop app or browser to upload' },
      ],
      run: async (bot, i) => {
        const wantsFile = i.options.getString('source') === 'file';
        const file = wantsFile ? (i.options.getAttachment('file') as { url: string; name?: string } | null) : null;
        if (wantsFile && !file) throw new UserError('You picked "A file I upload" but no file came through. Attach a .json file (on the desktop app or in a browser), or pick "The puzzles that come with the bot".');
        const bundle = file ? parseContentFile(await fetchAttachmentText(file.url)) : loadContentDir();
        const report = importContent(bot.ctx, i.guildId, bundle, i.user.id);
        fillSchedule(bot.ctx, i.guildId);
        await reply(i, { embeds: [importReport(report, file ? `the file ${file.name ?? ''}`.trim() : `\`${contentDir().split(/[\\/]/).slice(-2).join('/')}\``)] });
      },
    }),
    A({
      id: 'schedule',
      label: 'Schedule',
      description: 'The coming days: categories and puzzles (answers hidden)',
      emoji: '📅',
      level: 'moderator',
      run: async (bot, i) => {
        const s = getSettings(bot.ctx, i.guildId);
        const lines = upcoming(bot.ctx, i.guildId).map((u) => {
          const head = `${u.started ? '▶️' : '▫️'} ${weekday(u.date)} ${u.date}${u.number ? ` · #${u.number}` : ''} · ${u.pool}`;
          return u.puzzle ? `${head} · \`${u.puzzle.id}\` ||${u.puzzle.answer}||` : `${head} · ⚠️ nothing yet (falls back to ${s.fallback.join('/')})`;
        });
        await reply(i, { embeds: [embed(COLORS.townle, `${s.emoji} Next ${s.scheduleAhead} days`, truncate(lines.join('\n'), 4000))] });
      },
    }),
    A({
      id: 'preview',
      label: 'Preview a puzzle',
      description: 'Show one puzzle in full, answer included',
      emoji: '🔎',
      level: 'moderator',
      fields: (bot, guild) => {
        const options = upcoming(bot.ctx, guild.id)
          .filter((u) => u.puzzle)
          .slice(0, 25)
          .map((u) => ({ label: `${u.puzzle!.id} (${u.date})`, value: u.puzzle!.id, description: u.pool }));
        return options.length
          ? [{ kind: 'select', id: 'id', label: 'Puzzle', description: 'The scheduled ones, or type any puzzle ID', required: true, options, orText: true }]
          : [{ kind: 'text', id: 'id', label: 'Puzzle ID', required: true, max: 60, placeholder: 'phr-0001' }];
      },
      run: async (bot, i) => {
        const id = i.options.getString('id', true)!.trim();
        const p = getPuzzle(bot.ctx, i.guildId, id);
        if (!p) throw new UserError(`There's no puzzle \`${id}\`. Check **Schedule**, or import content first.`);
        await reply(i, { embeds: [puzzleEmbed(bot, i.guildId, p)] });
      },
    }),
    A({
      id: 'void',
      label: "Void today's puzzle",
      description: 'Swap a broken puzzle for a fallback one. Same number, streaks safe',
      emoji: '♻️',
      level: 'moderator',
      fields: () => [{ kind: 'text', id: 'reason', label: 'Reason', description: 'Saved in the staff log', required: true, max: 300 }],
      run: async (bot, i) => {
        const n = todayNumber(bot.ctx, i.guildId);
        const day = n !== null ? getDay(bot.ctx, i.guildId, n) : null;
        if (!day) throw new UserError("Today's puzzle hasn't started, so there is nothing to void.");
        const reason = i.options.getString('reason', true)!;
        await askConfirm(
          bot,
          i,
          'townle.void',
          { reason },
          embed(COLORS.warn, `Void #${day.number}?`, `Puzzle \`${day.puzzleId}\` is replaced with the next ready ${getSettings(bot.ctx, i.guildId).fallback.join('/')} puzzle. Players who finished keep their result; everyone else gets the new puzzle. Nobody's streak breaks. A short notice is posted in the channel.`),
        );
      },
    }),
    A({
      id: 'reset-player',
      label: "Reset a player's run",
      description: "Clear one member's run for today so they can start over",
      emoji: '🔄',
      level: 'moderator',
      fields: () => [
        { kind: 'user', id: 'member', label: 'Member', required: true },
        { kind: 'text', id: 'reason', label: 'Reason', description: 'Saved in the staff log', required: true, max: 300 },
      ],
      run: async (bot, i) => {
        const user = i.options.getUser('member', true)!;
        const done = resetPlayer(bot.ctx, i.guildId, user.id, i.user.id, i.options.getString('reason', true)!);
        await reply(i, done ? `${memberName(bot, i.guildId, user.id)}'s run for today was cleared. They can play again with \`/townle play\`.` : `${memberName(bot, i.guildId, user.id)} hasn't played today.`);
      },
    }),
    A({
      id: 'forget-player',
      label: 'Forget a player',
      description: 'Delete all of a member\'s Townle data (privacy requests). Asks to confirm',
      emoji: '🗑️',
      level: 'moderator',
      fields: () => [
        { kind: 'user', id: 'member', label: 'Member', required: true },
        { kind: 'text', id: 'reason', label: 'Reason', description: 'Saved in the staff log', required: true, max: 300 },
      ],
      run: async (bot, i) => {
        const user = i.options.getUser('member', true)!;
        await askConfirm(
          bot,
          i,
          'townle.forget',
          { userId: user.id, reason: i.options.getString('reason', true) },
          embed(COLORS.warn, 'Forget this player?', `Deletes every Townle run, streak and puzzle credit for ${memberName(bot, i.guildId, user.id)}. This can't be undone. Candy they already earned stays.`),
        );
      },
    }),
    A({
      id: 'stats',
      label: 'Stats',
      description: 'Players, new players, finished runs, shares and invite uses per day',
      emoji: '📊',
      level: 'moderator',
      run: async (bot, i) => {
        const s = getSettings(bot.ctx, i.guildId);
        const rows = recentMetrics(bot.ctx, i.guildId);
        const lines = rows.map((m, k) => {
          const older = rows[k + 1];
          const joins = m.inviteUses !== null && older?.inviteUses != null ? ` · invite +${m.inviteUses - older.inviteUses}` : m.inviteUses !== null ? ` · invite ${m.inviteUses} total` : '';
          return `**#${m.number}** · ${m.players} played · ${m.newPlayers} new · ${m.finished} finished · ${m.shares} posted${joins}`;
        });
        const e = embed(COLORS.townle, `${s.emoji} ${s.name} stats`, lines.length ? lines.join('\n') : 'Nobody has played yet.');
        if (s.inviteUrl && !rows.some((r) => r.inviteUses !== null)) e.setFooter({ text: 'Invite uses need the bot to have Manage Server.' });
        const n = todayNumber(bot.ctx, i.guildId, s);
        const sum = n !== null ? daySummary(bot.ctx, i.guildId, n) : null;
        if (sum?.players) e.addFields(field(`Today (#${sum.number}) so far`, `\`\`\`\n${distributionChart(sum.distribution)}\n\`\`\``));
        await reply(i, { embeds: [e] });
      },
    }),
  ],
};

// ── Handlers ────────────────────────────────────────────────────────

export const townleHandlers: HandlerSet = {
  chat: {
    'townle play': async (bot, i) => showGame(bot, i, gameView(bot, i.guildId, play(bot.ctx, i.guildId, i.user.id)), false),
    'townle guess': async (bot, i) => {
      const m = guess(bot.ctx, i.guildId, i.user.id, i.options.getString('answer', true));
      await showGame(bot, i, gameView(bot, i.guildId, m), false);
    },
    'townle stats': async (bot, i) => {
      const s = getSettings(bot.ctx, i.guildId);
      const st = playerStats(bot.ctx, i.guildId, i.user.id);
      const rate = st.played ? Math.round((st.solved / st.played) * 100) : 0;
      const e = embed(COLORS.townle, `${s.emoji} Your ${s.name} stats`).addFields(
        field('Played', String(st.played), true),
        field('Solved', `${rate}%`, true),
        field('🔥 Streak', `${st.current} (best ${st.best})`, true),
        field('Tries', st.played ? `\`\`\`\n${distributionChart(st.distribution)}\n\`\`\`` : 'Play your first puzzle with `/townle play`.'),
      );
      await reply(i, { embeds: [e] });
    },
  },
  components: {
    tw: async (bot, i, [what, n]) => {
      const number = Number(n);
      switch (what) {
        case 'play':
          return showGame(bot, i, gameView(bot, i.guildId, play(bot.ctx, i.guildId, i.user.id)), false);
        case 'skip':
          return showGame(bot, i, gameView(bot, i.guildId, skip(bot.ctx, i.guildId, i.user.id, number)), true);
        case 'guess': {
          if (!i.isButton()) return;
          const s = play(bot.ctx, i.guildId, i.user.id);
          if (s.day.number !== number) throw new UserError(`That was an earlier puzzle. Today's is #${s.day.number}: run \`/townle play\`.`);
          if (s.run.status !== 'playing') return showGame(bot, i, gameView(bot, i.guildId, s), true);
          return void (await i.showModal(guessModal(number)));
        }
        case 'g': {
          if (!i.isModalSubmit()) return;
          const m = guess(bot.ctx, i.guildId, i.user.id, i.fields.getTextInputValue('answer'), number);
          return showGame(bot, i, gameView(bot, i.guildId, m), true);
        }
        case 'howto':
          return reply(i, { embeds: [howToPlay(bot, i.guildId)] });
        case 'share':
          return postResult(bot, i, number);
      }
    },
  },
  confirms: {
    'townle.void': {
      level: 'moderator',
      run: async (bot, i, p: { reason: string }) => {
        const r = voidToday(bot.ctx, i.guildId, i.user.id, p.reason);
        const s = getSettings(bot.ctx, i.guildId);
        const channel = await fetchTextChannel(i.guild, r.day.channelId ?? s.channelId);
        await channel
          ?.send({
            embeds: [embed(COLORS.townle, `${s.emoji} ${s.name} #${r.day.number} was replaced`, "Today's puzzle had a problem, so it's been swapped for a new one with the same number. If you already finished, your result stands. Streaks are safe either way. Press **Play** on today's post for the new puzzle.")],
          })
          .catch((err) => console.warn(`[${i.guildId}] could not post the void notice`, err));
        return `♻️ #${r.day.number} now uses \`${r.replacement.id}\` (was \`${r.old.id}\`). ${r.cleared} unfinished run${r.cleared === 1 ? ' was' : 's were'} cleared.`;
      },
    },
    'townle.forget': {
      level: 'moderator',
      run: async (bot, i, p: { userId: string; reason: string }) => {
        const n = forgetPlayer(bot.ctx, i.guildId, p.userId, i.user.id, p.reason);
        return `🗑️ Deleted ${n} Townle record${n === 1 ? '' : 's'} for ${memberName(bot, i.guildId, p.userId)}.`;
      },
    },
    'townle.announce': {
      level: 'moderator',
      run: async (bot, i) => {
        const s = getSettings(bot.ctx, i.guildId);
        const channel = await fetchTextChannel(i.guild, s.channelId);
        if (!channel) throw new UserError("The bot can't post in the Townle channel.");
        await channel.send({ embeds: [howToPlay(bot, i.guildId)] });
        return `📣 Posted in <#${channel.id}>.`;
      },
    },
  },
};
