const { test, before, after } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const os = require('os');
const fs = require('fs');

// Real case (Dec 2026): FATE'S CROSSING IN BRIDGE CITY on start.gg has
// "SOULCALIBUR VI [PS4]" (77 entrants) and a side bracket "SLIPOUT FT1"
// (1 entrant) on the same game. The daily upcoming sync processed both events
// in turn, so the 1-entrant one overwrote the real futures: the site showed
// 1 entrant and a single seeded player plus The Field.
let db, su, file;
let startggTournament;

before(async () => {
  file = path.join(os.tmpdir(), `mm-mainev-${process.pid}-${Math.random().toString(36).slice(2)}.db`);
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
  await db.runAsync(`CREATE TABLE IF NOT EXISTS players (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, country TEXT NOT NULL DEFAULT '', startgg_id INTEGER, photo_url TEXT)`);
  await db.runAsync(`CREATE TABLE IF NOT EXISTS players_games_tournaments (player_id INTEGER, game_id INTEGER, tournament_id INTEGER, is_winner INTEGER, seed_num INTEGER, win_probability REAL, live_odds REAL, created_at TEXT, UNIQUE (tournament_id, game_id, player_id))`);
  for (const t of ['set_markets', 'bets', 'parlay_legs']) {
    await db.runAsync(`CREATE TABLE IF NOT EXISTS ${t} (id INTEGER PRIMARY KEY, tournament_id INTEGER, game_id INTEGER, player_id INTEGER)`);
  }
  await require('../../futuresMeta').applyFuturesMetaSchema();
});

after(() => { try { fs.unlinkSync(file); } catch { /* ignore */ } });

const seeds = (names) => [{ id: 1, phaseOrder: 1, seeds: { nodes: names.map((n, i) => ({
  seedNum: i + 1, entrant: { id: 1000 + n.length * 10 + i, name: n, participants: [{ images: [], player: { id: 5000 + n.length * 10 + i } }] },
})) } }];

test('a 1-entrant side bracket on the same game does not replace the main event futures', async () => {
  const startAt = Math.floor(Date.now() / 1000) + 10 * 86400; // inside the futures window
  startggTournament = {
    id: 777, name: "FATE'S CROSSING IN BRIDGE CITY", slug: 'tournament/fate-s-crossing-in-bridge-city-1', startAt,
    city: 'Portland', countryCode: 'US', images: [],
    events: [
      { id: 1662298, name: 'SOULCALIBUR VI [PS4]', numEntrants: 77, videogame: { id: 904, name: 'SOULCALIBUR VI' },
        phases: seeds(['Xephukai', 'SsyluS-SC', 'Woahhzz', 'RuberBeefMan', 'Fotten']) },
      { id: 1662299, name: 'SLIPOUT FT1', numEntrants: 1, videogame: { id: 904, name: 'SOULCALIBUR VI' },
        phases: seeds(['Juice']) },
    ],
  };
  await su.processTournament('tournament/fate-s-crossing-in-bridge-city-1', { top: 16, dryRun: false, trackedIds: [904] });

  const t = await db.getAsync('SELECT id FROM tournaments WHERE startgg_id = 777');
  const tg = await db.allAsync('SELECT num_entrants FROM tournament_games WHERE tournament_id = ?', [t.id]);
  assert.deepStrictEqual(tg.map((r) => r.num_entrants), [77]);
  const names = (await db.allAsync(
    `SELECT p.name FROM players_games_tournaments pgt JOIN players p ON p.id = pgt.player_id
     WHERE pgt.tournament_id = ? AND pgt.seed_num IS NOT NULL ORDER BY pgt.seed_num`, [t.id]
  )).map((r) => r.name);
  assert.deepStrictEqual(names, ['Xephukai', 'SsyluS-SC', 'Woahhzz', 'RuberBeefMan', 'Fotten']);
});
