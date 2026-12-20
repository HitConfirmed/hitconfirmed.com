/**
 * Populate the Future Tournaments page with upcoming MAJOR fighting-game
 * tournaments from start.gg and their top-seeded entrants (so there's
 * something to bet on).
 *
 * Unlike past results, upcoming events can't be filtered by attendance
 * (registration fills up close to the date), so we curate by known major
 * brands and pull every upcoming edition of each.
 *
 * For each matching tournament it upserts the tournament (+ logo), each event
 * for a tracked game, and the top N seeds as players_games_tournaments rows
 * with a starting live_odds of 1.0.
 *
 * Usage:
 *   node scripts/sync-upcoming.js [--months N] [--top N] [--dry-run]
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const db = require('../db/db');
const { startgg, EVENTS_LIMIT } = require('../startggClient');
const { fieldProbabilities } = require('../liveOdds');
const { applyFuturesMetaSchema, upsertEntrantCount, upsertTournamentGame } = require('../futuresMeta');
const { findOrCreatePlayerId } = require('./lib/players');
const { isTrackedEvent } = require('./sync-live');
const { findMatchingTournament, findGameIdByName, sameEventName } = require('./sync-liquipedia-upcoming');

const FIELD_PLAYER_NAME = 'The Field';
// Futures open only within this many days of the event (seeding is finalized
// close to the event) and only when the top seed is genuinely low.
const FUTURES_WINDOW_DAYS = 21;
const SEED_SANITY_MAX = 4;
// start.gg's `upcoming: true` filter drops a tournament the moment it starts
// - and a tournament that's currently mid-bracket is neither `upcoming: true`
// nor `past: true` (confirmed against the live API: a same-day event in
// progress is invisible to both booleans). One that only becomes seed-
// eligible (real seeds, within FUTURES_WINDOW_DAYS) between two daily runs
// can therefore go live without ever being seeded, leaving its Outright picks
// stuck on "not available" forever. So also sweep a plain date-range window
// around "now" (no upcoming/past filter at all) each run, to catch anything
// straddling that boundary. Seed data doesn't change once the bracket begins,
// so backfilling it after the fact is exactly as accurate as catching it the
// day before.
const NEAR_NOW_WINDOW_DAYS = 2;
// Reuse the backfill's main-event Grand Finals recorder for the recent-results sync.
const { processTournament: recordPastResults } = require('./backfill-results');

// Tracked fighting games (start.gg videogame ids). Original backfill set + the
// remaining Evo 2026 games (2XKO, BlazBlue CF, Invincible Vs., Vampire Savior,
// Rivals II, UNI2, VF5) so their futures populate.
// start.gg has two "Virtua Fighter 5 R.E.V.O. World Stage" videogames: 114237
// (EVO Japan 2027) and 115184 (Frosty Faustings XIX). Track both; upsertGame
// matches by name so they share one games row.
const GAME_IDS = [43868, 49783, 33945, 48599, 1386, 1, 36963, 287, 48548, 73221,
  64423, 37, 108058, 582, 53945, 50203, 114237, 115184];

// Curated major brands: { search } is the start.gg name query; { re } must
// match the tournament name to qualify. Anchored at the start (after an
// optional "The ") with a word boundary so "Evo 2026" matches but local hype
// events like "Pre-Evo Warmup" or "Evolution Crash Course" don't.
const BRANDS = [
  { search: 'Evo',                     re: /^evo\b/i },
  // Require a year so the flagship "CEO 2026" matches but "CEO: <subtitle>"
  // online series don't. (CEOtaku has its own entry below.)
  { search: 'CEO',                     re: /^ceo\s+\d{4}\b/i },
  { search: 'Combo Breaker',           re: /^combo\s+breaker\b/i },
  { search: 'Frosty Faustings',        re: /^frosty\s+faustings\b/i },
  { search: 'DreamHack',               re: /^dreamhack\b/i },
  { search: 'Red Bull Kumite',         re: /^red\s+bull\s+kumite\b/i },
  { search: 'Capcom Cup',              re: /^capcom\s+cup\b/i },
  { search: 'CEOtaku',                 re: /^ceotaku\b/i },
  { search: 'The Mixup',               re: /^mixup\b/i },
  { search: 'VSFighting',              re: /^vs\s*fighting\b/i },
  { search: 'East Coast Throwdown',    re: /^east\s+coast\s+throwdown\b/i },
  { search: 'Texas Showdown',          re: /^texas\s+showdown\b/i },
  // Require a number/roman-numeral/X after "Genesis" to match the Smash major
  // (Genesis X, Genesis 9) and exclude the "Genesis Cup" online Tekken series.
  // "x\d*\b" (not "x\b"): the real listing titles are "Genesis X2"/"Genesis
  // X3" — X directly followed by the edition number, no space — which a
  // bare "x\b" never matches (no word boundary between "X" and "2"). Found
  // by the regression suite in test/sync/brands.test.js: both editions are
  // already in our DB with real startgg_ids from a past broad backfill, but
  // the CURRENT regex couldn't have discovered either one via the daily
  // sync — same silent-miss shape as the Battle Arena Melbourne bug.
  { search: 'Genesis',                 re: /^genesis\s+(x\d*\b|\d|[ivxlcdm]+\b)/i },
  { search: 'Super Smash Con',         re: /^super\s+smash\s+con\b/i },
  // NOT ^-anchored (unlike its siblings above): the organizers' own start.gg
  // listing is titled "BAM <N>: Battle Arena Melbourne <N>" (confirmed for
  // BAM 14/15/16), so an anchored match silently rejected every edition —
  // start.gg's own name search found it fine, but our own re-filter then
  // discarded it. "World Warrior"/"Esports World Cup" below already use this
  // same anywhere-in-name shape for the identical reason (varying prefixes).
  { search: 'Battle Arena Melbourne',  re: /battle\s+arena\s+melbourne\b/i },
  { search: 'Tekken World Tour',       re: /^tekken\s+world\s+tour\b/i },
  { search: 'Ultimate Fighting Arena', re: /^ultimate\s+fighting\s+arena\b/i },
  // Street Fighter 6 Capcom Pro Tour 2026 qualifiers. "World Warrior" is a
  // distinctive phrase, so match it anywhere in the name (region/edition vary:
  // "World Warrior 2026 - US-Canada East #3", etc.); paginated below since there
  // are ~90 globally. Esports World Cup is a Premier major. Word-bounded on
  // both sides: "DSL: The World Warriors 4" (an online Smash Ultimate weekly)
  // matched the unbounded pattern and was listed as a major (2026-12-14).
  { search: 'World Warrior',           re: /\bworld\s+warrior\b/i },
  { search: 'Esports World Cup',       re: /esports\s+world\s+cup/i },
  // Annual Italian major (Napoli/Torino), consistently "Only The Best <year>"
  // for 3 straight editions (2024-2026) - confirmed a gap, not a bug: it was
  // simply never added to BRANDS, so the daily sync never looked for it at
  // all (unlike Battle Arena Melbourne/Genesis, whose regexes existed but
  // silently rejected the real listing title).
  { search: 'Only The Best',           re: /^only\s+the\s+best\s+\d{4}\b/i },
  // Added Nov 2026: recurring events with 250+ entrants in a tracked game in
  // recent editions (from this app's own synced history + start.gg), never
  // listed here before. Smash supermajors first.
  { search: 'Supernova',               re: /^supernova\s+\d{4}\b/i },
  // Listed as "篝火#16/KAGARIBI#16"; anchoring on 篝火 rejects "Pre-篝火" prelocals.
  { search: 'KAGARIBI',                re: /^篝火\s*#\d+/ },
  { search: 'Riptide',                 re: /^riptide\s+\d{4}\b/i },
  { search: 'Umebura',                 re: /^ウメブラ\s*sp\s*\d+/i },
  { search: 'Port Priority',           re: /^port\s+priority\b/i },
  { search: 'Battle of BC',            re: /^battle\s+of\s+bc\s+\d+/i },
  { search: 'LVL UP EXPO',             re: /^lvl\s+up\s+expo\b/i },
  { search: 'MomoCon',                 re: /^momocon\s+\d{4}\b/i },
  { search: 'Brussels Challenge',      re: /^brussels\s+challenge\b/i },
  { search: 'BLINK RESPAWN',           re: /^blink\s+respawn\b/i },
];

// Strip a leading "The " so "The Mixup 2026" matches /^mixup\b/.
const normalizeName = (name) => name.trim().replace(/^the\s+/i, '');

const REQUEST_GAP_MS = 900;

function parseArgs(argv) {
  const args = { months: 12, top: 8, dryRun: false, results: false, days: 30 };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--months') args.months = Number(argv[++i]);
    else if (argv[i] === '--top') args.top = Number(argv[++i]);
    else if (argv[i] === '--days') args.days = Number(argv[++i]);
    else if (argv[i] === '--dry-run') args.dryRun = true;
    else if (argv[i] === '--results') args.results = true;
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  return args;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function gql(query, variables) {
  for (let attempt = 1; ; attempt++) {
    try {
      const data = await startgg(query, variables);
      await sleep(REQUEST_GAP_MS);
      return data;
    } catch (err) {
      const status = err.response?.status;
      const retryable = status === 429 || (status >= 500 && status < 600) || (!err.response && !!err.request);
      if (!retryable || attempt >= 5) throw err;
      const backoff = Math.min(60000, 2000 * 2 ** attempt);
      console.warn(`  start.gg ${status || 'network'}; retry in ${backoff / 1000}s (${attempt}/5)`);
      await sleep(backoff);
    }
  }
}

const BRAND_SEARCH = `
query UpcomingBrand($name: String!, $after: Timestamp!, $before: Timestamp!, $ids: [ID], $page: Int!) {
  tournaments(query: { perPage: 25, page: $page, sortBy: "startAt asc",
    filter: { name: $name, upcoming: true, afterDate: $after, beforeDate: $before, videogameIds: $ids } }) {
    nodes { id name slug startAt city countryCode images { type url } }
  }
}`;

// No upcoming/past filter at all - start.gg treats "currently in progress" as
// neither, so a plain date-range sweep is the only way to catch a tournament
// that's live right now.
const NEAR_NOW_BRAND_SEARCH = `
query NearNowBrand($name: String!, $after: Timestamp!, $before: Timestamp!, $ids: [ID], $page: Int!) {
  tournaments(query: { perPage: 25, page: $page, sortBy: "startAt asc",
    filter: { name: $name, afterDate: $after, beforeDate: $before, videogameIds: $ids } }) {
    nodes { id name slug startAt city countryCode images { type url } }
  }
}`;

const PAST_BRAND_SEARCH = `
query RecentBrand($name: String!, $after: Timestamp!, $before: Timestamp!, $ids: [ID], $page: Int!) {
  tournaments(query: { perPage: 25, page: $page, sortBy: "startAt desc",
    filter: { name: $name, past: true, afterDate: $after, beforeDate: $before, videogameIds: $ids } }) {
    nodes { slug name }
  }
}`;

// Pull the entry phase's SEEDS (seed-ordered) rather than the unsorted entrant
// list — that's the only way to reliably get the actual top seeds (#1, #2 …).
const TOURNAMENT_ENTRANTS = `
query Entrants($slug: String!, $ids: [ID]) {
  tournament(slug: $slug) {
    id name slug startAt city countryCode
    images { type url }
    events(limit: ${EVENTS_LIMIT}, filter: { videogameId: $ids }) {
      id name numEntrants videogame { id name }
      phases {
        id phaseOrder
        seeds(query: { perPage: 16, page: 1 }) {
          nodes { seedNum entrant { id name participants { images { type url } player { id } } } }
        }
      }
    }
  }
}`;

function logoFrom(images = []) {
  return images.find((i) => i.type === 'profile')?.url
    || images.find((i) => i.type === 'banner')?.url
    || null;
}

async function upsertTournament(t) {
  // Full timestamp for the DB column — start.gg's startAt carries the real
  // start hour, not just the calendar date. Keep a plain date-only string
  // around too, purely for the human-readable name-disambiguation suffix.
  const date = new Date(t.startAt * 1000).toISOString();
  const dateOnly = date.slice(0, 10);
  const logoUrl = logoFrom(t.images);
  let existing = await db.getAsync('SELECT id FROM tournaments WHERE startgg_id = ?', [t.id]);
  if (!existing) {
    // Adopt a Liquipedia-announced placeholder for this same event instead of
    // inserting a duplicate (see scripts/sync-liquipedia-upcoming.js). Clearing
    // liquipedia_page hands ownership of the row to start.gg from here on.
    const placeholder = await findMatchingTournament(t.name, dateOnly, { placeholders: true });
    if (placeholder) {
      await db.runAsync('UPDATE tournaments SET startgg_id = ?, liquipedia_page = NULL WHERE id = ?', [t.id, placeholder.id]);
      console.log(`[sync-upcoming] "${t.name}" adopted Liquipedia placeholder id ${placeholder.id}`);
      existing = { id: placeholder.id };
    }
  }
  const nameTaken = await db.getAsync('SELECT id FROM tournaments WHERE name = ? AND id != ?', [t.name, existing?.id ?? -1]);
  const name = nameTaken ? `${t.name} (${dateOnly})` : t.name;
  if (existing) {
    await db.runAsync(
      'UPDATE tournaments SET name = ?, date = ?, city = ?, country = ?, logo_url = ? WHERE id = ?',
      [name, date, t.city || '', t.countryCode || '', logoUrl, existing.id]
    );
    return existing.id;
  }
  const result = await db.runAsync(
    'INSERT INTO tournaments (name, date, city, country, startgg_id, logo_url) VALUES (?, ?, ?, ?, ?, ?)',
    [name, date, t.city || '', t.countryCode || '', t.id, logoUrl]
  );
  return result.lastID;
}

async function upsertGame(g) {
  let existing = await db.getAsync('SELECT id FROM games WHERE startgg_id = ? OR name = ?', [g.id, g.name]);
  if (!existing) {
    // Same game spelled differently by Liquipedia (e.g. "MARVEL Tōkon" vs
    // "Marvel Tokon"): link the existing row rather than add a duplicate.
    const id = await findGameIdByName(g.name, { prefix: false });
    if (id) existing = { id };
  }
  if (existing) {
    await db.runAsync('UPDATE games SET startgg_id = COALESCE(startgg_id, ?) WHERE id = ?', [g.id, existing.id]);
    return existing.id;
  }
  const result = await db.runAsync('INSERT INTO games (name, startgg_id) VALUES (?, ?)', [g.name, g.id]);
  return result.lastID;
}

// findOrCreatePlayerId lives in ./lib/players — shared with every other
// ingestion script (see that module's doc comment for why: Entrant.id isn't
// a stable per-person identifier, Participant.player.id is).

function topSeeds(entrants = [], top) {
  return [...entrants]
    .map((e) => ({ ...e, seedNum: e.seeds?.[0]?.seedNum ?? Infinity }))
    .sort((a, b) => a.seedNum - b.seedNum)
    .slice(0, top);
}

// Reserved synthetic entrant representing every unlisted player ("the field").
async function upsertFieldPlayer() {
  const existing = await db.getAsync('SELECT id FROM players WHERE name = ?', [FIELD_PLAYER_NAME]);
  if (existing) return existing.id;
  const res = await db.runAsync('INSERT INTO players (name, country) VALUES (?, ?)', [FIELD_PLAYER_NAME, '']);
  return res.lastID;
}

// Store an entrant with its seed, seed-based fair probability, and fixed odds.
// Re-runs refresh seed/prob/odds (seeding finalizes near event time) but never
// after results are in (is_winner set).
async function addEntrant(tournamentId, gameId, playerId, { seedNum = null, winProb = null, odds = 1.0 } = {}) {
  await db.runAsync(
    `INSERT INTO players_games_tournaments (tournament_id, game_id, player_id, seed_num, win_probability, live_odds, created_at)
     VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(tournament_id, game_id, player_id) DO UPDATE
       SET seed_num = excluded.seed_num,
           win_probability = excluded.win_probability,
           live_odds = excluded.live_odds
       WHERE players_games_tournaments.is_winner IS NULL
          OR players_games_tournaments.is_winner = 0`,
    [tournamentId, gameId, playerId, seedNum, winProb, odds]
  );
}

// Top `n` real seeds for an event: take the entry phase (lowest phaseOrder),
// keep seeds with a real entrant + numeric seedNum, sort by seedNum, slice.
// Returns [{ seedNum, entrant }]. Exposed for testing.
function pickTopSeeds(ev, n) {
  const phases = (ev.phases || []).slice().sort((a, b) => (a.phaseOrder ?? 0) - (b.phaseOrder ?? 0));
  const nodes = (phases[0]?.seeds?.nodes || [])
    .filter((s) => s && s.entrant && s.entrant.id != null && Number.isFinite(s.seedNum))
    .sort((a, b) => a.seedNum - b.seedNum)
    .slice(0, n);
  return nodes;
}

async function removeCompanionTournament(t) {
  const row = await db.getAsync('SELECT id, name FROM tournaments WHERE startgg_id = ?', [t.id]);
  if (!row) return false;
  for (const tbl of ['bets', 'parlay_legs', 'set_markets', 'bracket_history']) {
    let used = null;
    try {
      used = await db.getAsync(`SELECT 1 AS x FROM ${tbl} WHERE tournament_id = ? LIMIT 1`, [row.id]);
    } catch (err) {
      if (!/no such table/i.test(err.message)) throw err;
    }
    if (used) {
      console.log(`[sync-upcoming] "${row.name}" looks like a companion page but has ${tbl} rows - left in place`);
      return false;
    }
  }
  for (const tbl of ['players_games_tournaments', 'tournament_games', 'tournament_logos']) {
    try {
      await db.runAsync(`DELETE FROM ${tbl} WHERE tournament_id = ?`, [row.id]);
    } catch (err) {
      if (!/no such table/i.test(err.message)) throw err;
    }
  }
  await db.runAsync('DELETE FROM tournaments WHERE id = ?', [row.id]);
  console.log(`[sync-upcoming] removed companion page "${row.name}" (id ${row.id})`);
  return true;
}

async function processTournament(slug, args) {
  const ids = args.trackedIds || GAME_IDS;
  if (args.trackedIds && !args.dryRun) await linkPendingGames(slug, ids);
  const data = await gql(TOURNAMENT_ENTRANTS, { slug, ids });
  const t = data?.tournament;
  if (!t) return { events: 0, players: 0 };

  // Events on a tracked game. numEntrants is often null for majors more than a
  // few weeks out (registration data hasn't populated), so DON'T gate the
  // tournament's existence on it — only its futures (priced below) need counts.
  // A companion page (side tourneys, pending approval, ...) is never a major.
  // The brand search skips them now, but a row added before that filter
  // existed is still revisited here every day by findTrackedUpcomingSlugs and
  // would stay listed forever. Real case: "Evo Singapore 2027 Side Tourneys by
  // Rocket Punch (pending approval)" (prod tournament 384). Remove it unless
  // something real hangs off it.
  if (COMPANION_PAGE.test(t.name || '')) {
    if (!args.dryRun) await removeCompanionTournament(t);
    return { events: 0, players: 0, recorded: false };
  }

  const trackedEvents = (t.events || []).filter((ev) => ev.videogame && ids.map(Number).includes(Number(ev.videogame.id)));
  if (trackedEvents.length === 0) return { events: 0, players: 0, recorded: false };

  // Always record the tournament so it appears on the page (with a countdown),
  // even before futures open or entrant counts are reported.
  const tournamentId = args.dryRun ? null : await upsertTournament(t);

  // Register game associations for ALL tracked events up-front, so the Live
  // page's waiting-room pill can show what games a tournament will feature even
  // before any entrant seedings exist.
  if (!args.dryRun && tournamentId) {
    const keepGameIds = [];
    for (const ev of trackedEvents) {
      const gameId = await upsertGame(ev.videogame);
      await upsertTournamentGame(tournamentId, gameId);
      keepGameIds.push(gameId);
    }
    // tournament_games was add-only, so a game start.gg no longer lists here
    // (an event the organizer removed, or one only Liquipedia listed before
    // start.gg adopted the placeholder) stayed on the card forever. Real case:
    // MINDSET 2026 kept showing Invincible Vs. (with 3 seeds, no bets) after
    // the organizer deleted that event. Only with the full tracked-id list (so
    // an auto-tracked game isn't mistaken for missing), and never a game a
    // bet, parlay leg or set market hangs off - its seeds go with it.
    if (args.trackedIds) {
      const inUse = ['bets', 'parlay_legs', 'set_markets'].map((tbl) =>
        `NOT EXISTS (SELECT 1 FROM ${tbl} x WHERE x.tournament_id = tg.tournament_id AND x.game_id = tg.game_id)`).join(' AND ');
      const dropped = await db.allAsync(
        `SELECT tg.game_id FROM tournament_games tg
         WHERE tg.tournament_id = ? AND tg.game_id NOT IN (${keepGameIds.map(() => '?').join(',')}) AND ${inUse}`,
        [tournamentId, ...keepGameIds]
      );
      for (const { game_id: gameId } of dropped) {
        await db.runAsync('DELETE FROM players_games_tournaments WHERE tournament_id = ? AND game_id = ?', [tournamentId, gameId]);
        await db.runAsync('DELETE FROM tournament_games WHERE tournament_id = ? AND game_id = ?', [tournamentId, gameId]);
      }
      if (dropped.length) console.log(`[sync-upcoming] ${t.name}: dropped ${dropped.length} game(s) start.gg no longer lists`);
    }
  }

  // Futures only open once an event is genuinely seeded. Far-future majors
  // aren't seeded yet and report provisional/huge seed values, so we gate on
  // (a) being within a few weeks of the start and (b) the top seeds looking
  // real (a low seed actually present).
  const daysOut = (t.startAt * 1000 - Date.now()) / 86400000;
  const futuresOpen = daysOut <= FUTURES_WINDOW_DAYS;

  let eventCount = 0;
  let playerCount = 0;

  // Futures come from ONE event per game: the same main event the live poller
  // follows. Several events on one game used to each overwrite the game's
  // seeds and entrant count in turn, so whichever came last won. Real case:
  // FATE'S CROSSING IN BRIDGE CITY (Jan 2027) lists "SOULCALIBUR VI [PS4]"
  // (77 entrants) and the side bracket "SLIPOUT FT1" (1 entrant); the site
  // showed 1 entrant and futures with a single seed plus The Field.
  for (const ev of trackedEvents) {
    if (!isTrackedEvent(ev, trackedEvents)) continue;
    if ((ev.numEntrants || 0) <= 0) continue; // no entrant data yet -> countdown only
    const seedNodes = pickTopSeeds(ev, args.top);
    if (seedNodes.length === 0) continue;
    const minSeed = seedNodes[0].seedNum;
    const seedsLookReal = minSeed <= SEED_SANITY_MAX; // real seeding -> seed 1 present
    if (!futuresOpen || !seedsLookReal) continue; // tournament still shows (countdown)

    if (args.dryRun) {
      console.log(`   ${ev.videogame.name}: ${seedNodes.map((s) => s.entrant.name).join(', ')}`);
      eventCount++; playerCount += seedNodes.length;
      continue;
    }

    const gameId = await upsertGame(ev.videogame);
    // Record the event's start.gg entrant count for the Futures page badge.
    await upsertEntrantCount(tournamentId, gameId, ev.numEntrants);

    // Replace this game's prior futures entrants (those with no bets and no
    // result) with the current top 16, so re-syncs don't accumulate stale or
    // duplicate seeds. Entrants someone has bet on are preserved.
    await db.runAsync(
      `DELETE FROM players_games_tournaments
       WHERE tournament_id = ? AND game_id = ?
         AND (is_winner IS NULL OR is_winner = 0)
         AND NOT EXISTS (
           SELECT 1 FROM bets b
           WHERE b.tournament_id = players_games_tournaments.tournament_id
             AND b.game_id = players_games_tournaments.game_id
             AND b.player_id = players_games_tournaments.player_id)`,
      [tournamentId, gameId]
    );

    // Price by RANK (1..N) for a robust 1/seed ladder, but display the real
    // start.gg seedNum.
    const { players: probs, field } = fieldProbabilities(seedNodes.map((_, i) => i + 1));

    for (let i = 0; i < seedNodes.length; i++) {
      const pid = await findOrCreatePlayerId(seedNodes[i].entrant);
      if (!pid) continue;
      await addEntrant(tournamentId, gameId, pid, {
        seedNum: seedNodes[i].seedNum,
        winProb: probs[i].prob,
        odds: probs[i].odds,
      });
      playerCount++;
    }

    // One "Field" entrant for everyone outside the listed seeds (skip if the
    // listed seeds already cover essentially the whole field).
    if (field.prob > 0.005) {
      const fieldPid = await upsertFieldPlayer();
      await addEntrant(tournamentId, gameId, fieldPid, { seedNum: null, winProb: field.prob, odds: field.odds });
    }

    eventCount++;
  }
  return { events: eventCount, players: playerCount, recorded: !args.dryRun };
}

// start.gg videogame ids to follow: the hard-coded GAME_IDS plus any game
// Liquipedia has shown at a Tier 1/2 event (games.auto_tracked, set by
// sync-liquipedia-upcoming) - so a newly released fighting game gets picked
// up without a code change.
async function getTrackedGameIds() {
  const ids = new Set(GAME_IDS.map(Number));
  try {
    const rows = await db.allAsync('SELECT startgg_id FROM games WHERE auto_tracked = 1 AND startgg_id IS NOT NULL');
    for (const r of rows) ids.add(Number(r.startgg_id));
  } catch { /* column not migrated yet (dry run) - fixed list only */ }
  return [...ids];
}

