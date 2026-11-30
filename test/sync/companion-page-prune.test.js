const { test, before, after } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const os = require('os');
const fs = require('fs');

// Real case (2026-11-30 tournament check): "Evo Singapore 2027 Side Tourneys
// by Rocket Punch (pending approval)" (prod tournament 384) was added before
// the brand search learned to skip companion pages. findTrackedUpcomingSlugs
// revisits every tracked row daily, so it stayed listed as a major forever.
let db, su, file;
let startggTournament;

before(async () => {
  file = path.join(os.tmpdir(), `mm-companion-${process.pid}-${Math.random().toString(36).slice(2)}.db`);
  process.env.DATABASE_PATH = file;
  for (const m of ['../../db/db', '../../futuresMeta', '../../scripts/sync-liquipedia-upcoming', '../../scripts/sync-upcoming', '../../startggClient']) {
    delete require.cache[require.resolve(m)];
  }
  const clientPath = require.resolve('../../startggClient');
  require.cache[clientPath] = {
    id: clientPath, filename: clientPath, loaded: true,
    exports: { EVENTS_LIMIT: 100, startgg: async () => ({ tournament: startggTournament }) },
  };
  db = require('../../db/db');
  su = require('../../scripts/sync-upcoming');
  await db.runAsync(`CREATE TABLE IF NOT EXISTS tournaments (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, date DATE NOT NULL, city TEXT NOT NULL, country TEXT NOT NULL, winner_id INTEGER, startgg_id INTEGER, logo_url TEXT, is_live INTEGER NOT NULL DEFAULT 0)`);
  await db.runAsync(`CREATE TABLE IF NOT EXISTS games (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, startgg_id INTEGER)`);
  await db.runAsync(`CREATE TABLE IF NOT EXISTS players_games_tournaments (player_id INTEGER, game_id INTEGER, tournament_id INTEGER)`);
  await db.runAsync(`CREATE TABLE IF NOT EXISTS set_markets (id INTEGER PRIMARY KEY, tournament_id INTEGER, game_id INTEGER)`);
  await db.runAsync(`CREATE TABLE IF NOT EXISTS bets (id INTEGER PRIMARY KEY, tournament_id INTEGER, game_id INTEGER, player_id INTEGER)`);
  await db.runAsync(`CREATE TABLE IF NOT EXISTS parlay_legs (id INTEGER PRIMARY KEY, tournament_id INTEGER, game_id INTEGER, player_id INTEGER)`);
  await require('../../futuresMeta').applyFuturesMetaSchema();
  await db.runAsync(`INSERT INTO games (name, startgg_id) VALUES ('SOULCALIBUR VI', 2992)`);
});

after(() => { try { fs.unlinkSync(file); } catch { /* ignore */ } });

const sideTourney = (id) => ({
  id, name: 'Evo Singapore 2027 Side Tourneys by Rocket Punch (pending approval)',
  slug: 'tournament/evo-singapore-2027-side-tourneys-by-rocket-punch-pending-approval',
  startAt: Date.parse('2027-01-15T03:00:00Z') / 1000, city: 'Singapore', countryCode: 'SG', images: [],
  events: [{ id: 1, name: 'Soul Calibur VI Side Tourney', numEntrants: 0, videogame: { id: 2992, name: 'SOULCALIBUR VI' }, phases: [] }],
});

test('daily sync removes an already-tracked companion page that nothing hangs off', async () => {
  const r = await db.runAsync(`INSERT INTO tournaments (name, date, city, country, startgg_id) VALUES (?, '2027-01-15T03:00:00.000Z', 'Singapore', 'SG', 956782)`, [sideTourney(956782).name]);
  const gameId = (await db.getAsync(`SELECT id FROM games WHERE name = 'SOULCALIBUR VI'`)).id;
  await db.runAsync('INSERT INTO tournament_games (tournament_id, game_id) VALUES (?, ?)', [r.lastID, gameId]);
  startggTournament = sideTourney(956782);
  await su.processTournament(startggTournament.slug, { top: 8, dryRun: false, trackedIds: [2992] });
  assert.equal(await db.getAsync('SELECT id FROM tournaments WHERE id = ?', [r.lastID]), undefined);
  assert.equal((await db.getAsync('SELECT COUNT(*) AS n FROM tournament_games WHERE tournament_id = ?', [r.lastID])).n, 0);
});

test('a companion page with a market on it is left in place', async () => {
  const r = await db.runAsync(`INSERT INTO tournaments (name, date, city, country, startgg_id) VALUES ('Other Side Tourneys (pending approval)', '2027-01-15', 'Singapore', 'SG', 956783)`);
  await db.runAsync('INSERT INTO set_markets (tournament_id, game_id) VALUES (?, 1)', [r.lastID]);
  startggTournament = { ...sideTourney(956783), name: 'Other Side Tourneys (pending approval)' };
  await su.processTournament(startggTournament.slug, { top: 8, dryRun: false, trackedIds: [2992] });
  assert.ok(await db.getAsync('SELECT id FROM tournaments WHERE id = ?', [r.lastID]));
});
