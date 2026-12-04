const { test, before, after } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const os = require('os');
const fs = require('fs');

// Real case (Dec 2026): start.gg has two videogame entries named "Virtua
// Fighter 5 R.E.V.O. World Stage" - 114237 (used by EVO Japan 2027) and
// 115184 (slug ...-world-stage--1, used by Frosty Faustings XIX 2027). Only
// 114237 was tracked, so Frosty's VF5 event never showed on the Tournaments
// page while EVO Japan's did.
let db, su, file;
let startggTournament;

before(async () => {
  file = path.join(os.tmpdir(), `mm-dupvg-${process.pid}-${Math.random().toString(36).slice(2)}.db`);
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
});

after(() => { try { fs.unlinkSync(file); } catch { /* ignore */ } });

test('a VF5 event on start.gg\'s duplicate videogame id is listed, under the one VF5 game', async () => {
  await db.runAsync(`INSERT INTO games (name, startgg_id) VALUES ('Virtua Fighter 5 R.E.V.O. World Stage', 114237)`);
  startggTournament = {
    id: 953720, name: 'Frosty Faustings XIX 2027', slug: 'tournament/frosty-faustings-xix-2027',
    startAt: Date.parse('2027-01-28T18:00:00Z') / 1000, city: 'Lombard', countryCode: 'US', images: [],
    events: [
      { id: 1, name: 'Street Fighter 6', numEntrants: null, videogame: { id: 43868, name: 'Street Fighter 6' }, phases: [] },
      { id: 2, name: 'Virtua Fighter 5 R.E.V.O. World Stage', numEntrants: null,
        videogame: { id: 115184, name: 'Virtua Fighter 5 R.E.V.O. World Stage' }, phases: [] },
    ],
  };
  await su.processTournament('tournament/frosty-faustings-xix-2027', { top: 8, dryRun: false, trackedIds: await su.getTrackedGameIds() });

  const tid = (await db.getAsync(`SELECT id FROM tournaments WHERE name = 'Frosty Faustings XIX 2027'`)).id;
  const games = (await db.allAsync(
    'SELECT g.name FROM tournament_games tg JOIN games g ON g.id = tg.game_id WHERE tg.tournament_id = ? ORDER BY g.name', [tid]
  )).map((x) => x.name);
  assert.deepEqual(games, ['Street Fighter 6', 'Virtua Fighter 5 R.E.V.O. World Stage']);
  assert.strictEqual((await db.getAsync(`SELECT COUNT(*) c FROM games WHERE name LIKE 'Virtua Fighter%'`)).c, 1);
});