// Link auto-tracked games that have no start.gg id yet (added from
// Liquipedia) to the videogame a tournament's events actually use, by exact
// (normalized) name. Only queried when such games exist.
const TOURNAMENT_EVENT_GAMES = `
query EventGames($slug: String!) {
  tournament(slug: $slug) { events(limit: ${EVENTS_LIMIT}) { videogame { id name } } }
}`;
async function linkPendingGames(slug, trackedIds) {
  let pending;
  try {
    pending = await db.allAsync('SELECT id, name FROM games WHERE auto_tracked = 1 AND startgg_id IS NULL');
  } catch { return; }
  if (!pending.length) return;
  const data = await gql(TOURNAMENT_EVENT_GAMES, { slug });
  for (const ev of data?.tournament?.events || []) {
    const vg = ev.videogame;
    if (!vg || trackedIds.includes(Number(vg.id))) continue;
    const id = await findGameIdByName(vg.name, { prefix: false });
    if (id && pending.some((p) => p.id === id)) {
      await db.runAsync('UPDATE games SET startgg_id = ? WHERE id = ? AND startgg_id IS NULL', [vg.id, id]);
      trackedIds.push(Number(vg.id));
      console.log(`[sync-upcoming] linked new game "${vg.name}" to start.gg videogame ${vg.id}`);
    }
  }
}

