const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const os = require('os');
const fs = require('fs');

let db, syncLive, file;

before(async () => {
  file = path.join(os.tmpdir(), `mm-bh-${process.pid}-${Math.random().toString(36).slice(2)}.db`);
  process.env.DATABASE_PATH = file;
  delete require.cache[require.resolve('../../db/db')];
  delete require.cache[require.resolve('../../scripts/sync-live')];
  db = require('../../db/db');
  syncLive = require('../../scripts/sync-live');
  // db/db.js's own boot process already creates bracket_history (IF NOT
  // EXISTS) as soon as require('../../db/db') runs above — match that here
  // so this doesn't collide with it.
  await db.runAsync(`CREATE TABLE IF NOT EXISTS bracket_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT, tournament_id INTEGER, game_id INTEGER,
    startgg_set_id TEXT UNIQUE, round_text TEXT, round_int INTEGER, phase_order INTEGER,
    state TEXT, player1_id INTEGER, player2_id INTEGER, winner_id INTEGER,
    player1_score INTEGER, player2_score INTEGER, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  await db.runAsync(`CREATE TABLE set_markets (id INTEGER PRIMARY KEY, startgg_set_id TEXT, state TEXT)`);
  await db.runAsync(`CREATE TABLE players (id INTEGER PRIMARY KEY, name TEXT, country TEXT, startgg_id TEXT, photo_url TEXT)`);
});

beforeEach(async () => {
  await db.runAsync('DELETE FROM bracket_history');
  await db.runAsync('DELETE FROM set_markets');
  await db.runAsync('DELETE FROM players');
});

after(() => { try { fs.unlinkSync(file); } catch { /* ignore */ } });

test('isPoolsPhase matches common pools phase names, case-insensitively', () => {
  assert.equal(syncLive.isPoolsPhase('Pools'), true);
  assert.equal(syncLive.isPoolsPhase('Pool A'), true);
  assert.equal(syncLive.isPoolsPhase('pool b'), true);
  assert.equal(syncLive.isPoolsPhase('Winners Round 1'), false);
  assert.equal(syncLive.isPoolsPhase('Top 8'), false);
  assert.equal(syncLive.isPoolsPhase(undefined), false);
  assert.equal(syncLive.isPoolsPhase(''), false);
});

test('isSideEvent matches side/community events and rejects the real bracket, case-insensitively', () => {
  // Real-world case: "Only The Best 2026" ran both of these for TEKKEN 8 -
  // the tracker used to merge them into one nonsensical bracket (a finished
  // Grand Final next to a still-live Winners Semis set) since it only keyed
  // sets by (tournament, game), not by event.
  assert.equal(syncLive.isSideEvent('TEKKEN 8 - Side Event Sunday'), true);
  assert.equal(syncLive.isSideEvent('side event'), true);
  assert.equal(syncLive.isSideEvent('Community Event: Melee Doubles'), true);
  assert.equal(syncLive.isSideEvent('TEKKEN 8 - TWT Challenger - Saturday'), false);
  assert.equal(syncLive.isSideEvent('Street Fighter 6'), false);
  assert.equal(syncLive.isSideEvent(undefined), false);
  // Real-world case: VSFighting XIV ran "TEKKEN BALL (hosted by DQRetro)" - a
  // bonus minigame, same videogame as the real "TEKKEN 8 (TEKKEN WORLD TOUR
  // 2026 MASTER EVENT)" bracket - and its own completed bracket merged into
  // the real tournament's still-in-progress one, crowning the minigame's
  // winner as if they'd won the actual Tekken 8 tournament.
  assert.equal(syncLive.isSideEvent('TEKKEN BALL (hosted by DQRetro)'), true);
  assert.equal(syncLive.isSideEvent('TEKKEN 8 (TEKKEN WORLD TOUR 2026 MASTER EVENT)'), false);
});

test('resolveFinalPhase prefers a phase literally named "Top 8" over the highest phaseOrder', () => {
  // Real-world quirk: a later-created "Top 16" consolidation phase can end
  // up with a higher phaseOrder than the phase actually named "Top 8", even
  // though "Top 8" is the true final stage.
  const phases = [
    { id: 1, name: 'Bracket Play', phaseOrder: 1 },
    { id: 2, name: 'Top 8', phaseOrder: 2 },
    { id: 3, name: 'Top 16', phaseOrder: 3 },
  ];
  assert.equal(syncLive.resolveFinalPhase(phases).id, 2);
});

test('resolveFinalPhase matches "Top 8" case-insensitively and with no space', () => {
  assert.equal(syncLive.resolveFinalPhase([
    { id: 1, name: 'Pools', phaseOrder: 1 },
    { id: 2, name: 'top8', phaseOrder: 2 },
  ]).id, 2);
});

test('resolveFinalPhase falls back to highest phaseOrder when no phase is named "Top 8"', () => {
  assert.equal(syncLive.resolveFinalPhase([
    { id: 1, name: 'Pools', phaseOrder: 1 },
    { id: 2, name: 'Bracket', phaseOrder: 2 },
  ]).id, 2);
});

test('resolveFinalPhase prefers the smallest "Top N" bracket over phaseOrder for any N, not just 8', () => {
  // Real production bug (VSFighting XIV's TEKKEN 8 bracket): TEKKEN WORLD
  // TOUR events run Top 96 -> Top 24 -> Top 12, never a phase literally
  // named "Top 8" - the old name-only check found no match and fell back
  // to phaseOrder, which start.gg had scrambled (1/3/4/2) so "Top 24"
  // (order 4) outranked the true final stage "Top 12" (order 2). The
  // smallest-N heuristic must pick "Top 12" regardless of phaseOrder.
  const phases = [
    { id: 1, name: 'Bracket', phaseOrder: 1 },
    { id: 2, name: 'Top 12', phaseOrder: 2 },
    { id: 3, name: 'Top 96', phaseOrder: 3 },
    { id: 4, name: 'Top 24', phaseOrder: 4 },
  ];
  assert.equal(syncLive.resolveFinalPhase(phases).id, 2);
});

test('resolveFinalPhase picks the smallest Top N even when it also has the lowest phaseOrder', () => {
  assert.equal(syncLive.resolveFinalPhase([
    { id: 1, name: 'Top 8', phaseOrder: 1 },
    { id: 2, name: 'Top 32', phaseOrder: 2 },
  ]).id, 1);
});

test('classifyRoundStatus: done when every set is state 3, live once any set has started, next when none have', () => {
  assert.equal(syncLive.classifyRoundStatus([{ state: 3 }, { state: 3 }]), 'done');
  assert.equal(syncLive.classifyRoundStatus([{ state: 3 }, { state: 2 }]), 'live');
  assert.equal(syncLive.classifyRoundStatus([{ state: 2 }, { state: 1 }]), 'live');
  // A pre-generated bracket shell reports every future round's sets as state 1
  // (pending) long before they start - that must read as "next", not "live".
  assert.equal(syncLive.classifyRoundStatus([{ state: 1 }, { state: 1 }]), 'next');
  assert.equal(syncLive.classifyRoundStatus([]), 'next');
});

test('groupSetsIntoRounds: collapses pools phases into one "Pools" group', () => {
  const phases = [
    { eventId: 1, phaseOrder: 1, phaseName: 'Pool A', sets: [{ id: 's1', state: 3, fullRoundText: 'Pool A Round 1', round: 1 }] },
    { eventId: 1, phaseOrder: 1, phaseName: 'Pool B', sets: [{ id: 's2', state: 2, fullRoundText: 'Pool B Round 1', round: 1 }] },
    { eventId: 1, phaseOrder: 2, phaseName: 'Bracket', sets: [{ id: 's3', state: 1, fullRoundText: 'Winners Round 1', round: 1 }] },
  ];
  const groups = syncLive.groupSetsIntoRounds(phases);
  const pools = groups.find((g) => g.roundText === 'Pools');
  assert.ok(pools, 'expected a single Pools group');
  assert.equal(pools.sets.length, 2);
  assert.equal(pools.roundInt, null);
  assert.equal(pools.phaseOrder, 1);

  const bracket = groups.find((g) => g.roundText === 'Winners Round 1');
  assert.ok(bracket);
  assert.equal(bracket.sets.length, 1);
  assert.equal(bracket.roundInt, 1);
});

test('groupSetsIntoRounds: bracket-phase sets group by round text, not individually per set', () => {
  const phases = [
    {
      eventId: 1, phaseOrder: 2, phaseName: 'Bracket',
      sets: [
        { id: 's1', state: 3, fullRoundText: 'Winners Round 1', round: 1 },
        { id: 's2', state: 3, fullRoundText: 'Winners Round 1', round: 1 },
        { id: 's3', state: 1, fullRoundText: 'Winners Round 2', round: 2 },
      ],
    },
  ];
  const groups = syncLive.groupSetsIntoRounds(phases);
  assert.equal(groups.length, 2);
  const r1 = groups.find((g) => g.roundText === 'Winners Round 1');
  assert.equal(r1.sets.length, 2);
});

test('processHistorySets writes one bracket_history row per set, never touching set_markets', async () => {
  const roundGroup = {
    roundText: 'Winners Round 1', roundInt: 1, phaseOrder: 2,
    sets: [{
      id: 'hset1', state: 3, fullRoundText: 'Winners Round 1', round: 1,
      winnerId: 'e1',
      slots: [
        { entrant: { id: 'e1', name: 'GranTODAKAI', seeds: [{ seedNum: 1 }] }, standing: { stats: { score: { value: 3 } } } },
        { entrant: { id: 'e2', name: 'Alioune', seeds: [{ seedNum: 17 }] }, standing: { stats: { score: { value: 1 } } } },
      ],
    }],
  };

  await syncLive.processHistorySets({ id: 1 }, 10, [roundGroup]);

  const rows = await db.allAsync('SELECT * FROM bracket_history');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].startgg_set_id, 'hset1');
  assert.equal(rows[0].round_text, 'Winners Round 1');
  assert.equal(rows[0].state, 'completed');
  assert.equal(rows[0].player1_score, 3);
  assert.equal(rows[0].player2_score, 1);

  const marketRows = await db.allAsync('SELECT * FROM set_markets');
  assert.equal(marketRows.length, 0, 'processHistorySets must never write to set_markets');
});

test('processHistorySets removes stale rows for a round whose set ids start.gg no longer reports', async () => {
  // Confirmed live against Esports World Cup 2026 FATAL FURY LCQ: a bracket
  // regeneration reassigned new start.gg set ids to the same logical Top 16
  // matches, leaving the old ids stuck at 'pending' in bracket_history
  // forever (upsert-by-id never deletes an id that stops appearing), so a
  // fully finished round kept reading as unfinished — status stuck "live"
  // instead of "done" because not every stored set for the round was 'done'.
  await db.runAsync(
    `INSERT INTO bracket_history (tournament_id, game_id, startgg_set_id, round_text, round_int, phase_order, state)
     VALUES (1, 10, 'orphaned-old-id', 'Winners Quarter-Final', 1, 2, 'pending')`
  );

  const roundGroup = {
    roundText: 'Winners Quarter-Final', roundInt: 1, phaseOrder: 2,
    sets: [{
      id: 'fresh-current-id', state: 3, fullRoundText: 'Winners Quarter-Final', round: 1,
      winnerId: 'e1',
      slots: [
        { entrant: { id: 'e1', name: 'Gummy', seeds: [{ seedNum: 1 }] }, standing: { stats: { score: { value: 2 } } } },
        { entrant: { id: 'e2', name: 'Alioune', seeds: [{ seedNum: 8 }] }, standing: { stats: { score: { value: 0 } } } },
      ],
    }],
  };

  await syncLive.processHistorySets({ id: 1 }, 10, [roundGroup]);

  const rows = await db.allAsync(
    `SELECT startgg_set_id, state FROM bracket_history WHERE tournament_id = 1 AND game_id = 10 AND round_text = 'Winners Quarter-Final'`
  );
  assert.equal(rows.length, 1, 'the orphaned set id should be removed, leaving only the current one');
  assert.equal(rows[0].startgg_set_id, 'fresh-current-id');
  assert.equal(rows[0].state, 'completed');
});

test('processHistorySets does not bump updated_at when re-writing an unchanged row', async () => {
  // Reproduces a real production bug found at CEO 2026: a handful of pool
  // sets never got a final report from start.gg (abandoned/DQ'd matches),
  // so every 60s poll cycle re-wrote the identical 'pending' row - each
  // rewrite reset updated_at to "now", which kept unresolvedSetsSql's
  // "pending within STALE_PENDING_DAYS" freshness check from ever expiring.
  // The tournament stayed permanently "current" over a week after it ended.
  const roundGroup = {
    roundText: 'Round 3', roundInt: null, phaseOrder: 0,
    sets: [{
      id: 'stuck-pool-set', state: 1, fullRoundText: 'Round 3', round: null,
      winnerId: null,
      slots: [
        { entrant: { id: 'e1', name: 'PlayerA', seeds: [{ seedNum: 1 }] }, standing: { stats: { score: { value: null } } } },
        { entrant: { id: 'e2', name: 'PlayerB', seeds: [{ seedNum: 2 }] }, standing: { stats: { score: { value: null } } } },
      ],
    }],
  };

  await syncLive.processHistorySets({ id: 1 }, 10, [roundGroup]);
  await db.runAsync(
    `UPDATE bracket_history SET updated_at = datetime('now', '-10 days') WHERE startgg_set_id = 'stuck-pool-set'`
  );
  const before = await db.getAsync(`SELECT updated_at FROM bracket_history WHERE startgg_set_id = 'stuck-pool-set'`);

  // A later poll cycle re-fetches the exact same unresolved set from
  // start.gg - identical data, nothing to actually update.
  await syncLive.processHistorySets({ id: 1 }, 10, [roundGroup]);

  const after = await db.getAsync(`SELECT updated_at FROM bracket_history WHERE startgg_set_id = 'stuck-pool-set'`);
  assert.equal(after.updated_at, before.updated_at, 'a no-op re-write must not reset the staleness clock');
});


test('a doubles/2v2 event is skipped when the same game also has a singles event', () => {
  // Real case: Port Priority DX - "Rivals of Aether II Doubles" started before
  // "Rivals of Aether II Singles" and was tracked as THE Rivals bracket.
  const roa = { id: 33602 }, melee = { id: 1 }, xko = { id: 64423 };
  const evs = [
    { name: 'Rivals of Aether II Doubles', videogame: roa },
    { name: 'Rivals of Aether II Singles', videogame: roa },
    { name: 'Melee Doubles', videogame: melee },
    { name: 'Melee Singles', videogame: melee },
    { name: 'TEKKEN 8 2v2 Waseda Team Tournament', videogame: { id: 49783 } },
    { name: 'TEKKEN 8', videogame: { id: 49783 } },
    // Natively team-based game with no singles bracket: still tracked.
    { name: '2XKO Duos', videogame: xko },
  ];
  const skipped = evs.filter((e) => syncLive.isSecondaryTeamEvent(e, evs)).map((e) => e.name);
  assert.deepEqual(skipped, ['Rivals of Aether II Doubles', 'Melee Doubles', 'TEKKEN 8 2v2 Waseda Team Tournament']);
  // "singles and duos" mixed-mode events are not team-only.
  assert.equal(syncLive.isSecondaryTeamEvent({ name: '2XKO mixed mode (singles and duos)', videogame: xko },
    [{ name: '2XKO mixed mode (singles and duos)', videogame: xko }, { name: '2XKO Singles', videogame: xko }]), false);
});

test('two ordinary brackets for one game: only the one with the most entrants is tracked', () => {
  // Real case (#14): Battle Coliseum 2026 ran an MK1 open bracket and a
  // separate 8-player "Kampeonato Brasileiro Finals" MK1 Top 8; both landed
  // in the same MK1 tab.
  const mk1 = { id: 48599 }, sf6 = { id: 43868 };
  const evs = [
    { id: 1635587, name: 'Mortal Kombat 1 (Open - 5K Prizepool) - PS5', numEntrants: 31, videogame: mk1 },
    { id: 1635637, name: 'Kampeonato Brasileiro Finals - Mortal Kombat 1 - PS5', numEntrants: 8, videogame: mk1 },
    { id: 1635500, name: 'MK1 Side Event', numEntrants: 64, videogame: mk1 }, // side events never win
    { id: 1635600, name: 'Street Fighter 6', numEntrants: 134, videogame: sf6 },
  ];
  const tracked = evs.filter((e) => syncLive.isTrackedEvent(e, evs)).map((e) => e.id);
  assert.deepEqual(tracked, [1635587, 1635600]);
  // Unknown entrant counts (or a tie) fall back to the lowest event id, so exactly one is kept.
  const tie = [{ id: 9, name: 'A', videogame: mk1 }, { id: 5, name: 'B', videogame: mk1 }];
  assert.deepEqual(tie.filter((e) => syncLive.isTrackedEvent(e, tie)).map((e) => e.id), [5]);
});

test('a last chance qualifier never outranks the event it feeds, even with more entrants', () => {
  // Real case: SNK World Championship 2026 - each LCQ had 3-4x the entrants
  // of its [Finals] event, so the finals were never tracked at all.
  const ff = { id: 73221 }, kof = { id: 36963 }, sam = { id: 3 };
  const evs = [
    { id: 1705661, name: '[LCQ] FATAL FURY: City of the Wolves', numEntrants: 118, videogame: ff },
    { id: 1705746, name: '[LCQ] The King of Fighters XV', numEntrants: 94, videogame: kof },
    { id: 1758031, name: '[Finals] FATAL FURY: City of the Wolves', numEntrants: 34, videogame: ff },
    { id: 1758032, name: '[Finals] The King of Fighters XV', numEntrants: 37, videogame: kof },
    { id: 1705687, name: 'SAMURAI SHODOWN Last Chance Qualifier', numEntrants: 61, videogame: sam }, // only event for its game
  ];
  const tracked = evs.filter((e) => syncLive.isTrackedEvent(e, evs)).map((e) => e.id);
  assert.deepEqual(tracked, [1758031, 1758032, 1705687]);
});
