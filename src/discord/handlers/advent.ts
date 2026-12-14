import { ButtonStyle, StringSelectMenuBuilder, TextInputBuilder, TextInputStyle, ModalBuilder, ActionRowBuilder, type EmbedBuilder } from 'discord.js';
import {
  calendar,
  doorTimes,
  editDoor,
  getDoor,
  listDoors,
  markPosted,
  openDoor,
  progress,
  requireUnlocked,
  type Door,
  type DoorState,
  type OpenResult,
} from '../../domain/advent.js';
import { getChannel, getConfig, type GuildConfig } from '../../domain/config.js';
import { amountText, currencyFor, DEFAULT_CURRENCY, type Currency } from '../../domain/currency.js';
import { consumePending, createPending, FORM_TTL_MS } from '../../domain/confirmations.js';
import { isDiscordAttachment, keepDiscordImage, resolveImage } from '../images.js';
import { UserError } from '../../domain/errors.js';
import { requireEvent, type SeasonEvent } from '../../domain/events.js';
import { reply, type Button, type ChatInput, type Component, type HandlerSet, type Modal } from '../interaction.js';
import { assertLevel, fetchTextChannel, type Bot } from '../runtime.js';
import { button, cid, COLORS, embed, field, linkButton, row, when } from '../ui.js';

const STATE_ICON: Record<DoorState, string> = { locked: '🔒', available: '🎁', claimed: '✅', expired: '⌛' };

export function policyText(policy: GuildConfig['adventPolicy'], deadline: number | null): string {
  return policy === 'catch-up'
    ? `Missed a day? Earlier doors stay claimable until ${deadline ? when(deadline) : 'the claim deadline'}. After that, their content stays readable.`
    : 'Each door can be claimed on its own day only, until local midnight. After that, its content stays readable.';
}

/** A door as members see it. Pass `bot` so a picture the bot stores is attached (see doorFiles). */
export function doorEmbed(ev: SeasonEvent, door: Door, bot?: Bot): EmbedBuilder {
  const e = embed(COLORS.advent, `🎄 Door ${door.day}: ${door.title}`, door.message);
  const img = bot ? resolveImage(bot, ev.guildId, door.imageUrl) : door.imageUrl && /^https?:/.test(door.imageUrl) ? { url: door.imageUrl } : null;
  if (img) e.setImage(img.url);
  e.setFooter({ text: `emojitown · ${ev.name}` });
  return e;
}

/** The picture file to send with a door's embed, when the bot stores it. */
export function doorFiles(bot: Bot | undefined, ev: SeasonEvent, door: Door) {
  const img = bot ? resolveImage(bot, ev.guildId, door.imageUrl) : null;
  return img?.file ? [img.file] : [];
}

function doorComponents(ev: SeasonEvent, door: Door) {
  const buttons = [];
  if (door.triviaAnswer) buttons.push(button(cid('adv', 'reveal', ev.id, door.day), 'Reveal Answer', ButtonStyle.Secondary, '💡'));
  if (door.linkUrl) buttons.push(linkButton(door.linkUrl, 'Open link'));
  buttons.push(button(cid('adv', 'cal', ev.id), 'View Calendar', ButtonStyle.Secondary, '📅'));
  return [row(...buttons)];
}

export function openResultMessage(r: OpenResult, cur: Currency = DEFAULT_CURRENCY, bot?: Bot) {
  const e = doorEmbed(r.event, r.door, bot);
  const note: Record<OpenResult['outcome'], string> = {
    claimed: r.candy > 0 ? `${cur.emoji} You received **${r.candy} ${cur.name}**!` : `✨ Door opened! This door has no ${cur.name} reward.`,
    'already-claimed': `You already opened this door${r.candy ? ` and received ${r.candy} ${cur.name}` : ''}. Enjoy it again!`,
    expired: "This door's claim window has closed, so there's no reward, but you can still enjoy it.",
    ineligible: "You're not eligible for Advent rewards right now, but you can still enjoy the door.",
  };
  e.addFields(field('Reward', note[r.outcome]));
  return { embeds: [e], components: doorComponents(r.event, r.door), files: doorFiles(bot, r.event, r.door) };
}

