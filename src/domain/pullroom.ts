import { audit } from './audit.js';
import { tx, type Ctx } from './context.js';
import { UserError } from './errors.js';

// Pullroom: staff pull a member into a private room. Meanwhile every other
// channel they could see is hidden with a personal override; what their own
// override said before is saved, so the end puts back exactly that.

export interface PullSettings {
  enabled: boolean;
  categoryId: string | null;
  logChannelId: string | null;
  /** Members who may pull, besides admins. */
  modUserIds: string[];
  /** Roles whose members may pull. */
  modRoleIds: string[];
}

export function getPullSettings(ctx: Ctx, guildId: string): PullSettings {
  const r = ctx.db.prepare('SELECT * FROM pull_settings WHERE guild_id = ?').get(guildId) as Record<string, any> | undefined;
  return {
    enabled: !!r?.enabled,
    categoryId: r?.category_id ?? null,
    logChannelId: r?.log_channel_id ?? null,
    modUserIds: r ? JSON.parse(r.mod_user_ids_json) : [],
    modRoleIds: r ? JSON.parse(r.mod_role_ids_json) : [],
  };
}

export function updatePullSettings(ctx: Ctx, guildId: string, patch: Partial<PullSettings>, actorId: string): PullSettings {
  return tx(ctx, () => {
    const before = getPullSettings(ctx, guildId);
    const next = { ...before, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) } as PullSettings;
    ctx.db
      .prepare(
        `INSERT INTO pull_settings (guild_id, enabled, category_id, log_channel_id, mod_user_ids_json, mod_role_ids_json) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (guild_id) DO UPDATE SET enabled = excluded.enabled, category_id = excluded.category_id, log_channel_id = excluded.log_channel_id,
           mod_user_ids_json = excluded.mod_user_ids_json, mod_role_ids_json = excluded.mod_role_ids_json`,
      )
      .run(guildId, next.enabled ? 1 : 0, next.categoryId, next.logChannelId, JSON.stringify(next.modUserIds), JSON.stringify(next.modRoleIds));
    audit(ctx, { guildId, actorId, action: 'pullroom.settings', before, after: next });
    return next;
  });
}

/** True when the member is a configured pull moderator (admins are checked by the caller). */
export function isPullModerator(s: PullSettings, userId: string, roleIds: Iterable<string>): boolean {
  if (s.modUserIds.includes(userId)) return true;
  for (const r of roleIds) if (s.modRoleIds.includes(r)) return true;
  return false;
}

export interface Pull {
  id: number;
  userId: string;
  roomId: string | null;
  actorId: string;
  reason: string | null;
  state: 'active' | 'ended';
  startedAt: number;
  endedAt: number | null;
}

function pullFromRow(r: Record<string, any>): Pull {
  return { id: r.id, userId: r.user_id, roomId: r.room_id, actorId: r.actor_id, reason: r.reason, state: r.state, startedAt: r.started_at, endedAt: r.ended_at };
}

export function activePulls(ctx: Ctx, guildId: string): Pull[] {
  return (ctx.db.prepare("SELECT * FROM pull_rooms WHERE guild_id = ? AND state = 'active' ORDER BY id").all(guildId) as Record<string, any>[]).map(pullFromRow);
}

export function activePullFor(ctx: Ctx, guildId: string, userId: string): Pull | null {
  const r = ctx.db.prepare("SELECT * FROM pull_rooms WHERE guild_id = ? AND user_id = ? AND state = 'active'").get(guildId, userId);
  return r ? pullFromRow(r as Record<string, any>) : null;
}

export function activePullByRoom(ctx: Ctx, guildId: string, roomId: string): Pull | null {
  const r = ctx.db.prepare("SELECT * FROM pull_rooms WHERE guild_id = ? AND room_id = ? AND state = 'active'").get(guildId, roomId);
  return r ? pullFromRow(r as Record<string, any>) : null;
}

export function getPull(ctx: Ctx, id: number): Pull | null {
  const r = ctx.db.prepare('SELECT * FROM pull_rooms WHERE id = ?').get(id);
  return r ? pullFromRow(r as Record<string, any>) : null;
}

/** Records a new pull before anything changes in Discord, so a crash mid-way can still be undone. */
export function startPull(ctx: Ctx, guildId: string, userId: string, actorId: string, reason: string | null): Pull {
  return tx(ctx, () => {
    if (activePullFor(ctx, guildId, userId)) throw new UserError('That member is already in a pull room.');
    const info = ctx.db
      .prepare('INSERT INTO pull_rooms (guild_id, user_id, actor_id, reason, started_at) VALUES (?, ?, ?, ?, ?)')
      .run(guildId, userId, actorId, reason, ctx.now());
    audit(ctx, { guildId, actorId, action: 'pullroom.pull', targetId: userId, reason });
    return getPull(ctx, info.lastInsertRowid)!;
  });
}

export function setPullRoom(ctx: Ctx, pullId: number, roomId: string): void {
  ctx.db.prepare('UPDATE pull_rooms SET room_id = ? WHERE id = ?').run(roomId, pullId);
}

/** Saves the member's View Channel override on a channel, before the bot hides it. The first saved value wins. */
export function saveOriginal(ctx: Ctx, pullId: number, channelId: string, original: 'allow' | 'none'): void {
  ctx.db.prepare('INSERT OR IGNORE INTO pull_overrides (pull_id, channel_id, original) VALUES (?, ?, ?)').run(pullId, channelId, original);
}

export function savedOverrides(ctx: Ctx, pullId: number): { channelId: string; original: 'allow' | 'none' }[] {
  return (ctx.db.prepare('SELECT channel_id, original FROM pull_overrides WHERE pull_id = ?').all(pullId) as { channel_id: string; original: 'allow' | 'none' }[]).map((r) => ({
    channelId: r.channel_id,
    original: r.original,
  }));
}

export type EndHow = 'command' | 'room-deleted' | 'member-left';

/** Marks a pull as ended. Returns false if something else already ended it, so only one caller restores. */
export function claimEnd(ctx: Ctx, guildId: string, pullId: number, how: EndHow, actorId: string): boolean {
  return tx(ctx, () => {
    const changed = ctx.db
      .prepare("UPDATE pull_rooms SET state = 'ended', ended_at = ?, ended_by = ?, end_reason = ? WHERE id = ? AND guild_id = ? AND state = 'active'")
      .run(ctx.now(), actorId, how, pullId, guildId).changes;
    if (changed) {
      const p = getPull(ctx, pullId)!;
      audit(ctx, { guildId, actorId, action: 'pullroom.end', targetId: p.userId, after: { how } });
    }
    return changed > 0;
  });
}
