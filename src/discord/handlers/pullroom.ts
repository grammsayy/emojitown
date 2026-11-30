import { AttachmentBuilder, ChannelType, OverwriteType, PermissionFlagsBits, type Guild, type GuildBasedChannel, type GuildMember, type Message } from 'discord.js';
import { getChannel } from '../../domain/config.js';
import { UserError } from '../../domain/errors.js';
import {
  activePullByRoom,
  activePullFor,
  activePulls,
  claimEnd,
  getPullSettings,
  isPullModerator,
  saveOriginal,
  savedOverrides,
  setPullRoom,
  startPull,
  updatePullSettings,
  type EndHow,
  type Pull,
} from '../../domain/pullroom.js';
import { SYSTEM_ACTOR } from '../../domain/lifecycle.js';
import { reply, type ChatInput, type HandlerSet } from '../interaction.js';
import type { Panel } from '../panels.js';
import { fetchTextChannel, isAdmin, memberName, type Bot } from '../runtime.js';
import { COLORS, embed, field, truncate } from '../ui.js';

// Pullroom: `/pullroom pull` moves a member into a private room with staff.
// Every other channel they can see is hidden with a personal override; the
// end restores only View Channel, exactly as it was, and reports anything
// that changed in between.

const VIEW = PermissionFlagsBits.ViewChannel;
const REASON = 'emojitown pullroom';

type Overwrites = {
  cache: Map<string, { allow: { has(p: bigint): boolean; bitfield: bigint }; deny: { has(p: bigint): boolean; bitfield: bigint } }>;
  edit(id: string, perms: Record<string, boolean | null>, opts?: { reason?: string; type?: OverwriteType }): Promise<unknown>;
  delete(id: string, reason?: string): Promise<unknown>;
};
type Hideable = GuildBasedChannel & { permissionOverwrites: Overwrites };

const hideable = (c: GuildBasedChannel): c is Hideable => 'permissionOverwrites' in c && !c.isThread();

/** May this member pull people? Admins always may; otherwise the users and roles in Pullroom settings. */
export function canPull(bot: Bot, member: GuildMember): boolean {
  return isAdmin(member) || isPullModerator(getPullSettings(bot.ctx, member.guild.id), member.id, member.roles.cache.keys());
}

function assertCanPull(bot: Bot, member: GuildMember): void {
  if (!canPull(bot, member)) throw new UserError('Only Pullroom moderators can do that. Admins choose them in `/pullroom admin` → **Moderators**.');
}

/** The member's own View Channel override on a channel: allowed, denied or not set. */
function viewOverride(ch: Hideable, userId: string): 'allow' | 'deny' | 'none' {
  const ov = ch.permissionOverwrites.cache.get(userId);
  if (ov?.allow.has(VIEW)) return 'allow';
  if (ov?.deny.has(VIEW)) return 'deny';
  return 'none';
}

/** Hides one channel from the pulled member, saving what their override said first. */
async function hide(bot: Bot, pull: Pull, ch: Hideable, member: GuildMember): Promise<boolean> {
  if (ch.id === pull.roomId) return false;
  const perms = 'permissionsFor' in ch ? ch.permissionsFor(member) : null;
  if (!perms?.has(VIEW)) return false;
  const before = viewOverride(ch, member.id);
  if (before === 'deny') return false;
  saveOriginal(bot.ctx, pull.id, ch.id, before);
  await ch.permissionOverwrites.edit(member.id, { ViewChannel: false }, { reason: REASON, type: OverwriteType.Member });
  return true;
}