export function calendarView(bot: Bot, guildId: string, userId: string, eventId: string | null) {
  const cal = calendar(bot.ctx, guildId, userId, eventId);
  const prog = progress(bot.ctx, guildId, userId, cal.event.id);
  const lines = cal.days.map(
    (d) => `${STATE_ICON[d.state]} **${d.day}**${d.state === 'locked' ? ` · opens ${when(d.times.unlockAt)}` : d.title ? ` · ${d.title}` : ''}`,
  );
  const deadline = cal.days.length ? cal.days[cal.days.length - 1]!.times.claimEndsAt : null;
  const e = embed(COLORS.advent, `📅 ${cal.event.name}`, lines.join('\n'))
    .addFields(
      field('Your progress', `${prog.claimedDays.length}/${prog.doorCount} doors opened · ${amountText(currencyFor(bot.ctx, guildId, 'advent'), prog.candy)} earned`),
      field('Legend', '🎁 available · ✅ opened · ⌛ missed (still readable, no reward) · 🔒 not yet'),
      field('Missed a day?', policyText(cal.policy, deadline)),
    );
  const released = cal.days.filter((d) => d.state !== 'locked');
  const components = released.length
    ? [
        row(
          new StringSelectMenuBuilder()
            .setCustomId(cid('adv', 'pick', cal.event.id))
            .setPlaceholder('Open a door…')
            .addOptions(
              released.slice(-25).map((d) => ({
                label: `Door ${d.day}${d.title ? `: ${d.title}` : ''}`.slice(0, 100),
                value: String(d.day),
                emoji: STATE_ICON[d.state],
              })),
            ),
        ),
      ]
    : [];
  return { embeds: [e], components };
}

/** The public daily announcement. */
export function announcementMessage(ev: SeasonEvent, door: Door, claimEndsAt: number, policy: GuildConfig['adventPolicy'], cur: Currency = DEFAULT_CURRENCY) {
  const e = embed(COLORS.advent, `🎁 Door ${door.day} is open!`, `**${door.title}**\n\nPress **Open Door** or use \`/advent\` to see today's surprise${door.candy ? ` and collect **${door.candy} ${cur.name}**` : ''}.`)
    .addFields(field('Claim by', when(claimEndsAt)), field('Catch-up', policyText(policy, claimEndsAt)));
  return {
    embeds: [e],
    components: [
      row(
        button(cid('adv', 'open', ev.id, door.day), 'Open Door', ButtonStyle.Success, '🎁'),
        button(cid('adv', 'cal', ev.id), 'View Calendar', ButtonStyle.Secondary, '📅'),
      ),
    ],
  };
}

/** One post covering doors whose announcements were missed during downtime. */
export function recoveryMessage(ev: SeasonEvent, doors: Door[]) {
  const e = embed(
    COLORS.advent,
    `🎁 ${doors.length} Advent doors are open!`,
    `Catch up on the doors you might have missed:\n${doors.map((d) => `• **Door ${d.day}**: ${d.title}`).join('\n')}\n\nPress **View Calendar** to pick a door.`,
  );
  const latest = doors[doors.length - 1]!;
  return {
    embeds: [e],
    components: [
      row(
        button(cid('adv', 'open', ev.id, latest.day), `Open Door ${latest.day}`, ButtonStyle.Success, '🎁'),
        button(cid('adv', 'cal', ev.id), 'View Calendar', ButtonStyle.Secondary, '📅'),
      ),
    ],
  };
}