// Find unique tournament slugs matching the curated brands in a date window.
async function findBrandTournaments(query, after, before, ids = GAME_IDS, gqlFn = gql) {
  const seen = new Map(); // slug -> name
  // Page through each brand's matches (most brands fit in one page; World Warrior
  // spans several across all regions). Stop a brand once a short page comes back.
  const MAX_PAGES = 6;
  for (const brand of BRANDS) {
    for (let page = 1; page <= MAX_PAGES; page++) {
      let nodes;
      try {
        const data = await gqlFn(query, { name: brand.search, after, before, ids, page });
        nodes = data?.tournaments?.nodes || [];
      } catch (err) {
        console.error(`Brand "${brand.search}" p${page} search failed: ${err.message}`);
        break;
      }
      for (const t of nodes) {
        if (!t.slug || seen.has(t.slug)) continue;
        if (!brand.re.test(normalizeName(t.name))) {
          // Silent rejections here are invisible by construction — this is
          // exactly how Battle Arena Melbourne went unmatched for 3 straight
          // editions (BAM 14/15/16): start.gg's own search found it every
          // time, our ^-anchored regex just never said so out loud. Flag the
          // specific, actionable case — the candidate plainly contains the
          // brand's own search phrase, so a human should look at why the
          // regex didn't match, rather than assume it's a correctly-
          // rejected decoy (most rejections ARE decoys, e.g. "Genesis Cup"
          // for the "Genesis" search, and those stay silent on purpose).
          if (normalizeName(t.name).toLowerCase().includes(brand.search.toLowerCase())) {
            console.warn(`[sync-upcoming] possible missed major: "${t.name}" [${t.slug}] contains brand search "${brand.search}" but its regex didn't match — check BRANDS' pattern for this brand.`);
          }
          continue;
        }
        // Skip companion pages start.gg hosts alongside a major ("... Community
        // Tournaments", "... Side Tourneys", "(pending approval)", "Pre-...") —
        // the main bracket is the real event. Same COMPANION_PAGE filter the
        // placeholder lookup below uses. Real case (2026-11-27): "Evo Singapore
        // 2027 Side Tourneys by Rocket Punch (pending approval)", a 0-entrant
        // third-party SoulCalibur VI page, passed /^evo\b/ and was listed on the
        // Tournaments page as its own major next to Evo Singapore 2027.
        if (COMPANION_PAGE.test(t.name)) continue;
        seen.set(t.slug, t.name);
      }
      if (nodes.length < 25) break; // last page for this brand
    }
  }
  return seen;
}