async function pullMember(bot: Bot, i: ChatInput, target: GuildMember, reason: string | null): Promise<string> {
  const guild = i.guild;
  const s = getPullSettings(bot.ctx, guild.id);
  if (!s.enabled) throw new UserError('Pullroom is turned off. An admin can turn it on in `/pullroom admin` → **Settings**.');
  const category = s.categoryId ? guild.channels.cache.get(s.categoryId) : null;
  if (!category || category.type !== ChannelType.GuildCategory) throw new UserError('Pick a category for pull rooms first: `/pullroom admin` → **Settings**.');
  if (target.user.bot) throw new UserError("Bots can't be pulled.");
  if (target.id === i.user.id) throw new UserError("You can't pull yourself.");
  if (target.id === guild.ownerId || target.permissions.has(PermissionFlagsBits.Administrator)) {
    throw new UserError(`${memberName(bot, guild.id, target.id)} is an administrator, so channel overrides can't hide anything from them.`);
  }
  const pull = startPull(bot.ctx, guild.id, target.id, i.user.id, reason);
  const me = guild.members.me!;
  const allowTalk = [VIEW, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AttachFiles];
  const room = await guild.channels.create({
    name: `pull-${target.user.username}`.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 90),
    type: ChannelType.GuildText,
    parent: category.id,
    reason: REASON,
    permissionOverwrites: [
      { id: guild.id, deny: [VIEW] },
      { id: me.id, allow: [...allowTalk, PermissionFlagsBits.ManageChannels], type: OverwriteType.Member },
      { id: target.id, allow: allowTalk, type: OverwriteType.Member },
      ...s.modRoleIds.filter((r) => guild.roles.cache.has(r)).map((id) => ({ id, allow: allowTalk, type: OverwriteType.Role })),
      ...[...new Set([...s.modUserIds, i.user.id])].filter((u) => u !== target.id).map((id) => ({ id, allow: allowTalk, type: OverwriteType.Member })),
    ],
  });
  setPullRoom(bot.ctx, pull.id, room.id);
  const withRoom = { ...pull, roomId: room.id };
  let hidden = 0;
  const failed: string[] = [];
  for (const ch of guild.channels.cache.values()) {
    if (!hideable(ch) || ch.id === category.id) continue;
    try {
      if (await hide(bot, withRoom, ch, target)) hidden++;
    } catch (err) {
      failed.push(`<#${ch.id}>`);
      console.warn(`[${guild.id}] pullroom could not hide ${ch.id}`, err);
    }
  }
  await room.send({
    content: `<@${target.id}>, the staff would like to talk with you here.${reason ? `\n**Reason:** ${reason}` : ''}\nOther channels are hidden until this is over.`,
    allowedMentions: { users: [target.id] },
  });
  await log(bot, guild, {
    embeds: [
      embed(COLORS.staff, '🚪 Member pulled', `${memberName(bot, guild.id, target.id)} was pulled into <#${room.id}> by ${memberName(bot, guild.id, i.user.id)}.`).addFields(
        field('Reason', reason ?? '—'),
        field('Channels hidden', String(hidden), true),
        ...(failed.length ? [field("Couldn't hide", truncate(failed.join(' '), 1024))] : []),
      ),
    ],
  });
  return `🚪 ${memberName(bot, guild.id, target.id)} is in <#${room.id}>. ${hidden} channel${hidden === 1 ? '' : 's'} hidden from them${failed.length ? `, ${failed.length} couldn't be hidden (see the log)` : ''}. End it with \`/pullroom end\` in that room.`;
}

async function log(bot: Bot, guild: Guild, payload: { embeds: ReturnType<typeof embed>[]; files?: AttachmentBuilder[] }): Promise<void> {
  const s = getPullSettings(bot.ctx, guild.id);
  const channel = await fetchTextChannel(guild, s.logChannelId ?? getChannel(bot.ctx, guild.id, 'logs'));
  await channel?.send({ ...payload, allowedMentions: { parse: [] } }).catch((err) => console.warn(`[${guild.id}] pullroom log failed`, err));
}

/** The room's messages, oldest first, as text. */
async function transcript(room: Hideable & { messages: { fetch(o: { limit: number; before?: string }): Promise<Map<string, Message>> } }): Promise<string> {
  const all: Message[] = [];
  let before: string | undefined;
  for (let page = 0; page < 20; page++) {
    const batch = [...(await room.messages.fetch({ limit: 100, before })).values()];
    if (!batch.length) break;
    all.push(...batch);
    before = batch[batch.length - 1]!.id;
    if (batch.length < 100) break;
  }
  return all
    .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
    .map((m) => {
      const files = [...m.attachments.values()].map((a) => ` [file: ${a.url}]`).join('');
      return `[${new Date(m.createdTimestamp).toISOString().replace('T', ' ').slice(0, 19)}] ${m.author?.tag ?? m.author?.username ?? 'unknown'}: ${m.content}${files}`;
    })
    .join('\n');
}

export interface EndReport {
  restored: number;
  conflicts: string[];
  missing: string[];
}

/** Puts back the member's View Channel overrides. Other permissions on those overrides are left as they are now. */
async function restore(bot: Bot, guild: Guild, pull: Pull): Promise<EndReport> {
  const out: EndReport = { restored: 0, conflicts: [], missing: [] };
  for (const o of savedOverrides(bot.ctx, pull.id)) {
    const ch = (guild.channels.cache.get(o.channelId) ?? (await guild.channels.fetch(o.channelId).catch(() => null))) as GuildBasedChannel | null;
    if (!ch || !hideable(ch)) {
      out.missing.push(`${o.channelId} (channel deleted)`);
      continue;
    }
    if (viewOverride(ch, pull.userId) !== 'deny') {
      out.conflicts.push(`#${ch.name}: someone changed this member's override during the pull, so it was left as it is`);
      continue;
    }
    try {
      await ch.permissionOverwrites.edit(pull.userId, { ViewChannel: o.original === 'allow' ? true : null }, { reason: REASON, type: OverwriteType.Member });
      const left = ch.permissionOverwrites.cache.get(pull.userId);
      if (left && left.allow.bitfield === 0n && left.deny.bitfield === 0n) await ch.permissionOverwrites.delete(pull.userId, REASON);
      out.restored++;
    } catch (err) {
      out.missing.push(`#${ch.name} (${(err as Error).message})`);
    }
  }
  return out;
}