/** Opens the form for writing one door. */
export async function showDoorForm(bot: Bot, i: ChatInput, ev: SeasonEvent, day: number, candy: number | null, reason: string | null, imageRef: string | null = null) {
  if (ev.state === 'ended') throw new UserError('This Advent calendar has ended and its doors are frozen.');
  const cfg = getConfig(bot.ctx, i.guildId);
  if (day > cfg.adventDoorCount) throw new UserError(`The calendar has ${cfg.adventDoorCount} doors. Change that with \`/admin game:advent\` → **Set up the Advent Calendar**.`);
  const existing = getDoor(bot.ctx, i.guildId, ev.id, day);
  // Writing a door that doesn't exist yet is fine on a live calendar; changing a written one needs a reason.
  if (ev.adventPublishedAt && existing && !reason) throw new UserError('This door is already written and the calendar is live. Fill in **Reason** so the change is logged.');
  // The form stays valid for hours: writing a door can take a while.
  const token = createPending(
    bot.ctx,
    i.guildId,
    i.user.id,
    'advent.edit',
    { eventId: ev.id, day, candy: candy ?? existing?.candy ?? null, reason, imageRef },
    FORM_TTL_MS,
  );
  const input = (id: string, label: string, style: TextInputStyle, value: string | null | undefined, required: boolean, max: number) => {
    const t = new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(style).setRequired(required).setMaxLength(max);
    if (value) t.setValue(value.slice(0, max));
    return new ActionRowBuilder<TextInputBuilder>().addComponents(t);
  };
  const modal = new ModalBuilder()
    .setCustomId(cid('advedit', token))
    .setTitle(`Door ${day}: ${ev.name}`.slice(0, 45))
    .addComponents(
      input('title', 'Title', TextInputStyle.Short, existing?.title, true, 100),
      input('message', 'Message (trivia question goes here too)', TextInputStyle.Paragraph, existing?.message, true, 3500),
      input('image', imageRef ? 'Picture: uploaded ✓ (leave this as it is)' : 'Picture link (optional, or upload one)', TextInputStyle.Short, imageRef ?? existing?.imageUrl, false, 500),
      input('link', 'Link URL (optional)', TextInputStyle.Short, existing?.linkUrl, false, 500),
      input('answer', 'Trivia answer (optional, adds Reveal Answer)', TextInputStyle.Paragraph, existing?.triviaAnswer, false, 1000),
    );
  await i.showModal(modal);
}

async function editSubmit(bot: Bot, i: Component, [token]: string[]) {
  if (!i.isModalSubmit()) return;
  const m = i as Modal;
  assertLevel(bot, m.member, 'admin');
  const f = (id: string) => {
    try {
      return m.fields.getTextInputValue(id);
    } catch {
      return '';
    }
  };
  // If anything goes wrong, show what was typed so it can be pasted back instead of being lost.
  const typed = () =>
    ['title', 'message', 'image', 'link', 'answer']
      .map((k) => [k, f(k)] as const)
      .filter(([, v]) => v)
      .map(([k, v]) => `**${k}**\n\`\`\`\n${v.replace(/```/g, "'''")}\n\`\`\``)
      .join('\n');
  let payload: { eventId: string; day: number; candy: number | null; reason: string | null; imageRef?: string | null };
  try {
    payload = consumePending<typeof payload>(bot.ctx, m.guildId, m.user.id, token!).payload;
  } catch (err) {
    if (!(err instanceof UserError)) throw err;
    throw new UserError(`${err.message} Nothing was saved, but here's what you wrote so you can paste it back:\n${typed()}`.slice(0, 3900));
  }
  const before = getDoor(bot.ctx, m.guildId, payload.eventId, payload.day);
  // A Discord attachment link expires within a day, so the bot keeps its own copy.
  let image = f('image').trim() || null;
  if (image && isDiscordAttachment(image)) image = (await keepDiscordImage(bot, m.guildId, image)) ?? image;
  let door: Door;
  try {
    door = editDoor(
      bot.ctx,
      m.guildId,
      payload.eventId,
      payload.day,
      { title: f('title'), message: f('message'), imageUrl: image, linkUrl: f('link') || null, triviaAnswer: f('answer') || null, candy: payload.candy },
      m.user.id,
      payload.reason,
    );
  } catch (err) {
    if (!(err instanceof UserError)) throw err;
    throw new UserError(`${err.message}\nNothing was saved, but here's what you wrote so you can paste it back:\n${typed()}`.slice(0, 3900));
  }
  const ev = requireEvent(bot.ctx, m.guildId, payload.eventId);
  const changes: string[] = [];
  if (!before) changes.push(`**Door ${door.day}:** empty → written`);
  else {
    const cmp: [string, unknown, unknown][] = [
      ['Title', before.title, door.title],
      ['Message', before.message, door.message],
      ['Image', before.imageUrl, door.imageUrl],
      ['Link', before.linkUrl, door.linkUrl],
      ['Trivia answer', before.triviaAnswer, door.triviaAnswer],
      ['Candy', before.candy, door.candy],
    ];
    for (const [label, a, b] of cmp) {
      if (a === b) continue;
      changes.push(label === 'Message' ? '**Message:** updated' : `**${label}:** ${a ?? 'none'} → ${b ?? 'none'}`);
    }
  }
  const filled = listDoors(bot.ctx, m.guildId, ev.id).length;
  const total = getConfig(bot.ctx, m.guildId).adventDoorCount;
  await reply(m, {
    content: `${changes.length ? changes.join('\n') : `Door ${door.day}: nothing changed.`}\n**Doors written:** ${filled}/${total}. This is how members will see it:`,
    embeds: [doorEmbed(ev, door, bot)],
    files: doorFiles(bot, ev, door),
  });
}

