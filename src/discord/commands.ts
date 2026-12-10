import {
  InteractionContextType,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type SlashCommandStringOption,
} from 'discord.js';
import type { Level } from './runtime.js';

const GAMES = [
  { name: 'Halloween (Trick or Treat)', value: 'halloween' },
  { name: 'Snowball Fights', value: 'snowball' },
  { name: 'Advent Calendar', value: 'advent' },
];
/** Games with an /admin menu and a /help page. Townle runs every day, so it isn't a seasonal game. */
const ALL_GAMES = [...GAMES, { name: 'Townle (daily emoji puzzle)', value: 'townle' }];

const CLASS_CHOICES = [
  { name: 'Common', value: 'common' },
  { name: 'Uncommon', value: 'uncommon' },
  { name: 'Rare', value: 'rare' },
  { name: 'Legendary', value: 'legendary' },
];

const seasonOpt = (o: SlashCommandStringOption) =>
  o.setName('season').setDescription('A past season (defaults to the current one)').setAutocomplete(true);

function command(name: string, description: string) {
  return new SlashCommandBuilder().setName(name).setDescription(description).setContexts(InteractionContextType.Guild);
}

// ── Member commands ──────────────────────────────────────────────────
// Game commands are only registered in a server while that game is live
// (see commandsFor); shared commands are always there.

const snowballCommands = [
  command('collect', 'Snowball Fights: make a snowball'),
  command('throw', 'Snowball Fights: throw a snowball at someone').addUserOption((o) =>
    o.setName('target').setDescription('Who to throw at').setRequired(true),
  ),
  command('stats', 'Snowball Fights: hits, misses and snowballs')
    .addUserOption((o) => o.setName('member').setDescription('Whose stats (default: you)'))
    .addStringOption(seasonOpt),
  command('upgrade', 'Snowball Fights: spend coins from hits on upgrades'),
  command('snowball', 'Snowball Fights: join or leave')
    .addSubcommand((s) => s.setName('join').setDescription('Play snowball fights (you are in by default)'))
    .addSubcommand((s) => s.setName('leave').setDescription("Stop playing: nobody can throw at you and you can't throw")),
];

const halloweenCommands = [
  command('trick', 'Halloween: answer the visitor in this channel with a Trick'),
  command('treat', 'Halloween: answer the visitor in this channel with a Treat'),
  command('inventory', 'Halloween: your collected items')
    .addUserOption((o) => o.setName('member').setDescription('Whose collection (default: you)'))
    .addStringOption((o) =>
      o
        .setName('rarity')
        .setDescription('Only show one rarity')
        .addChoices(...CLASS_CHOICES),
    )
    .addStringOption(seasonOpt),
];

const adventCommands = [
  command('advent', "Advent Calendar: open today's door, or pick a day").addIntegerOption((o) =>
    o.setName('day').setDescription('Door number (default: today)').setMinValue(1).setMaxValue(31),
  ),
];

const townleCommand = command('townle', 'Townle: the daily emoji puzzle')
  .addSubcommand((s) => s.setName('play').setDescription("Today's puzzle (only you see your game)"))
  .addSubcommand((s) =>
    s
      .setName('guess')
      .setDescription("Guess today's answer")
      .addStringOption((o) => o.setName('answer').setDescription('Your guess (pick a suggestion or type anything)').setRequired(true).setAutocomplete(true).setMaxLength(100)),
  )
  .addSubcommand((s) => s.setName('stats').setDescription('Your Townle stats and streak'));

const BOARD_CHOICES = [
  { name: 'All time', value: 'lifetime' },
  { name: 'This week', value: 'weekly' },
  { name: 'This month', value: 'monthly' },
  { name: 'Voice', value: 'voice' },
  { name: 'Game wins', value: 'game' },
  { name: 'Reactions', value: 'reaction' },
  { name: 'GIFs', value: 'gif' },
  { name: 'Most improved this week', value: 'improved' },
];

/** XP for members only. Staff tools are in /xp-admin, so Discord's Integrations page can hide them separately. */
const xpCommand = command('xp', 'XP and levels: your rank, leaderboards, boosters')
  .addSubcommand((s) =>
    s
      .setName('rank')
      .setDescription('Your rank card (or someone else\'s)')
      .addUserOption((o) => o.setName('member').setDescription('Whose card (default: you)'))
      .addStringOption((o) => o.setName('theme').setDescription('Switch your cards to light or dark').addChoices({ name: 'Dark', value: 'dark' }, { name: 'Light', value: 'light' })),
  )
  .addSubcommand((s) =>
    s
      .setName('leaderboard')
      .setDescription('XP standings')
      .addStringOption((o) => o.setName('type').setDescription('Which leaderboard (default: all time)').addChoices(...BOARD_CHOICES))
      .addIntegerOption((o) => o.setName('page').setDescription('Page').setMinValue(1)),
  )
  .addSubcommand((s) => s.setName('boost').setDescription('XP boosters running now, and your multiplier'))
  .addSubcommand((s) =>
    s
      .setName('ping')
      .setDescription('Turn pings from level-up messages on or off')
      .addStringOption((o) => o.setName('state').setDescription('On or off').setRequired(true).addChoices({ name: 'Off (show my name instead)', value: 'off' }, { name: 'On', value: 'on' })),
  )
  .addSubcommand((s) =>
    s
      .setName('privacy')
      .setDescription('Show or hide yourself on XP leaderboards')
      .addStringOption((o) => o.setName('leaderboard').setDescription('Hide or show').setRequired(true).addChoices({ name: 'Hide me', value: 'hide' }, { name: 'Show me', value: 'show' })),
  )