const HOW: Record<EndHow, string> = {
  command: 'ended by staff',
  'room-deleted': 'the room was deleted',
  'member-left': 'the member left the server',
};

/**
 * Ends a pull: saves a transcript (if the room still exists), restores access,
 * deletes the room and logs everything. Safe if two paths race; only one ends it.
 */
export async function endPull(bot: Bot, guild: Guild, pull: Pull, how: EndHow, actorId: string): Promise<EndReport | null> {
  if (!claimEnd(bot.ctx, guild.id, pull.id, how, actorId)) return null;
  const room = pull.roomId ? ((guild.channels.cache.get(pull.roomId) ?? (await guild.channels.fetch(pull.roomId).catch(() => null))) as GuildBasedChannel | null) : null;
  const files: AttachmentBuilder[] = [];
  if (room && hideable(room) && 'messages' in room) {
    try {
      const text = await transcript(room as never);
      files.push(new AttachmentBuilder(Buffer.from(text || '(no messages)', 'utf8'), { name: `pullroom-${pull.userId}-${pull.id}.txt` }));
    } catch (err) {
      console.warn(`[${guild.id}] pullroom transcript failed`, err);
    }
  }
  const report = await restore(bot, guild, pull);
  if (room) await room.delete(REASON).catch((err: unknown) => console.warn(`[${guild.id}] could not delete pull room`, err));
  const notes = [...report.conflicts];
  const e = embed(COLORS.staff, '🚪 Pull ended', `${memberName(bot, guild.id, pull.userId)}: ${HOW[how]}${actorId !== SYSTEM_ACTOR ? ` (${memberName(bot, guild.id, actorId)})` : ''}.`).addFields(
    field('Access restored', `${report.restored} channel${report.restored === 1 ? '' : 's'}`, true),
    field('Reason for the pull', pull.reason ?? '—', true),
  );
  if (report.missing.length) e.addFields(field("Couldn't restore access", truncate(report.missing.join('\n'), 1024)));
  if (notes.length) {
    const text = notes.join('\n');
    if (text.length > 900) files.push(new AttachmentBuilder(Buffer.from(text, 'utf8'), { name: `pullroom-${pull.id}-conflicts.txt` }));
    e.addFields(field('Conflicts', text.length > 900 ? `${notes.length} conflicts, see the attached file.` : text));
  }
  await log(bot, guild, { embeds: [e], files });
  return report;
}

/** Catches pulls whose room was deleted or whose member left, including while the bot was offline. */
export async function reconcilePulls(bot: Bot, guild: Guild): Promise<void> {
  for (const p of activePulls(bot.ctx, guild.id)) {
    if (!p.roomId) continue; // still being set up
    const room = guild.channels.cache.get(p.roomId) ?? (await guild.channels.fetch(p.roomId).catch(() => null));
    if (!room) {
      await endPull(bot, guild, p, 'room-deleted', SYSTEM_ACTOR);
      continue;
    }
    const member = guild.members.cache.get(p.userId) ?? (await guild.members.fetch(p.userId).catch((err: { code?: number }) => (err?.code === 10007 ? null : undefined)));
    if (member === null) await endPull(bot, guild, p, 'member-left', SYSTEM_ACTOR);
  }
}

/** A channel created during a pull is hidden from pulled members too. */
export async function hideNewChannel(bot: Bot, channel: GuildBasedChannel): Promise<void> {
  if (!hideable(channel)) return;
  for (const p of activePulls(bot.ctx, channel.guild.id)) {
    if (!p.roomId || channel.id === p.roomId) continue;
    const member = channel.guild.members.cache.get(p.userId);
    if (member) await hide(bot, p, channel, member).catch(() => undefined);
  }
}