/** A door exactly as members will see it, plus its schedule. Nothing is saved. */
export function doorPreview(bot: Bot, guildId: string, ev: SeasonEvent, day: number) {
  const door = getDoor(bot.ctx, guildId, ev.id, day);
  if (!door) throw new UserError(`Door ${day} is empty. Write it with \`/admin game:advent\` → **Write an Advent door**.`);
  const cfg = getConfig(bot.ctx, guildId);
  const t = doorTimes(ev, cfg, day);
  const e = doorEmbed(ev, door, bot).addFields(
    field('Reward', door.candy ? amountText(currencyFor(bot.ctx, guildId, 'advent'), door.candy) : `No ${currencyFor(bot.ctx, guildId, 'advent').name}`),
    field('Unlocks', when(t.unlockAt), true),
    field('Claim by', when(t.claimEndsAt), true),
  );
  if (door.triviaAnswer) e.addFields(field('Trivia answer (hidden behind Reveal Answer)', `||${door.triviaAnswer}||`));
  return { content: '**Preview** (no claim or reward saved):', embeds: [e], files: doorFiles(bot, ev, door) };
}

/** Posts (or re-posts) the announcement for an unlocked door. Existing claims are untouched. */
/** Posts a door's announcement again: in the Advent channel, or another channel if one is given. */
export async function postDoor(bot: Bot, guildId: string, ev: SeasonEvent, day: number, channelId?: string | null): Promise<string> {
  const guild = bot.client.guilds.cache.get(guildId)!;
  const channel = await fetchTextChannel(guild, channelId ?? getChannel(bot.ctx, guildId, 'advent'));
  if (!channel) throw new UserError(channelId ? `The bot can't post in <#${channelId}>. Check its permissions there.` : 'The Advent channel is missing or the bot cannot see it.');
  const { door, times } = requireUnlocked(bot.ctx, guildId, ev.id, day);
  const msg = await channel.send(announcementMessage(ev, door, times.claimEndsAt, getConfig(bot.ctx, guildId).adventPolicy, currencyFor(bot.ctx, guildId, 'advent')));
  markPosted(bot.ctx, guildId, ev.id, [day], channel.id, msg.id, false);
  return msg.url;
}

/** `/advent`: opens today's door (or the chosen day); on days without a door it shows the calendar. */
async function adventCmd(bot: Bot, i: ChatInput) {
  const day = i.options.getInteger('day');
  if (day === null) {
    const cal = calendar(bot.ctx, i.guildId, i.user.id);
    if (cal.today === null) return reply(i, { content: 'There is no door for today. Here is the calendar:', ...calendarView(bot, i.guildId, i.user.id, cal.event.id) });
    const t = cal.days[cal.today - 1]!;
    if (t.state === 'locked') {
      return reply(i, { content: `Today's door opens ${when(t.times.unlockAt)}. Here is the calendar:`, ...calendarView(bot, i.guildId, i.user.id, cal.event.id) });
    }
  }
  return reply(i, openResultMessage(openDoor(bot.ctx, i.guildId, i.user.id, day), currencyFor(bot.ctx, i.guildId, 'advent'), bot));
}

export const adventHandlers: HandlerSet = {
  chat: {
    advent: adventCmd,
  },
  components: {
    advedit: editSubmit,
    adv: async (bot, i, [action, eventId, day]) => {
      if (action === 'open') return reply(i, openResultMessage(openDoor(bot.ctx, i.guildId, i.user.id, Number(day), eventId), currencyFor(bot.ctx, i.guildId, 'advent'), bot));
      if (action === 'cal') return reply(i, calendarView(bot, i.guildId, i.user.id, eventId!));
      if (action === 'pick' && i.isStringSelectMenu()) {
        return reply(i, openResultMessage(openDoor(bot.ctx, i.guildId, i.user.id, Number(i.values[0]), eventId), currencyFor(bot.ctx, i.guildId, 'advent'), bot));
      }
      if (action === 'reveal') {
        const { door } = requireUnlocked(bot.ctx, i.guildId, eventId!, Number(day));
        return reply(i, door.triviaAnswer ? `💡 **Answer:** ${door.triviaAnswer}` : 'This door has no trivia answer.');
      }
    },
  },
};

export type { Button };