;

/** XP staff tools. Hidden from members; give staff access in Server Settings → Integrations. */
const xpAdminCommand = command('xp-admin', 'Staff: XP settings, roles, boosters and giving XP')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .addSubcommand((s) => s.setName('settings').setDescription('XP settings, level/multiplier/no-XP roles, boosters, leaderboards, rank cards, import'))
  .addSubcommand((s) =>
    s
      .setName('give')
      .setDescription('Give or take XP (admins)')
      .addUserOption((o) => o.setName('member').setDescription('Who').setRequired(true))
      .addIntegerOption((o) => o.setName('amount').setDescription('XP to give; negative takes it away').setRequired(true).setMinValue(-1_000_000).setMaxValue(1_000_000))
      .addStringOption((o) => o.setName('reason').setDescription('Saved in the staff log').setRequired(true).setMaxLength(300)),
  );

/**
 * Pullroom is a moderation tool: hidden from members, visible by default to
 * anyone with Timeout Members. Give other mod roles access in Integrations.
 * The bot also checks its own list of Pullroom moderators.
 */
const pullroomCommand = command('pullroom', 'Staff: pull a member into a private room')
  .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
  .addSubcommand((s) =>
    s
      .setName('pull')
      .setDescription('Pull a member into a private room; other channels are hidden from them meanwhile')
      .addUserOption((o) => o.setName('member').setDescription('Who to pull').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Why (shown to them and saved in the log)').setMaxLength(300)),
  )
  .addSubcommand((s) =>
    s
      .setName('end')
      .setDescription('End a pull: saves a transcript, gives back access and deletes the room')
      .addUserOption((o) => o.setName('member').setDescription('Whose pull (default: the room you are in)')),
  )
  .addSubcommand((s) => s.setName('admin').setDescription('Pullroom settings: on/off, category, log channel, moderators'));

const DAYS_OPTION = [
  { name: 'Last 7 days', value: 7 },
  { name: 'Last 30 days', value: 30 },
  { name: 'Last 90 days', value: 90 },
];

/** Server analytics for staff. Hidden from members; give staff access in Integrations. */
const insightsCommand = command('insights', 'Staff: server analytics: peak hours, active members, what sparks engagement')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .addSubcommand((s) => s.setName('overview').setDescription('The headline numbers, trends and suggestions').addIntegerOption((o) => o.setName('days').setDescription('Period (default 30 days)').addChoices(...DAYS_OPTION)))
  .addSubcommand((s) =>
    s
      .setName('peak')
      .setDescription('When the server is busiest, and the best times to post')
      .addIntegerOption((o) => o.setName('days').setDescription('Period (default 30 days)').addChoices(...DAYS_OPTION))
      .addStringOption((o) =>
        o
          .setName('measure')
          .setDescription('What to count (default messages)')
          .addChoices({ name: 'Messages', value: 'messages' }, { name: 'Members chatting', value: 'members' }, { name: 'Voice minutes', value: 'voice' }),
      ),
  )
  .addSubcommand((s) =>
    s
      .setName('members')
      .setDescription('The most active members')
      .addIntegerOption((o) => o.setName('days').setDescription('Period (default 30 days)').addChoices(...DAYS_OPTION))
      .addStringOption((o) =>
        o
          .setName('sort')
          .setDescription('Rank by (default messages)')
          .addChoices(
            { name: 'Messages', value: 'messages' },
            { name: 'Voice time', value: 'voice' },
            { name: 'Reactions received', value: 'reactions-received' },
            { name: 'Replies received', value: 'replies-received' },
            { name: 'Reactions given', value: 'reactions-given' },
          ),
      ),
  )
  .addSubcommand((s) =>
    s
      .setName('content')
      .setDescription('Which kinds of posts get the most replies and reactions')
      .addIntegerOption((o) => o.setName('days').setDescription('Period (default 30 days)').addChoices(...DAYS_OPTION))
      .addChannelOption((o) => o.setName('channel').setDescription('Only this channel (default: all)')),
  )
  .addSubcommand((s) => s.setName('channels').setDescription('Busiest and quietest channels, with trends').addIntegerOption((o) => o.setName('days').setDescription('Period (default 30 days)').addChoices(...DAYS_OPTION)))
  .addSubcommand((s) => s.setName('growth').setDescription('Joins, leaves, newcomers who stick around, invites').addIntegerOption((o) => o.setName('days').setDescription('Period (default 30 days)').addChoices(...DAYS_OPTION)))
  .addSubcommand((s) => s.setName('games').setDescription('How many people play each game').addIntegerOption((o) => o.setName('days').setDescription('Period (default 30 days)').addChoices(...DAYS_OPTION)))
  .addSubcommand((s) => s.setName('report').setDescription('Post the weekly report now'))
  .addSubcommand((s) => s.setName('settings').setDescription('Insights settings: on/off, weekly report, channels, privacy requests'));

/** Members' own data controls (Insights). */
const mydataCommand = command('mydata', 'See or control what the bot records about you')
  .addSubcommand((s) => s.setName('view').setDescription('What the bot has recorded about you'))
  .addSubcommand((s) => s.setName('opt-out').setDescription("Don't show me by name in staff statistics"))
  .addSubcommand((s) => s.setName('opt-in').setDescription('Count me by name in staff statistics again'))
  .addSubcommand((s) => s.setName('delete').setDescription('Delete everything the statistics hold about me'));

const sharedCommands = [
  mydataCommand,
  xpCommand,
  command('leaderboard', 'Standings for a game or for candy')
    .addStringOption((o) =>
      o
        .setName('game')
        .setDescription('Which leaderboard (default: the game running now)')
        .addChoices(...GAMES.filter((g) => g.value !== 'advent'), { name: 'XP', value: 'xp' }),
    )
    .addStringOption(seasonOpt)
    .addIntegerOption((o) => o.setName('page').setDescription('Page').setMinValue(1)),
  command('events', "What's running, when, and where"),
  command('help', 'How the emojitown games work').addStringOption((o) =>
    o
      .setName('game')
      .setDescription('Pick a game for details')
      .addChoices(...ALL_GAMES, { name: 'XP and levels', value: 'xp' }),
  ),
];

// Staff tools are menus (see panels.ts) behind one command, /admin, for event
// staff and admins. Picking an action opens a form with the details. Each menu
// only lists what the person may do.

/** Every staff tool is one command with three parts. Each opens a menu that only lists what the person may do. */
const adminCommand = command('admin', 'Staff tools: server settings, each game, and member help')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .addSubcommand((s) => s.setName('server').setDescription('Server settings and setup checklist, and the name for candy'))
  .addSubcommand((s) =>
    s
      .setName('game')
      .setDescription('Set up and run one game: start, pause, end, preview, announce, content…')
      .addStringOption((o) => o.setName('game').setDescription('Which game').setRequired(true).addChoices(...ALL_GAMES)),
  )
  .addSubcommand((s) => s.setName('player').setDescription("Help or correct one member: items, candy, history, access"));

export const ADMIN_COMMANDS: string[] = [];
export const STAFF_COMMANDS = ['admin', 'xp-admin', 'insights'];

const staffCommands = [adminCommand, xpAdminCommand, pullroomCommand, insightsCommand];

export const GAME_COMMANDS: Record<'snowball' | 'halloween' | 'advent', SlashCommandBuilder[]> = {
  snowball: snowballCommands as SlashCommandBuilder[],
  halloween: halloweenCommands as SlashCommandBuilder[],
  advent: adventCommands as SlashCommandBuilder[],
};

/** Every command the bot handles. */
export const commands = [...snowballCommands, ...halloweenCommands, ...adventCommands, townleCommand, ...sharedCommands, ...staffCommands];

/**
 * The commands to register in one server: shared and staff commands always,
 * plus each live game's commands, and /townle while Townle is on. Members never see commands for games that
 * aren't running.
 */
export function commandsFor(liveGames: Iterable<'snowball' | 'halloween' | 'advent'>, townle = false) {
  const live = new Set(liveGames);
  return [
    ...(['halloween', 'snowball', 'advent'] as const).flatMap((g) => (live.has(g) ? GAME_COMMANDS[g] : [])),
    ...(townle ? [townleCommand] : []),
    ...sharedCommands,
    ...staffCommands,
  ];
}

/**
 * Required level for a command key (`command` or `command sub`). Discord hides
 * staff commands from members by default; this is the bot's own check, which
 * also holds if a server changes those defaults.
 */
/** Subcommands that need more than their command does. */
const SUB_LEVELS: Record<string, Level> = { 'pullroom admin': 'admin', 'xp-admin give': 'admin' };

export function levelFor(key: string): Level {
  if (SUB_LEVELS[key]) return SUB_LEVELS[key];
  const top = key.split(' ')[0]!;
  if (ADMIN_COMMANDS.includes(top)) return 'admin';
  if (STAFF_COMMANDS.includes(top)) return 'moderator';
  return 'member';
}