// Liquipedia-announced placeholders (sync-liquipedia-upcoming.js) are meant
// to be ADOPTED by their start.gg page once one exists - but only BRANDS
// searches ever reached upsertTournament, so a Tier 1/2 event outside BRANDS
// (Astral Finish, MINDSET, Battle Coliseum, SNK World Championship...) stayed
// a countdown card forever: no brackets even while it was live on start.gg,
// and only Liquipedia's partial game list. start.gg's name search also misses
// some brand events (Capcom Cup 13). So look each placeholder up directly:
// by slug guessed from its name, then by name search around its date, and
// accept only the same event (sameEventName) starting within 3 days.
const PLACEHOLDER_MATCH_DAYS = 3;
const NAME_SEARCH_MAX_PAGES = 5;
// Team-format pages ("3on3 Teams", "2v2", "5 vs 5") are side events too. Real
// case: "Frosty Faustings Vampire Savior 3on3 Teams" (0 entrants) was listed
// as its own major beside Frosty Faustings XIX 2027. BYOC ("bring your own
// console") pages are side events as well: "Evo Singapore 2027 BYOC BBCF" and
// "EVO Singapore 2027 BYOC SoulCalibur VI" were listed beside Evo Singapore.
const COMPANION_PAGE = /\b(side[\s-]?(events?|tourneys?|tournaments?|brackets?)|community tournaments?|pending approval|pre-?locals?|amateur|redemption|byoc|\d+\s*(on|v|vs)\s*\d+)\b|^pre[\s-]/i;
const TOURNAMENT_BY_SLUG = `
query BySlug($slug: String!) { tournament(slug: $slug) { id name slug startAt isOnline } }`;
const NAME_NEAR_DATE = `
query ByName($name: String!, $after: Timestamp!, $before: Timestamp!, $page: Int) {
  tournaments(query: { page: $page, perPage: 25, filter: { name: $name, afterDate: $after, beforeDate: $before } }) {
    nodes { id name slug startAt isOnline }
  }
}`;
const slugify = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

