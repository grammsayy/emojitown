import { ApplicationCommandOptionType, PermissionFlagsBits, type APIApplicationCommandOption, type RESTPostAPIChatInputApplicationCommandsJSONBody } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { commands, levelFor } from '../src/discord/commands.js';
import { adventHandlers } from '../src/discord/handlers/advent.js';
import { candyHandlers } from '../src/discord/handlers/candy.js';
import { halloweenHandlers } from '../src/discord/handlers/halloween.js';
import { helpHandlers } from '../src/discord/handlers/help.js';
import { seasonHandlers } from '../src/discord/handlers/season.js';
import { snowballHandlers } from '../src/discord/handlers/snowball.js';
import { manageHandlers } from '../src/discord/handlers/manage.js';
import { visitorHandlers } from '../src/discord/handlers/visitors.js';
import { panelHandlers } from '../src/discord/panels.js';
import { townleHandlers } from '../src/discord/handlers/townle.js';
import { pullroomHandlers } from '../src/discord/handlers/pullroom.js';
import { xpHandlers } from '../src/discord/handlers/xp.js';
import { insightsHandlers } from '../src/discord/handlers/insights.js';

function keys(cmd: RESTPostAPIChatInputApplicationCommandsJSONBody): string[] {
  const subs = (cmd.options ?? []).filter(
    (o) => o.type === ApplicationCommandOptionType.Subcommand || o.type === ApplicationCommandOptionType.SubcommandGroup,
  );
  if (subs.length === 0) return [cmd.name];
  return subs.flatMap((s) =>
    s.type === ApplicationCommandOptionType.SubcommandGroup
      ? (s.options ?? []).map((x: APIApplicationCommandOption) => `${cmd.name} ${s.name} ${x.name}`)
      : [`${cmd.name} ${s.name}`],
  );
}

describe('slash commands', () => {
  const json = commands.map((c) => c.toJSON());
  const commandKeys = json.flatMap(keys);
  const handlerKeys = [snowballHandlers, halloweenHandlers, adventHandlers, candyHandlers, seasonHandlers, helpHandlers, manageHandlers, visitorHandlers, panelHandlers, townleHandlers, pullroomHandlers, xpHandlers, insightsHandlers].flatMap((h) => Object.keys(h.chat ?? {}));

  it('build, pass discord.js validation and fit Discord\'s 8000-character limit', () => {
    // Discord counts names, descriptions and choice names/values across the whole command tree.
    const size = (o: any): number =>
      (o.name?.length ?? 0) +
      (o.description?.length ?? 0) +
      (o.choices ?? []).reduce((n: number, c: any) => n + c.name.length + String(c.value).length, 0) +
      (o.options ?? []).reduce((n: number, x: any) => n + size(x), 0);
    expect(json.length).toBeGreaterThan(10);
    for (const c of json) expect(size(c), c.name).toBeLessThanOrEqual(8000);
  });

  it('every command has exactly one handler', () => {
    expect([...handlerKeys].sort()).toEqual([...commandKeys].sort());
  });

  it('locks staff commands on Discord and leaves member commands open', () => {
    const manageGuild = PermissionFlagsBits.ManageGuild.toString();
    const expected: Record<string, string> = { admin: manageGuild, 'xp-admin': manageGuild, insights: manageGuild, pullroom: PermissionFlagsBits.ModerateMembers.toString() };
    for (const c of json) expect(c.default_member_permissions ?? null, c.name).toBe(expected[c.name] ?? null);
    // /admin is open to event staff; its menus hide admin-only actions.
    expect(levelFor('admin game')).toBe('moderator');
    expect(levelFor('admin server')).toBe('moderator');
    // Pull moderators are chosen in the bot's settings, so the handler checks them; settings need an admin.
    expect(levelFor('pullroom admin')).toBe('admin');
    expect(levelFor('xp-admin give')).toBe('admin');
    expect(levelFor('xp-admin settings')).toBe('moderator');
    expect(levelFor('xp rank')).toBe('member');
  });

  it('never mixes member and staff parts in one command (Discord permissions are per command)', () => {
    for (const c of json) {
      const parts = keys(c);
      const staffOnly = c.default_member_permissions !== undefined && c.default_member_permissions !== null;
      if (staffOnly) continue; // hidden from members as a whole
      // A command members can see must not contain anything the bot reserves for staff.
      for (const k of parts) expect(levelFor(k), `/${k} is visible to members`).toBe('member');
    }
  });

  it('keeps commands flat: no subcommand groups anywhere', () => {
    expect(commandKeys.every((k) => k.split(' ').length <= 2)).toBe(true);
  });

  it('has the simplified member command set, open to everyone', () => {
    const open = new Set(json.filter((c) => c.default_member_permissions == null).map((c) => c.name));
    const member = commandKeys.filter((k) => open.has(k.split(' ')[0]!) && levelFor(k) === 'member');
    expect([...member].sort()).toEqual(
      ['advent', 'collect', 'events', 'help', 'inventory', 'leaderboard', 'mydata delete', 'mydata opt-in', 'mydata opt-out', 'mydata view', 'snowball join', 'snowball leave', 'stats', 'throw', 'townle guess', 'townle play', 'townle stats', 'treat', 'trick', 'upgrade', 'xp boost', 'xp leaderboard', 'xp ping', 'xp privacy', 'xp rank'].sort(),
    );
  });
});