export const pullroomPanel: Panel = {
  name: 'pullroom',
  intro: (bot, guild) => {
    const s = getPullSettings(bot.ctx, guild.id);
    const active = activePulls(bot.ctx, guild.id);
    return embed(COLORS.staff, '🚪 Pullroom', s.enabled ? '▶️ On' : '⏹️ Off').addFields(
      field('Category for rooms', s.categoryId ? `<#${s.categoryId}>` : '❌ not set', true),
      field('Log channel', s.logChannelId ? `<#${s.logChannelId}>` : 'the staff log channel', true),
      field('Moderators', [...s.modRoleIds.map((r) => `<@&${r}>`), ...s.modUserIds.map((u) => memberName(bot, guild.id, u))].join(', ') || 'admins only'),
      field('Active pulls', active.map((p) => `${memberName(bot, guild.id, p.userId)} in <#${p.roomId}>`).join('\n') || 'none'),
    );
  },
  actions: [
    {
      id: 'settings',
      label: 'Settings',
      description: 'Turn Pullroom on or off, the category for rooms, and the log channel',
      emoji: '⚙️',
      level: 'admin',
      fields: (bot, guild) => {
        const s = getPullSettings(bot.ctx, guild.id);
        return [
          { kind: 'select', id: 'enabled', label: 'Pullroom on?', required: true, options: [{ label: 'On', value: 'yes', default: s.enabled }, { label: 'Off', value: 'no', default: !s.enabled }] as never },
          { kind: 'channel', id: 'category', label: 'Category for pull rooms', required: true, types: [ChannelType.GuildCategory], value: s.categoryId ? [s.categoryId] : [] },
          { kind: 'channel', id: 'log', label: 'Log channel (optional)', description: 'Transcripts and reports. Empty: the staff log channel', types: [ChannelType.GuildText], value: s.logChannelId ? [s.logChannelId] : [] },
        ];
      },
      run: async (bot, i) => {
        const category = i.options.getChannel('category', true) as { id: string; type?: ChannelType };
        if (category.type !== undefined && category.type !== ChannelType.GuildCategory) throw new UserError('Pick a category, not a channel.');
        const log = i.options.getChannel('log') as { id: string } | null;
        updatePullSettings(bot.ctx, i.guildId, { enabled: !!i.options.getBoolean('enabled', true), categoryId: category.id, logChannelId: log?.id ?? null }, i.user.id);
        await reply(i, { embeds: [(await pullroomPanel.intro(bot, i.guild, i.member)).setTitle('🚪 Pullroom saved')] });
      },
    },
    {
      id: 'moderators',
      label: 'Moderators',
      description: 'Who may pull members: any roles and any members. Admins always can',
      emoji: '🛡️',
      level: 'admin',
      fields: (bot, guild) => {
        const s = getPullSettings(bot.ctx, guild.id);
        return [
          { kind: 'role', id: 'roles', label: 'Moderator roles', multi: true, value: s.modRoleIds },
          { kind: 'user', id: 'users', label: 'Moderator members', multi: true, value: s.modUserIds },
        ];
      },
      run: async (bot, i) => {
        const o = i.options as unknown as { getIds(n: string): string[] | null };
        const roles = (o.getIds('roles') ?? []).filter((r) => r !== i.guildId);
        updatePullSettings(bot.ctx, i.guildId, { modRoleIds: roles, modUserIds: o.getIds('users') ?? [] }, i.user.id);
        await reply(i, { embeds: [(await pullroomPanel.intro(bot, i.guild, i.member)).setTitle('🚪 Moderators saved')] });
      },
    },
  ],
};

export const pullroomHandlers: HandlerSet = {
  chat: {
    'pullroom pull': async (bot, i) => {
      assertCanPull(bot, i.member);
      const user = i.options.getUser('member', true);
      const target = await i.guild.members.fetch(user.id).catch(() => null);
      if (!target) throw new UserError("That person isn't in the server.");
      await i.deferReply({ flags: 64 });
      await reply(i, await pullMember(bot, i, target, i.options.getString('reason')));
    },
    'pullroom end': async (bot, i) => {
      assertCanPull(bot, i.member);
      const user = i.options.getUser('member');
      const pull = user ? activePullFor(bot.ctx, i.guildId, user.id) : activePullByRoom(bot.ctx, i.guildId, i.channelId);
      if (!pull) throw new UserError(user ? `${memberName(bot, i.guildId, user.id)} isn't in a pull room.` : 'Run this inside a pull room, or pick the member.');
      await i.deferReply({ flags: 64 }).catch(() => undefined);
      const r = await endPull(bot, i.guild, pull, 'command', i.user.id);
      // The room may be gone now (when ended inside it), so replying can fail; the log has the report.
      await reply(i, r ? `✅ Pull ended. Access restored to ${r.restored} channel${r.restored === 1 ? '' : 's'}${r.conflicts.length || r.missing.length ? '; see the log for problems' : ''}.` : 'That pull was already ended.').catch(() => undefined);
    },
  },
};