async function findPlaceholderSlugs(query = gql) {
  let rows;
  try {
    rows = await db.allAsync(
      `SELECT id, name, date, city, liquipedia_page FROM tournaments
       WHERE liquipedia_page IS NOT NULL AND startgg_id IS NULL
         AND date(date, '+14 days') >= date('now')`
    );
  } catch { return new Map(); } // column not migrated yet (dry run)
  const found = new Map(); // slug -> name
  for (const p of rows) {
    const day = Date.parse(String(p.date).slice(0, 10)) / 1000;
    const names = [...new Set([p.name, p.liquipedia_page].filter(Boolean))];
    // Liquipedia gives an in-person event a real city. An ONLINE start.gg page
    // with the same name and dates is a fan/mock bracket, not the event (real
    // case: "Capcom Cup 13", Tokyo per Liquipedia, was adopted by a 12-entrant
    // online start.gg page someone made up with Daigo/Tokido/MenaRD).
    const inPerson = !!String(p.city || '').trim() && !/\bonline\b/i.test(p.city);
    const isMatch = (t) => t && t.slug && Number.isFinite(t.startAt)
      && Math.abs(t.startAt - day) <= (PLACEHOLDER_MATCH_DAYS + 1) * 86400
      && !(inPerson && t.isOnline === true)
      && names.some((n) => sameEventName(t.name, n));
    let hit = null;
    try {
      for (const slug of [...new Set(names.map(slugify))]) {
        const t = (await query(TOURNAMENT_BY_SLUG, { slug }))?.tournament;
        if (isMatch(t)) { hit = t; break; }
      }
      // start.gg's name filter is fuzzy and returns every event in a busy
      // weekend's window sorted by date, so the real one can be past page 1
      // (real case: "SNK World Championship 2026" was result #43 of 51 for
      // "SNK World Championship 2026 Finals"). Page on until a match.
      for (let page = 1; !hit && page <= NAME_SEARCH_MAX_PAGES; page++) {
        const data = await query(NAME_NEAR_DATE, {
          name: p.name, after: day - PLACEHOLDER_MATCH_DAYS * 86400, before: day + (PLACEHOLDER_MATCH_DAYS + 1) * 86400, page,
        });
        const nodes = data?.tournaments?.nodes || [];
        // Big events often have companion pages on the same dates ("... Side
        // Events", "... Community Tournaments", "Pre-...") that pass the name
        // check too. Skip those, and prefer the closest (shortest) name so the
        // main event wins regardless of start.gg's result order.
        hit = nodes
          .filter((t) => isMatch(t) && !COMPANION_PAGE.test(t.name))
          .sort((a, b) => a.name.length - b.name.length)[0] || null;
        if (nodes.length < 25) break; // last page
      }
    } catch (err) {
      console.error(`[sync-upcoming] start.gg lookup for placeholder "${p.name}" failed: ${err.message}`);
      continue;
    }
    if (hit) found.set(hit.slug, hit.name);
  }
  return found;
}

