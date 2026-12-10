import { DatabaseSync, type StatementSync } from 'node:sqlite';

/**
 * Thin wrapper over Node's built-in SQLite (`node:sqlite`). It needs no native
 * compilation, so installs work on any machine with Node 22.13+.
 */
/** The statement surface the app uses. Parameters are validated by SQLite at run time. */
export interface Statement {
  run(...params: unknown[]): { changes: number; lastInsertRowid: number };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

function wrap(stmt: StatementSync): Statement {
  return {
    run: (...params) => {
      const r = stmt.run(...(params as never[]));
      return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
    },
    get: (...params) => stmt.get(...(params as never[])),
    all: (...params) => stmt.all(...(params as never[])),
  };
}

export class DB {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, Statement>();
  private depth = 0;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
  }

  /** Prepared statements are cached by SQL text. */
  prepare(sql: string): Statement {
    let stmt = this.statements.get(sql);
    if (!stmt) {
      stmt = wrap(this.db.prepare(sql));
      this.statements.set(sql, stmt);
    }
    return stmt;
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  get inTransaction(): boolean {
    return this.depth > 0;
  }

  /** Runs `fn` inside BEGIN IMMEDIATE … COMMIT, rolling back if it throws. Not reentrant; nest via `tx()`. */
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    this.depth++;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    } finally {
      this.depth--;
    }
  }

  userVersion(): number {
    return Number((this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  }

  /** Writes a consistent copy of the database to `path` (used by tests to simulate restarts). */
  copyTo(path: string): void {
    this.db.prepare('VACUUM INTO ?').run(path);
  }

  close(): void {
    this.statements.clear();
    this.db.close();
  }
}

/**
 * Ordered schema migrations. Each entry runs once, tracked through
 * `PRAGMA user_version`. Never edit a released migration; append a new one.
 */
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE guild_config (
    guild_id TEXT PRIMARY KEY,
    timezone TEXT NOT NULL DEFAULT 'UTC',
    timezone_set INTEGER NOT NULL DEFAULT 0,
    support_destination TEXT,
    setup_saved_at INTEGER,
    hw_spawn_min_s INTEGER NOT NULL DEFAULT 600,
    hw_spawn_max_s INTEGER NOT NULL DEFAULT 1200,
    hw_encounter_s INTEGER NOT NULL DEFAULT 90,
    hw_activity_window_s INTEGER NOT NULL DEFAULT 600,
    hw_weight_common INTEGER NOT NULL DEFAULT 70,
    hw_weight_uncommon INTEGER NOT NULL DEFAULT 25,
    hw_weight_rare INTEGER NOT NULL DEFAULT 5,
    candy_per_halloween_win INTEGER NOT NULL DEFAULT 5,
    candy_halloween_daily_limit INTEGER NOT NULL DEFAULT 100,
    champion_role_id TEXT,
    champion_end_policy TEXT NOT NULL DEFAULT 'keep',
    advent_door_count INTEGER NOT NULL DEFAULT 24,
    advent_unlock_time TEXT NOT NULL DEFAULT '09:00',
    advent_announce_time TEXT NOT NULL DEFAULT '09:00',
    advent_policy TEXT NOT NULL DEFAULT 'catch-up'
  );

  CREATE TABLE staff_roles (
    guild_id TEXT NOT NULL,
    role_id TEXT NOT NULL,
    PRIMARY KEY (guild_id, role_id)
  );

  CREATE TABLE feature_channels (
    guild_id TEXT NOT NULL,
    feature TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    PRIMARY KEY (guild_id, feature, channel_id)
  );

  CREATE TABLE events (
    guild_id TEXT NOT NULL,
    id TEXT NOT NULL,
    feature TEXT NOT NULL,
    name TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'draft',
    start_local TEXT NOT NULL,
    end_local TEXT NOT NULL,
    claim_deadline_local TEXT,
    auto_activate INTEGER NOT NULL DEFAULT 0,
    content_version INTEGER,
    advent_published_at INTEGER,
    pause_reason TEXT,
    activated_at INTEGER,
    ended_at INTEGER,
    results_posted INTEGER NOT NULL DEFAULT 0,
    final_champion_id TEXT,
    champion_keep_role INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, id)
  );
  CREATE INDEX events_feature ON events (guild_id, feature, state);

  CREATE TABLE snowball_players (
    guild_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    snowballs INTEGER NOT NULL DEFAULT 0 CHECK (snowballs >= 0),
    hits INTEGER NOT NULL DEFAULT 0 CHECK (hits >= 0),
    misses INTEGER NOT NULL DEFAULT 0 CHECK (misses >= 0),
    kos_received INTEGER NOT NULL DEFAULT 0 CHECK (kos_received >= 0),
    collected INTEGER NOT NULL DEFAULT 0 CHECK (collected >= 0),
    next_collect_at INTEGER NOT NULL DEFAULT 0,
    warm_until INTEGER NOT NULL DEFAULT 0,
    hits_reached_at INTEGER,
    PRIMARY KEY (guild_id, event_id, user_id)
  );

  CREATE TABLE snowball_throws (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    thrower_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    hit INTEGER NOT NULL,
    message_index INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE member_prefs (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    snowball_opt_out INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, user_id)
  );

  CREATE TABLE exclusions (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    feature TEXT NOT NULL,
    reason TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id, feature)
  );

  CREATE TABLE departed_members (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    departed_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  );

  CREATE TABLE content_packs (
    guild_id TEXT NOT NULL,
    feature TEXT NOT NULL,
    version INTEGER NOT NULL,
    data TEXT NOT NULL,
    actor_id TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, feature, version)
  );

  CREATE TABLE hw_encounters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    message_id TEXT,
    visitor_id TEXT NOT NULL,
    request TEXT NOT NULL,
    status TEXT NOT NULL,
    opened_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    closed_at INTEGER,
    close_reason TEXT,
    winner_id TEXT,
    item_id TEXT,
    rarity TEXT,
    duplicate INTEGER,
    candy_awarded INTEGER,
    message_synced INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX hw_encounters_open ON hw_encounters (guild_id, status);

  CREATE TABLE hw_attempts (
    encounter_id INTEGER NOT NULL,
    user_id TEXT NOT NULL,
    action TEXT NOT NULL,
    correct INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (encounter_id, user_id)
  );

  CREATE TABLE hw_items (
    guild_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    first_at INTEGER NOT NULL,
    count INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (guild_id, event_id, user_id, item_id)
  );

  CREATE TABLE hw_state (
    guild_id TEXT PRIMARY KEY,
    event_id TEXT,
    next_spawn_at INTEGER
  );

  CREATE TABLE channel_activity (
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    last_human_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, channel_id)
  );

  CREATE TABLE hw_champion (
    guild_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    champion_id TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, event_id)
  );

  CREATE TABLE champion_role_state (
    guild_id TEXT PRIMARY KEY,
    holder_id TEXT,
    desired_id TEXT,
    pending INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    alerted INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE advent_doors (
    guild_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    day INTEGER NOT NULL,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    image_url TEXT,
    link_url TEXT,
    trivia_answer TEXT,
    candy INTEGER NOT NULL DEFAULT 10 CHECK (candy >= 0),
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, event_id, day)
  );

  CREATE TABLE advent_claims (
    guild_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    day INTEGER NOT NULL,
    claimed_at INTEGER NOT NULL,
    candy INTEGER NOT NULL,
    txn_id INTEGER,
    PRIMARY KEY (guild_id, event_id, user_id, day)
  );

  CREATE TABLE advent_posts (
    guild_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    day INTEGER NOT NULL,
    channel_id TEXT,
    message_id TEXT,
    recovery INTEGER NOT NULL DEFAULT 0,
    posted_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, event_id, day)
  );

  CREATE TABLE candy_balances (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
    PRIMARY KEY (guild_id, user_id)
  );

  CREATE TABLE candy_txns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    amount INTEGER NOT NULL,
    source TEXT NOT NULL,
    event_id TEXT,
    reason TEXT,
    actor_id TEXT,
    idem_key TEXT NOT NULL,
    local_day TEXT NOT NULL,
    balance_after INTEGER NOT NULL,
    reverses_id INTEGER,
    reversed_by_id INTEGER,
    created_at INTEGER NOT NULL,
    UNIQUE (guild_id, idem_key)
  );
  CREATE INDEX candy_txns_user ON candy_txns (guild_id, user_id, id);

  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    action TEXT NOT NULL,
    event_id TEXT,
    target_id TEXT,
    before_json TEXT,
    after_json TEXT,
    reason TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX audit_log_guild ON audit_log (guild_id, id);

  CREATE TABLE pending_actions (
    token TEXT PRIMARY KEY,
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
  `,
  `
  CREATE TABLE hw_classes (
    guild_id TEXT NOT NULL,
    class TEXT NOT NULL,
    weight INTEGER NOT NULL,
    bonus_candy INTEGER NOT NULL,
    PRIMARY KEY (guild_id, class)
  );

  CREATE TABLE images (
    guild_id TEXT NOT NULL,
    id TEXT NOT NULL,
    mime TEXT NOT NULL,
    data BLOB NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, id)
  );
  `,
  `
  ALTER TABLE hw_classes ADD COLUMN description TEXT;
  `,
  `
  ALTER TABLE guild_config ADD COLUMN hw_cleanup_s INTEGER NOT NULL DEFAULT 5;
  `,
  `
  -- Items that unlock a role and/or a personal channel override for whoever owns them.
  CREATE TABLE item_rewards (
    guild_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    role_id TEXT,
    channel_id TEXT,
    PRIMARY KEY (guild_id, item_id)
  );
  -- What the bot has given each member, so it only ever takes back its own grants.
  -- preexisting = the member already had it, so it is never taken away.
  CREATE TABLE reward_grants (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    target_id TEXT NOT NULL,
    preexisting INTEGER NOT NULL DEFAULT 0,
    granted_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id, kind, target_id)
  );
  -- Grants or removals Discord refused, retried later. Staff are alerted once per failure.
  CREATE TABLE reward_failures (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    target_id TEXT NOT NULL,
    error TEXT NOT NULL,
    retry_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id, kind, target_id)
  );
  `,
  `
  -- What candy is called (and its emoji) per game; 'default' is used when no game-specific name is set.
  CREATE TABLE currency_names (
    guild_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    name TEXT NOT NULL,
    emoji TEXT NOT NULL,
    PRIMARY KEY (guild_id, scope)
  );
  `,
  `
  -- Townle: the daily emoji puzzle. Settings are per server.
  CREATE TABLE townle_settings (
    guild_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    name TEXT NOT NULL DEFAULT 'Townle',
    emoji TEXT NOT NULL DEFAULT '🏙️',
    invite_url TEXT,
    channel_id TEXT,
    reset_time TEXT NOT NULL DEFAULT '00:00',
    launch_date TEXT,
    rotation_json TEXT,
    fallback_json TEXT,
    schedule_ahead INTEGER NOT NULL DEFAULT 14,
    min_dictionary INTEGER NOT NULL DEFAULT 40,
    candy_reward INTEGER NOT NULL DEFAULT 1,
    stock_alert_date TEXT
  );
  -- Puzzle content. status: ready, scheduled, used, void. Never reused once used.
  CREATE TABLE townle_puzzles (
    guild_id TEXT NOT NULL,
    id TEXT NOT NULL,
    category TEXT NOT NULL,
    answer TEXT NOT NULL,
    aliases_json TEXT NOT NULL DEFAULT '[]',
    clues_json TEXT NOT NULL,
    credit_user_id TEXT,
    status TEXT NOT NULL DEFAULT 'ready',
    scheduled_date TEXT,
    seq INTEGER NOT NULL,
    PRIMARY KEY (guild_id, id)
  );
  CREATE INDEX townle_puzzles_pool ON townle_puzzles (guild_id, status, category, seq);
  -- Possible answers per category, for autocomplete.
  CREATE TABLE townle_dictionary (
    guild_id TEXT NOT NULL,
    category TEXT NOT NULL,
    entry TEXT NOT NULL,
    PRIMARY KEY (guild_id, category, entry)
  );
  -- Emojis (and "a+b" pairs) a puzzle may not use.
  CREATE TABLE townle_blocklist (
    guild_id TEXT NOT NULL,
    entry TEXT NOT NULL,
    PRIMARY KEY (guild_id, entry)
  );
  -- One row per puzzle day once it has started. voided_json lists replaced puzzle IDs.
  CREATE TABLE townle_days (
    guild_id TEXT NOT NULL,
    number INTEGER NOT NULL,
    date TEXT NOT NULL,
    puzzle_id TEXT NOT NULL,
    fallback INTEGER NOT NULL DEFAULT 0,
    voided_json TEXT NOT NULL DEFAULT '[]',
    channel_id TEXT,
    message_id TEXT,
    thread_id TEXT,
    summary_posted INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, number)
  );
  -- One run per player per day. attempts_json: [{ "kind": "guess"|"skip", "text": "…", "correct": bool }].
  CREATE TABLE townle_runs (
    guild_id TEXT NOT NULL,
    number INTEGER NOT NULL,
    user_id TEXT NOT NULL,
    puzzle_id TEXT NOT NULL,
    attempts_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'playing',
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    shared_at INTEGER,
    PRIMARY KEY (guild_id, number, user_id)
  );
  CREATE INDEX townle_runs_user ON townle_runs (guild_id, user_id, number);
  CREATE TABLE townle_streaks (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    current INTEGER NOT NULL DEFAULT 0,
    best INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, user_id)
  );
  -- Daily growth numbers. Counts only; no member IDs.
  CREATE TABLE townle_metrics (
    guild_id TEXT NOT NULL,
    number INTEGER NOT NULL,
    players INTEGER NOT NULL DEFAULT 0,
    new_players INTEGER NOT NULL DEFAULT 0,
    finished INTEGER NOT NULL DEFAULT 0,
    shares INTEGER NOT NULL DEFAULT 0,
    invite_uses INTEGER,
    PRIMARY KEY (guild_id, number)
  );
  `,
  `
  -- Pullroom: staff pull a member into a private room; every other channel is hidden from them meanwhile.
  CREATE TABLE pull_settings (
    guild_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    category_id TEXT,
    log_channel_id TEXT,
    mod_user_ids_json TEXT NOT NULL DEFAULT '[]',
    mod_role_ids_json TEXT NOT NULL DEFAULT '[]'
  );
  CREATE TABLE pull_rooms (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    room_id TEXT,
    actor_id TEXT NOT NULL,
    reason TEXT,
    state TEXT NOT NULL DEFAULT 'active',
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    ended_by TEXT,
    end_reason TEXT
  );
  CREATE INDEX pull_rooms_active ON pull_rooms (guild_id, state);
  -- The member's own View Channel override on each channel before the pull ('allow' or 'none'), to put back afterwards.
  CREATE TABLE pull_overrides (
    pull_id INTEGER NOT NULL REFERENCES pull_rooms (id),
    channel_id TEXT NOT NULL,
    original TEXT NOT NULL,
    PRIMARY KEY (pull_id, channel_id)
  );
  `,
  `
  -- XP. Every award is an event; totals per period and source are kept alongside for fast leaderboards.
  CREATE TABLE xp_settings (
    guild_id TEXT PRIMARY KEY,
    settings_json TEXT NOT NULL
  );
  CREATE TABLE xp_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    source TEXT NOT NULL,
    base INTEGER NOT NULL,
    multiplier REAL NOT NULL DEFAULT 1,
    amount INTEGER NOT NULL,
    channel_id TEXT,
    ref TEXT,
    actor_id TEXT,
    reason TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX xp_events_ref ON xp_events (guild_id, ref) WHERE ref IS NOT NULL;
  CREATE INDEX xp_events_user ON xp_events (guild_id, user_id, source, created_at);
  -- period: 'life', 'd:<date>', 'w:<key>', 'm:<YYYY-MM>'. source: a source, or 'all'.
  CREATE TABLE xp_totals (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    period TEXT NOT NULL,
    source TEXT NOT NULL,
    amount INTEGER NOT NULL,
    PRIMARY KEY (guild_id, period, source, user_id)
  );
  -- kind: 'level' (given at a level), 'blacklist' (earns no XP), 'multiplier', 'hidden' (left off leaderboards).
  CREATE TABLE xp_roles (
    guild_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    role_id TEXT NOT NULL,
    level INTEGER,
    multiplier REAL,
    PRIMARY KEY (guild_id, kind, role_id)
  );
  -- Level roles the bot gave. preexisting = the member already had it, so it is never taken away.
  CREATE TABLE xp_role_grants (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    role_id TEXT NOT NULL,
    preexisting INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, user_id, role_id)
  );
  -- Each member's roles as last seen, so multipliers and blacklists work outside Discord events.
  CREATE TABLE xp_member_roles (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    roles_json TEXT NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  );
  -- Members whose level changed: level roles to sync and a level-up to announce.
  CREATE TABLE xp_pending (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    announce_level INTEGER,
    PRIMARY KEY (guild_id, user_id)
  );
  CREATE TABLE xp_members (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    hide_leaderboard INTEGER NOT NULL DEFAULT 0,
    theme TEXT,
    PRIMARY KEY (guild_id, user_id)
  );
  CREATE TABLE xp_boosters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    name TEXT NOT NULL,
    multiplier REAL NOT NULL,
    starts_at INTEGER NOT NULL,
    ends_at INTEGER NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT,
    sources_json TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 0,
    max_total REAL,
    created_by TEXT NOT NULL,
    reason TEXT,
    announced_start INTEGER NOT NULL DEFAULT 0,
    announced_end INTEGER NOT NULL DEFAULT 0
  );
  -- Weekly or monthly leaderboards reset early by staff.
  CREATE TABLE xp_period_resets (
    guild_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    reset_at INTEGER NOT NULL
  );
  -- Candy becomes XP: everyone's balance carries over as lifetime XP.
  INSERT INTO xp_events (guild_id, user_id, source, base, amount, ref, reason, created_at)
    SELECT guild_id, user_id, 'migration', balance, balance, 'migration:' || user_id, 'Candy balance carried over to XP', CAST(strftime('%s','now') AS INTEGER) * 1000
    FROM candy_balances WHERE balance > 0;
  INSERT INTO xp_totals (guild_id, user_id, period, source, amount)
    SELECT guild_id, user_id, 'life', 'all', balance FROM candy_balances WHERE balance > 0;
  INSERT INTO xp_totals (guild_id, user_id, period, source, amount)
    SELECT guild_id, user_id, 'life', 'migration', balance FROM candy_balances WHERE balance > 0;
  `,
  `
  -- Snowball upgrade shop: coins earned by hitting, spent on upgrades. Both are per season.
  ALTER TABLE snowball_players ADD COLUMN coins INTEGER NOT NULL DEFAULT 0 CHECK (coins >= 0);
  ALTER TABLE snowball_players ADD COLUMN coins_earned INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE snowball_players ADD COLUMN up_pockets INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE snowball_players ADD COLUMN up_shovel INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE snowball_players ADD COLUMN up_aim INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE snowball_players ADD COLUMN up_mittens INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE snowball_settings (
    guild_id TEXT PRIMARY KEY,
    coins_per_hit INTEGER NOT NULL DEFAULT 5,
    shop_enabled INTEGER NOT NULL DEFAULT 1
  );
  `,
  `
  -- A level role's own level-up message, and members who'd rather not be pinged by XP messages.
  ALTER TABLE xp_roles ADD COLUMN message TEXT;
  ALTER TABLE xp_members ADD COLUMN pings INTEGER NOT NULL DEFAULT 1;
  `,
  `
  -- Insights: server analytics for staff. No message text is ever stored.
  CREATE TABLE ins_settings (
    guild_id TEXT PRIMARY KEY,
    settings_json TEXT NOT NULL
  );
  -- One row per message: when, where, who (NULL for members who opted out), what kind, and how people responded.
  CREATE TABLE ins_messages (
    guild_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    in_thread INTEGER NOT NULL DEFAULT 0,
    author_id TEXT,
    is_staff INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    flags INTEGER NOT NULL DEFAULT 0,
    length INTEGER NOT NULL DEFAULT 0,
    reply_to TEXT,
    replies INTEGER NOT NULL DEFAULT 0,
    reactions INTEGER NOT NULL DEFAULT 0,
    first_reply_at INTEGER,
    PRIMARY KEY (guild_id, message_id)
  );
  CREATE INDEX ins_messages_time ON ins_messages (guild_id, created_at);
  CREATE INDEX ins_messages_author ON ins_messages (guild_id, author_id);
  -- Voice minutes per member, channel and hour.
  CREATE TABLE ins_voice (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    hour_start INTEGER NOT NULL,
    minutes INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id, channel_id, hour_start)
  );
  CREATE INDEX ins_voice_time ON ins_voice (guild_id, hour_start);
  -- Reactions each member adds, per day.
  CREATE TABLE ins_reactions_given (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    day TEXT NOT NULL,
    count INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id, day)
  );
  -- Membership: when each member joined (and through which invite) and left, and their first message.
  CREATE TABLE ins_members (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    joined_at INTEGER,
    left_at INTEGER,
    invite_code TEXT,
    first_message_at INTEGER,
    seen_join INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, user_id)
  );
  CREATE TABLE ins_optout (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  );
  -- Daily totals, kept after the detailed rows are deleted. No member IDs.
  CREATE TABLE ins_daily (
    guild_id TEXT NOT NULL,
    day TEXT NOT NULL,
    messages INTEGER NOT NULL,
    posters INTEGER NOT NULL,
    voice_minutes INTEGER NOT NULL,
    voice_members INTEGER NOT NULL,
    joins INTEGER NOT NULL,
    leaves INTEGER NOT NULL,
    PRIMARY KEY (guild_id, day)
  );
  `,
  `
  -- Insights: the thread a message was posted in (its starter message), so replies can be recounted after an import.
  ALTER TABLE ins_messages ADD COLUMN thread_of TEXT;
  `,
];

export function migrate(db: DB): void {
  for (let i = db.userVersion(); i < MIGRATIONS.length; i++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[i]!);
      db.exec(`PRAGMA user_version = ${i + 1}`);
    });
  }
}

export function openDatabase(path: string): DB {
  const db = new DB(path);
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  migrate(db);
  return db;
}