// Upcoming tournaments already on file with a start.gg id. A Liquipedia
// placeholder that start.gg adopted (MINDSET, SNK World Championship...) is
// outside BRANDS and no longer a placeholder, so without this it was never
// visited again: seeds froze and games the organizer removed stayed listed.
const TOURNAMENT_BY_ID = `
query ById($id: ID!) { tournament(id: $id) { id name slug } }`;
async function findTrackedUpcomingSlugs(before, query = gql) {
  const rows = await db.allAsync(
    `SELECT startgg_id, name FROM tournaments
     WHERE startgg_id IS NOT NULL AND date(date) >= date('now', '-3 days') AND date(date) <= date(?, 'unixepoch')`,
    [before]
  );
  const found = new Map(); // slug -> name
  for (const r of rows) {
    try {
      const t = (await query(TOURNAMENT_BY_ID, { id: r.startgg_id }))?.tournament;
      if (t?.slug) found.set(t.slug, t.name);
    } catch (err) {
      console.error(`[sync-upcoming] start.gg lookup for tracked "${r.name}" failed: ${err.message}`);
    }
  }
  return found;
}

// Future page: upcoming major tournaments + their top seeds.
async function syncUpcoming({ months = 12, top = 8, dryRun = false } = {}) {
  if (!dryRun) await applyFuturesMetaSchema();
  const now = Math.floor(Date.now() / 1000);
  const before = now + months * 30 * 86400;
  console.log(`[sync-upcoming] next ${months} months, top ${top} seeds${dryRun ? ' [DRY RUN]' : ''}`);

  const trackedIds = await getTrackedGameIds();
  const seen = await findBrandTournaments(BRAND_SEARCH, now, before, trackedIds);
  console.log(`[sync-upcoming] found ${seen.size} upcoming major tournament(s).`);

  // Also sweep a plain date-range window around "now" (see NEAR_NOW_WINDOW_DAYS
  // above) to catch anything start.gg's upcoming/past booleans miss while it's
  // in progress — processTournament seeds an already-started event exactly
  // the same way as an upcoming one.
  const nearNow = await findBrandTournaments(
    NEAR_NOW_BRAND_SEARCH, now - NEAR_NOW_WINDOW_DAYS * 86400, now + NEAR_NOW_WINDOW_DAYS * 86400, trackedIds
  );
  let nearNowNew = 0;
  for (const [slug, name] of nearNow) {
    if (!seen.has(slug)) { seen.set(slug, name); nearNowNew++; }
  }
  if (nearNowNew > 0) {
    console.log(`[sync-upcoming] +${nearNowNew} tournament(s) near "now" needing a seeding pass.`);
  }

  const placeholderHits = await findPlaceholderSlugs();
  let adoptable = 0;
  for (const [slug, name] of placeholderHits) {
    if (!seen.has(slug)) { seen.set(slug, name); adoptable++; }
  }
  if (adoptable > 0) {
    console.log(`[sync-upcoming] +${adoptable} Liquipedia-announced tournament(s) now on start.gg.`);
  }

  if (!dryRun) {
    let revisit = 0;
    for (const [slug, name] of await findTrackedUpcomingSlugs(before)) {
      if (!seen.has(slug)) { seen.set(slug, name); revisit++; }
    }
    if (revisit > 0) console.log(`[sync-upcoming] +${revisit} already-tracked tournament(s) outside the brand search.`);
  }

  let totalEvents = 0, totalPlayers = 0, withData = 0, countdownOnly = 0;
  for (const [slug, name] of seen) {
    try {
      const { events, players, recorded } = await processTournament(slug, { top, dryRun, trackedIds });
      if (events > 0) {
        withData++; totalEvents += events; totalPlayers += players;
        console.log(`  ${name} [${slug}]: ${events} game(s), ${players} entrant(s)`);
      } else if (recorded) {
        countdownOnly++;
        console.log(`  ${name} [${slug}]: countdown only (futures not open yet)`);
      }
    } catch (err) {
      console.error(`  Failed on ${slug}: ${err.message}`);
    }
  }
  console.log(`[sync-upcoming] done: ${withData} with futures + ${countdownOnly} countdown-only, ${totalEvents} games, ${totalPlayers} entrants.`);
  return { tournaments: withData, countdownOnly, events: totalEvents, players: totalPlayers };
}

// Past page: record recently-completed major Grand Finals winners.
async function syncRecentResults({ days = 30, minEntrants = 0 } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const after = now - days * 86400;
  console.log(`[sync-results] majors completed in the last ${days} days`);

  const seen = await findBrandTournaments(PAST_BRAND_SEARCH, after, now);
  console.log(`[sync-results] found ${seen.size} recently-completed major tournament(s).`);

  const gameIdSet = new Set(GAME_IDS);
  let totalMatches = 0, withData = 0;
  for (const [slug, name] of seen) {
    try {
      const recorded = await recordPastResults(slug, gameIdSet, { minEntrants, dryRun: false });
      if (recorded > 0) {
        withData++; totalMatches += recorded;
        console.log(`  ${name} [${slug}]: ${recorded} result(s)`);
      }
    } catch (err) {
      console.error(`  Failed on ${slug}: ${err.message}`);
    }
  }
  console.log(`[sync-results] done: ${totalMatches} results across ${withData} tournaments.`);
  return { tournaments: withData, matches: totalMatches };
}

module.exports = { syncUpcoming, syncRecentResults, processTournament, findBrandTournaments, upsertTournament, upsertGame, findPlaceholderSlugs, findTrackedUpcomingSlugs, getTrackedGameIds, pickTopSeeds, GAME_IDS, BRANDS, normalizeName };

// CLI: `node scripts/sync-upcoming.js [--months N] [--top N] [--dry-run] [--results]`
if (require.main === module) {
  const args = parseArgs(process.argv);
  const run = args.results
    ? syncRecentResults({ days: args.days })
    : syncUpcoming({ months: args.months, top: args.top, dryRun: args.dryRun });
  run.then(() => process.exit(0)).catch((err) => { console.error(`\nSync stopped: ${err.message}`); process.exit(1); });
}
