/**
 * Live poller: turns Start.gg Top 8 sets into bettable markets and drives their
 * lifecycle. For each active tournament it resolves each event's finals phase,
 * pulls that phase's sets (all states), and:
 *   state 1 (upcoming, both entrants known) -> ensure an OPEN market
 *   state 2 (in progress)                   -> CLOSE the market (betting stops)
 *   state 3 (completed, has winner)         -> SETTLE the market
 *
 * Scope is Top 8 rounds only. Odds/settlement live in liveMarkets.js.
 *
 * Usage:
 *   node scripts/sync-live.js                 # poll all active tournaments once
 *   node scripts/sync-live.js --all           # ignore active filter (debug)
 */
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });
const db = require('../db/db');
const { startgg } = require('../startggClient');
const lm = require('../liveMarkets');
const { findOrCreatePlayerId } = require('./lib/players');
const { upsertTournamentGame } = require('../futuresMeta');

// startgg() itself has no pacing or retry - every caller is responsible for
// its own. With several tournaments active on a busy day, each needing
// multiple calls (finals phase + history phases + paginated sets), firing
// them back-to-back with zero delay is enough on its own to blow through
// Start.gg's rate limit every single 60s cycle, independent of any other job
// sharing the same budget (confirmed live: every active tournament 429ing in
// the same poll cycle while nothing else was competing for the limit).
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REQ_DELAY_MS = 600;
const MAX_RETRIES = 5;
async function ggRetry(query, vars) {
  for (let attempt = 0; ; attempt++) {
    await sleep(REQ_DELAY_MS);
    try {
      return await startgg(query, vars);
    } catch (err) {
      const status = err?.response?.status;
      if (status === 429 && attempt < MAX_RETRIES) {
        const retryAfter = Number(err?.response?.headers?.['retry-after']);
        const wait = Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : Math.min(30000, 4000 * 2 ** attempt);
        console.log(`[sync-live] 429 rate-limited; waiting ${Math.round(wait / 1000)}s (retry ${attempt + 1}/${MAX_RETRIES})`);
        await sleep(wait);
        continue;
      }
      // A transient network hiccup (axios's own 10s request timeout, or a
      // connection reset) has no `response` at all, so `status` is
      // undefined here - previously fell straight through to the throw
      // below, discarding every page already fetched in a long paginated
      // loop (e.g. fetchHistoryPhaseSets walking 100+ pages for a huge
      // pools round). Confirmed live: a single mid-loop timeout during a
      // manual backfill for CEO 2026's Marvel Tokon: Fighting Souls Round 1
      // (1,860 real sets) aborted the whole fetch with nothing recovered,
      // on two separate attempts in a row.
      const isTransient = status == null && (err?.code === 'ECONNABORTED' || err?.code === 'ETIMEDOUT' || /timeout/i.test(err?.message || ''));
      if (isTransient && attempt < MAX_RETRIES) {
        const wait = Math.min(10000, 1000 * 2 ** attempt);
        console.log(`[sync-live] transient network error (${err.message}); retrying in ${Math.round(wait / 1000)}s (retry ${attempt + 1}/${MAX_RETRIES})`);
        await sleep(wait);
        continue;
      }
      throw err;
    }
  }
}

// The Top 8 lives in an event's FINAL phase (highest phaseOrder). Resolve that
// phase first (LIVE_PHASES), then pull only its sets (PHASE_SETS), paginated —
// so detection holds even for majors whose thousands of pools sets would never
// fit in one page of the event-wide set list.
const LIVE_PHASES = `
query LivePhases($id: ID!) {
  tournament(id: $id) {
    id name
    events {
      id name numEntrants videogame { id name }
      phases { id name phaseOrder }
    }
  }
}`;

const PHASE_SETS = `
query PhaseSets($eventId: ID!, $phaseId: ID!, $page: Int!, $perPage: Int!) {
  event(id: $eventId) {
    id
    sets(page: $page, perPage: $perPage, sortType: STANDARD, filters: { phaseIds: [$phaseId] }) {
      pageInfo { totalPages }
      nodes {
        id state fullRoundText winnerId round
        phaseGroup { id }
        slots {
          entrant { id name seeds { seedNum } participants { images { type url } player { id } } }
          standing { stats { score { value } } }
        }
      }
    }
  }
}`;

const SET_PAGE_SIZE = 50;
const MAX_SET_PAGES = 6; // a Top 8 phase is small; cap to bound a pathological event
// Fallback when a "final phase" isn't actually Top-8-sized — some events run
// their whole bracket as a single un-split "Bracket" phase (no separate
// pools/Top-8), so resolveFinalPhase's only candidate can be much bigger than
// a real Top 8. Confirmed against BAM 16: Guilty Gear Strive, 2XKO, and
// Ultimate Marvel vs Capcom 3 each blew the 1000-object complexity cap at
// SET_PAGE_SIZE (1013-1111 actual) while every other event that day fit fine.
// Keeps `seeds` (unlike history's trim) since this path prices real markets.
const SET_PAGE_SIZE_FALLBACK = 15;
const MAX_SET_PAGES_FALLBACK = 20; // ~300 sets, same ceiling as MAX_SET_PAGES*SET_PAGE_SIZE

// Early rounds (Round 1/2 pools) at big multi-hundred-entrant events blow
// Start.gg's 1000-object query complexity cap at PHASE_SETS' full field
// selection + perPage 50 (confirmed against Evo 2026: every Round 1/2 phase
// failed at ~1050-1250). History tracking doesn't need `seeds` (only the Top
// 8 path's seedOf() reads that), so drop it and fetch smaller pages to stay
// well under the cap even as brackets grow.
const HISTORY_SET_PAGE_SIZE = 15;
// 40 pages (600 sets) turned out not to be enough: confirmed live at CEO
// 2026, Marvel Tokon: Fighting Souls' Round 1 alone had 1,860 real sets (a
// breakout-popularity game drawing a huge pools field) - the cap silently
// truncated fetchHistoryPhaseSets partway through page 40, so ~1,260 of that
// round's results never made it into bracket_history at all, without any
// error or log line marking the gap. 250 pages (3,750 sets) covers that with
// real headroom; the per-request complexity is unchanged (HISTORY_SET_PAGE_SIZE
// stays small), this only lets the SAME loop keep going instead of giving up
// early - each further page still costs latency+a request, but pagination
// already stops itself the moment pageInfo.totalPages is reached.
const MAX_HISTORY_SET_PAGES = 250;
const HISTORY_PHASE_SETS = `
query HistoryPhaseSets($eventId: ID!, $phaseId: ID!, $page: Int!, $perPage: Int!) {
  event(id: $eventId) {
    id
    sets(page: $page, perPage: $perPage, sortType: STANDARD, filters: { phaseIds: [$phaseId] }) {
      pageInfo { totalPages }
      nodes {
        id state fullRoundText winnerId round
        phaseGroup { id }
        slots {
          entrant { id name participants { images { type url } player { id } } }
          standing { stats { score { value } } }
        }
      }
    }
  }
}`;

// Canonical double-elim Top 8: Winners Semi-Final & Final, Losers Quarter-Final,
// Semi-Final & Final, Grand Final (+ reset). Match exact round names after
// normalizing separators so "Quarter-Final" isn't caught by a loose "final".
const TOP8_ROUNDS = [
  /grand final/,          // also covers "grand final reset"
  /winners final/,
  /winners semi final/,
  /losers final/,
  /losers semi final/,
  /losers quarter final/,
];
function isTop8Round(text) {
  const n = (text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return TOP8_ROUNDS.some((re) => re.test(n));
}

// A "Pools" (or "Pool A"/"Pool B"/...) phase collapses into a single synthetic
// "Pools" round in the tracker instead of listing every individual pool round
// — large events can have dozens, and the useful granularity there is "are
// pools done yet," not which specific pool.
function isPoolsPhase(name) {
  return /pool/i.test(name || '');
}

// A tournament can run more than one start.gg *event* for the same videogame
// - e.g. a real qualifier bracket plus an unofficial "Side Event" for the
// same game. Both would otherwise map to our single (tournament, game_id)
// bracket and get merged into one nonsensical view - confirmed against
// "Only The Best 2026", where TEKKEN 8's already-finished "Side Event
// Sunday" Grand Final showed up next to a still-live Winners Semis set from
// the real "TWT Challenger - Saturday" event. Skip these entirely rather
// than trying to track two brackets under one game.
function isSideEvent(name) {
  // "Tekken Ball" is a standard bonus minigame run alongside the real TEKKEN 8
  // bracket at majors (dodgeball-style, not the competitive game) - confirmed
  // at VSFighting XIV merging into the real "TEKKEN 8 (TWT Master Event)"
  // bracket the exact same way "Side Event Sunday" used to (see this
  // function's other test cases): both share the same underlying videogame,
  // which is all set_markets keys on, so its own completed bracket (with its
  // own "Grand Final" round) got tangled into the real tournament's still-live
  // one - showing someone else's minigame champion instead of no champion yet.
  return /side\s+event|community\s+event|tekken\s+ball/i.test(name || '');
}

// Doubles / 2v2 / team events run alongside the singles bracket for the same
// game are a second bracket under the same (tournament, game) key - the same
// tangle as a side event. Real case: Port Priority DX ran "Rivals of Aether II
// Doubles" (24 teams) and "Rivals of Aether II Singles"; Doubles started first
// and was shown as THE Rivals bracket (team names like "Mr. Nice Guy /
// elkiies"), with Singles about to merge into it. A team-format event is only
// skipped when the same game also has a non-team event - games that are
// natively team-based (2XKO duos) with no singles bracket still get tracked.
const TEAM_FORMAT_RE = /\b(doubles|2v2|3v3|duos?|teams?|crews?)\b/i;
const isTeamFormat = (name) => TEAM_FORMAT_RE.test(name || '') && !/\bsingles\b/i.test(name || '');
function isSecondaryTeamEvent(ev, allEvents) {
  if (!isTeamFormat(ev?.name)) return false;
  const vg = ev.videogame?.id;
  return (allEvents || []).some((o) => o !== ev && o.videogame?.id === vg
    && !isTeamFormat(o.name) && !isSideEvent(o.name));
}

// Two (or more) ordinary singles brackets for the same game - e.g. Battle
// Coliseum 2026 ran "Mortal Kombat 1 (Open - 5K Prizepool) - PS5" (31
// entrants) and "Kampeonato Brasileiro Finals - Mortal Kombat 1 - PS5" (an
// 8-player invitational Top 8) - would merge into one (tournament, game)
// bracket like a side event does. Only the biggest one by entrants is
// tracked; ties go to the lowest event id so the choice is stable.
//
// A last chance qualifier never beats the event it qualifies into, however
// many entrants it has: it is usually the BIGGER bracket. Real case: SNK
// World Championship 2026 ran "[LCQ] FATAL FURY: City of the Wolves" (118)
// next to "[Finals] FATAL FURY: City of the Wolves" (34), and likewise for
// KOF XV and SAMURAI SHODOWN - the site tracked the three LCQs and never
// showed the World Championship finals themselves.
const entrants = (e) => Number(e?.numEntrants) || 0;
const isLastChanceQualifier = (name) => /\blcq\b|last[\s-]*chance/i.test(name || '');
function isSmallerDuplicateEvent(ev, allEvents) {
  const vg = ev?.videogame?.id;
  const evLcq = isLastChanceQualifier(ev?.name);
  return (allEvents || []).some((o) => {
    if (o === ev || o.videogame?.id !== vg || isSideEvent(o.name) || isSecondaryTeamEvent(o, allEvents)) return false;
    const oLcq = isLastChanceQualifier(o.name);
    if (oLcq !== evLcq) return evLcq; // the non-LCQ event wins
    return entrants(o) > entrants(ev) || (entrants(o) === entrants(ev) && Number(o.id) < Number(ev.id));
  });
}

// The one event per game that the live poller follows.
function isTrackedEvent(ev, allEvents) {
  return !isSideEvent(ev?.name) && !isSecondaryTeamEvent(ev, allEvents) && !isSmallerDuplicateEvent(ev, allEvents);
}

// Resolves an event's TRUE final phase. Start.gg's own phaseOrder doesn't
// always track chronological/structural order — a later-created "Top 16"
// consolidation phase can end up with a HIGHER phaseOrder than the phase
// literally named "Top 8", even though "Top 8" is the real final stage.
// Confirmed against a real event where "Top 16" (phaseOrder 3) outranked the
// actual "Top 8" phase (phaseOrder 2), which caused the genuine Top 8 bracket
// to be misclassified as pre-Top-8 history instead of the live money market.
//
// The original fix only matched a phase literally named "Top 8", which
// missed the general case: any event whose phases are named "Top N" for
// some N other than 8 (TEKKEN WORLD TOUR events commonly run Top 96 -> Top
// 24 -> Top 12, never a "Top 8") got no match at all and fell through to
// the broken phaseOrder fallback anyway. Confirmed live on VSFighting XIV's
// TEKKEN 8 bracket: phases Bracket/Top 96/Top 24/Top 12 carried phaseOrder
// 1/3/4/2 - the fallback picked "Top 24" (order 4) over the true final
// stage "Top 12" (order 2, the smallest bracket - where Winners
// Semi-Final/Winners Final/Grand Final actually live), so the poller kept
// tracking the wrong, larger phase. The real Top 12 sets it had already
// created (from an earlier cycle that briefly got this right) were then
// never revisited - 3 markets sat open/pending for a week with real bets
// stuck on them, and the tournament kept reading as "live" long after it
// finished, because nothing was left polling the phase with its actual
// unresolved sets.
//
// Generalizes to: among every phase whose name contains "Top N", prefer
// the SMALLEST N (the smallest remaining bracket is definitionally the
// most final stage, regardless of what phaseOrder start.gg assigned it).
// Only falls back to raw phaseOrder when no phase name contains a "Top N"
// pattern at all (e.g. tournaments using bare "Bracket"/"Finals" names,
// the original fallback's actual intended case).
function resolveFinalPhase(phases = []) {
  const withTopN = phases
    .map((p) => ({ phase: p, n: Number((/top\s*(\d+)/i.exec(p.name || '') || [])[1]) }))
    .filter((x) => Number.isFinite(x.n));
  if (withTopN.length) {
    return withTopN.reduce((a, b) => (b.n < a.n ? b : a)).phase;
  }
  return phases.reduce((a, b) => ((b.phaseOrder ?? 0) > (a.phaseOrder ?? 0) ? b : a));
}

// "done" once every set in the round has reported a winner (state 3); "live"
// once at least one set has started (state 2) or finished while others
// haven't; "next" when every set is still state 1 (pending) — start.gg
// generates the full bracket shell, sets and all, long before a tournament's
// early rounds actually start, so without this a freshly-tracked bracket
// would show every future round as "live" from the moment it's first synced.
function classifyRoundStatus(sets = []) {
  if (sets.length > 0 && sets.every((s) => s.state === 3)) return 'done';
  if (sets.some((s) => s.state === 2 || s.state === 3)) return 'live';
  return 'next';
}

// Turns the per-phase set lists from fetchHistoryPhases() into the round
// buckets the tracker displays: every pools phase collapses into one
// synthetic "Pools" group (roundInt: null, phaseOrder = the lowest pools
// phaseOrder seen), while bracket-phase sets group by their own round text
// (start.gg reports the same fullRoundText/round for every set in a round).
function groupSetsIntoRounds(historyPhases = []) {
  const byRoundText = new Map();
  let poolsPhaseOrder = null;

  for (const phase of historyPhases) {
    if (isPoolsPhase(phase.phaseName)) {
      if (poolsPhaseOrder === null || phase.phaseOrder < poolsPhaseOrder) poolsPhaseOrder = phase.phaseOrder;
      const key = 'Pools';
      if (!byRoundText.has(key)) byRoundText.set(key, { roundText: 'Pools', roundInt: null, phaseOrder: phase.phaseOrder, sets: [] });
      byRoundText.get(key).sets.push(...phase.sets);
      continue;
    }
    for (const set of phase.sets) {
      const key = set.fullRoundText || `phase-${phase.phaseOrder}`;
      if (!byRoundText.has(key)) {
        byRoundText.set(key, { roundText: key, roundInt: set.round ?? null, phaseOrder: phase.phaseOrder, sets: [] });
      }
      byRoundText.get(key).sets.push(set);
    }
  }

  const groups = [...byRoundText.values()];
  const pools = groups.find((g) => g.roundText === 'Pools');
  if (pools && poolsPhaseOrder !== null) pools.phaseOrder = poolsPhaseOrder;
  return groups;
}

const seedOf = (entrant) => entrant?.seeds?.[0]?.seedNum ?? null;
// Start.gg only reports a set's score once it's been recorded (usually at
// completion) — during an in-progress set most events never populate this,
// so null here means "unknown," not "0". Keep it null rather than coercing
// to 0, which would paint a fake 0-0 scoreline for the whole match.
const scoreOf = (slot) => {
  const v = slot?.standing?.stats?.score?.value;
  return v == null || v < 0 ? null : v;
};
const isGrandFinal = (text) => (text || '').toLowerCase().includes('grand final');

/**
 * From a phase's sets, pick the Top 8 bracket: the phaseGroup that contains the
 * Grand Final, returned whole so early Winners/Losers rounds (whose names
 * isTop8Round doesn't enumerate) are kept. A dedicated Top 8 phase is small; if
 * the group is unexpectedly large (a single-phase event that bundles the entire
 * bracket) keep only the canonical final rounds. Falls back to round-text
 * matching when no Grand Final is present yet.
 */
const TOP8_MAX_SETS = 16; // a full 8-player double-elim Top 8 is ~14 sets

function selectTop8Sets(phaseSets = []) {
  const byGroup = new Map();
  for (const s of phaseSets) {
    const key = s.phaseGroup?.id ?? 'none';
    if (!byGroup.has(key)) byGroup.set(key, []);
    byGroup.get(key).push(s);
  }
  for (const [, sets] of byGroup) {
    if (sets.some((s) => isGrandFinal(s.fullRoundText))) {
      return sets.length <= TOP8_MAX_SETS ? sets : sets.filter((s) => isTop8Round(s.fullRoundText));
    }
  }
  return phaseSets.filter((s) => isTop8Round(s.fullRoundText));
}

async function findOrCreateGameId(videogame) {
  if (!videogame) return null;
  const existing = await db.getAsync('SELECT id FROM games WHERE startgg_id = ? OR name = ?', [videogame.id, videogame.name]);
  if (existing) return existing.id;
  const res = await db.runAsync('INSERT INTO games (name, startgg_id) VALUES (?, ?)', [videogame.name, videogame.id]);
  return res.lastID;
}

// findOrCreatePlayerId lives in ./lib/players — shared with every other
// ingestion script (see that module's doc comment for why: Entrant.id isn't
// a stable per-person identifier, Participant.player.id is).

/**
 * Process one tournament's events (Start.gg shape). Exposed for testing with a
 * mocked payload. `tRow` is our tournaments row { id, ... }.
 */
async function processTournamentEvents(tRow, events = []) {
  const stats = { opened: 0, closed: 0, settled: 0, skipped: 0 };
  for (const ev of events) {
    const gameId = await findOrCreateGameId(ev.videogame);
    if (!gameId) continue;
    // tournament_games is otherwise only ever populated by the daily
    // upcoming-tournament discovery sync (sync-upcoming.js), off whatever
    // event list start.gg had AT THAT TIME - an event a TO adds later (or
    // one that simply wasn't live yet on the day of discovery) never gets a
    // row, even once this live poller is actively tracking real markets for
    // it. That row is the ONLY thing the game-tab roster (getUpcoming()) and
    // the Future Tournaments entrant count read from - confirmed live on
    // CEO 2026's "Marvel Tokon: Fighting Souls": fully tracked here (real
    // markets, hundreds of bracket_history rows) but invisible as a game tab
    // because tournament_games never had a row for it at all. Cheap/no-op
    // once a row exists (INSERT OR IGNORE), so safe to call every cycle.
    await upsertTournamentGame(tRow.id, gameId);

    // Completed (state 3) sets first, within a single poll cycle: fillBracketSlot's
    // stillActive guard blocks advancing a player into a downstream slot while
    // they still show 'open'/'closed' elsewhere in this tournament. If a
    // just-finished match (e.g. Losers Final) and the pending set it feeds
    // (Grand Final) both show up in the same batch, processing the pending
    // one first would see the winner as still 'closed' from our DB's own
    // not-yet-settled prior state and skip filling them in - stuck until the
    // next poll cycle. Settling the finished match first avoids that race
    // entirely instead of relying on a second cycle to self-heal it.
    const orderedSets = [...selectTop8Sets(ev.sets?.nodes || [])].sort((a, b) => (a.state === 3 ? 0 : 1) - (b.state === 3 ? 0 : 1));
    for (const set of orderedSets) {
      const e0 = set.slots?.[0]?.entrant;
      const e1 = set.slots?.[1]?.entrant;
      const setId = String(set.id);
      const existing = await db.getAsync('SELECT id, state FROM set_markets WHERE startgg_set_id = ?', [setId]);

      if (set.state === 3 && set.winnerId != null) {
        // Covers both "never seen before" (!existing) AND "row exists but one
        // slot is still the TBD sentinel" - a market can be created with only
        // one entrant known (state 1's pending-fill path) and later reported
        // complete before the other slot was ever ready to backfill. Always
        // re-fill both slots from the now-complete set before settling, so a
        // pre-existing-but-incomplete row doesn't get skipped straight to
        // settleMarket (which correctly refuses to settle a still-TBD slot,
        // leaving the market stuck 'pending' forever).
        const notFinal = !existing || (existing.state !== 'settled' && existing.state !== 'void');
        if (notFinal && e0?.id && e1?.id) {
          const phaseGroupId = set.phaseGroup?.id != null ? String(set.phaseGroup.id) : null;
          const p0 = await findOrCreatePlayerId(e0);
          const p1 = await findOrCreatePlayerId(e1);
          if (p0 && p1) {
            await lm.fillBracketSlot({ tournamentId: tRow.id, gameId, startggSetId: setId, roundText: set.fullRoundText, roundInt: set.round ?? null, phaseGroupId, slot: 1, playerId: p0, seed: seedOf(e0), startggEventId: ev.id, startggEventName: ev.name });
            await lm.fillBracketSlot({ tournamentId: tRow.id, gameId, startggSetId: setId, roundText: set.fullRoundText, roundInt: set.round ?? null, phaseGroupId, slot: 2, playerId: p1, seed: seedOf(e1), startggEventId: ev.id, startggEventName: ev.name });
            // Both real slots are known now - resolve any stale preview_*
            // projection for either player before the market moves past
            // 'open' (settleMarket below), since that's the only window a
            // carried-over pick could still land in.
            await lm.resolveStalePreviews({ tournamentId: tRow.id, startggSetId: setId, playerIds: [p0, p1] });
            const fresh = await db.getAsync('SELECT id, state FROM set_markets WHERE startgg_set_id = ?', [setId]);
            if (fresh && fresh.state !== 'settled') {
              const winnerEntrant = set.winnerId === e0.id ? e0 : e1;
              const winnerPid = await findOrCreatePlayerId(winnerEntrant);
              await lm.settleMarket(fresh.id, winnerPid, scoreOf(set.slots[0]), scoreOf(set.slots[1]));
              stats.settled++;
            }
          }
        }
        continue;
      }

      if (set.state === 2) {
        // Only treat a non-void market as "existing" — voided slots mean the
        // poller saw an incomplete set earlier and reset it; treat that the same
        // as "never seen" so we can create + close with the now-known players.
        const activeExisting = existing && existing.state !== 'void' ? existing : null;
        // Live scores from Start.gg — updated on every poll while the set is in progress.
        const p1s = scoreOf(set.slots[0]);
        const p2s = scoreOf(set.slots[1]);
        if (e0?.id && e1?.id) {
          // Always re-fill both slots before closing, even when a market row
          // already exists — it may have been created earlier as 'pending'
          // with only one slot known (this same set at state 1, waiting on
          // its feeder match), and closeMarket only transitions 'open'/
          // 'closed' rows, silently no-oping on a still-'pending' one.
          // Confirmed live: "Only The Best 2026"'s TEKKEN 8 Losers Final
          // stayed stuck showing TBD for its second slot even after Start.gg
          // filled it in and moved the set to state 2, because this branch
          // never called fillBracketSlot again once the market row already
          // existed. fillBracketSlot itself is idempotent for an
          // already-correct slot, so re-filling slot 1 here is harmless.
          const phaseGroupId = set.phaseGroup?.id != null ? String(set.phaseGroup.id) : null;
          const p0 = await findOrCreatePlayerId(e0);
          const p1 = await findOrCreatePlayerId(e1);
          if (p0 && p1) {
            await lm.fillBracketSlot({ tournamentId: tRow.id, gameId, startggSetId: setId, roundText: set.fullRoundText, roundInt: set.round ?? null, phaseGroupId, slot: 1, playerId: p0, seed: seedOf(e0), startggEventId: ev.id, startggEventName: ev.name });
            await lm.fillBracketSlot({ tournamentId: tRow.id, gameId, startggSetId: setId, roundText: set.fullRoundText, roundInt: set.round ?? null, phaseGroupId, slot: 2, playerId: p1, seed: seedOf(e1), startggEventId: ev.id, startggEventName: ev.name });
            // Same reasoning as the state===3 branch above: resolve stale
            // previews while the market is still 'open', before closeMarket
            // locks betting.
            await lm.resolveStalePreviews({ tournamentId: tRow.id, startggSetId: setId, playerIds: [p0, p1] });
            const fresh = await db.getAsync('SELECT id, state FROM set_markets WHERE startgg_set_id = ?', [setId]);
            if (fresh) await lm.closeMarket(fresh.id, p1s, p2s);
            stats.closed++;
          }
        } else if (activeExisting) {
          // One slot is still genuinely TBD (start.gg hasn't reported the
          // other entrant yet) — nothing to fill, just close what we have.
          await lm.closeMarket(activeExisting.id, p1s, p2s);
          stats.closed++;
        }
        continue;
      }

      if (set.state === 1) {
        // Fill each known slot immediately; the market opens once both are real.
        // A set with one entrant (the other still TBD) becomes a pending node.
        const phaseGroupId = set.phaseGroup?.id != null ? String(set.phaseGroup.id) : null;
        let filled = 0;
        const filledPlayerIds = [];
        for (let i = 0; i < 2; i++) {
          const e = set.slots?.[i]?.entrant;
          if (!e?.id) continue;
          const pid = await findOrCreatePlayerId(e);
          if (!pid) continue;
          await lm.fillBracketSlot({
            tournamentId: tRow.id, gameId, startggSetId: setId, roundText: set.fullRoundText,
            roundInt: set.round ?? null, phaseGroupId,
            slot: i + 1, playerId: pid, seed: seedOf(e),
            startggEventId: ev.id, startggEventName: ev.name,
          });
          filled++;
          filledPlayerIds.push(pid);
        }
        if (filledPlayerIds.length) {
          // Resolves (and, when both slots are real and the market is
          // already open, restores) stale preview_* projections for whichever
          // player(s) are known so far — a no-op fallback to refund-only when
          // only one slot is filled here (the market can't be 'open' yet).
          await lm.resolveStalePreviews({ tournamentId: tRow.id, startggSetId: setId, playerIds: filledPlayerIds });
        }
        if (!existing && filled > 0) stats.opened++;
      }
    }
  }
  return stats;
}

/**
 * Writes grouped round data (from groupSetsIntoRounds) into bracket_history —
 * one row per start.gg set, upserted by startgg_set_id. Read-only history:
 * never touches set_markets, odds, or bets. `tRow` is our tournaments row
 * ({ id, ... }); `gameId` is our games.id for this event's videogame.
 */
async function processHistorySets(tRow, gameId, roundGroups = []) {
  for (const group of roundGroups) {
    const currentSetIds = [];
    for (const set of group.sets) {
      const e0 = set.slots?.[0]?.entrant;
      const e1 = set.slots?.[1]?.entrant;
      const setId = String(set.id);
      currentSetIds.push(setId);
      const state = set.state === 3 ? 'completed' : set.state === 2 ? 'in_progress' : 'pending';

      let p0 = null, p1 = null, winnerPid = null;
      if (e0?.id) p0 = await findOrCreatePlayerId(e0);
      if (e1?.id) p1 = await findOrCreatePlayerId(e1);
      if (set.state === 3 && set.winnerId != null) {
        const winnerEntrant = set.winnerId === e0?.id ? e0 : e1;
        if (winnerEntrant) winnerPid = await findOrCreatePlayerId(winnerEntrant);
      }

      const existing = await db.getAsync(
        `SELECT id, round_text, round_int, phase_order, state, player1_id, player2_id, winner_id, player1_score, player2_score
         FROM bracket_history WHERE startgg_set_id = ?`,
        [setId]
      );
      const p1Score = scoreOf(set.slots?.[0]);
      const p2Score = scoreOf(set.slots?.[1]);
      if (existing) {
        // Only touch updated_at when something actually changed. Stamping it
        // on every poll cycle regardless - even for a set that's genuinely
        // never going to resolve further (start.gg simply never finished
        // reporting it, e.g. a DQ'd/abandoned pools match) - kept resetting
        // unresolvedSetsSql's "pending within STALE_PENDING_DAYS" freshness
        // check forever. Confirmed live: CEO 2026 stayed permanently
        // "current" 8+ days after the event ended because a handful of
        // pending Pump it Up Phoenix sets got rewritten identically every
        // 60s cycle, each rewrite resetting the 5-day clock before it could
        // ever expire.
        const changed = existing.round_text !== group.roundText || existing.round_int !== group.roundInt
          || existing.phase_order !== group.phaseOrder || existing.state !== state
          || existing.player1_id !== p0 || existing.player2_id !== p1 || existing.winner_id !== winnerPid
          || existing.player1_score !== p1Score || existing.player2_score !== p2Score;
        if (changed) {
          await db.runAsync(
            `UPDATE bracket_history SET
               round_text=?, round_int=?, phase_order=?, state=?,
               player1_id=?, player2_id=?, winner_id=?, player1_score=?, player2_score=?,
               updated_at=CURRENT_TIMESTAMP
             WHERE startgg_set_id=?`,
            [group.roundText, group.roundInt, group.phaseOrder, state, p0, p1, winnerPid, p1Score, p2Score, setId]
          );
        }
      } else {
        await db.runAsync(
          `INSERT INTO bracket_history
             (tournament_id, game_id, startgg_set_id, round_text, round_int, phase_order,
              state, player1_id, player2_id, winner_id, player1_score, player2_score)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          [tRow.id, gameId, setId, group.roundText, group.roundInt, group.phaseOrder,
            state, p0, p1, winnerPid, p1Score, p2Score]
        );
      }
    }
    // Start.gg occasionally reassigns new set ids to the same logical matches
    // within a round (e.g. a bracket regeneration) — confirmed live against
    // Esports World Cup 2026 FATAL FURY LCQ, where every set in a finished
    // Top 16 round got a fresh id, leaving the old ids stuck at whatever
    // state they were last synced at (usually 'pending', since they were
    // captured before ever being played). Upsert-by-id never removes an id
    // that stops appearing, so a fully finished round kept reading as still
    // in progress (classifyRoundStatus requires every set to be 'completed'
    // to report "done"). Scoped delete — this round, this tournament/game,
    // ids not in the current fetch — so it only clears genuinely stale rows.
    if (currentSetIds.length > 0) {
      const placeholders = currentSetIds.map(() => '?').join(',');
      await db.runAsync(
        `DELETE FROM bracket_history
         WHERE tournament_id = ? AND game_id = ? AND round_text = ?
           AND startgg_set_id NOT IN (${placeholders})`,
        [tRow.id, gameId, group.roundText, ...currentSetIds]
      );
    }
  }
}

/**
 * Pull every set in one phase (paginated). The finals phase is usually small,
 * but not always — an event with no separate pools/Top-8 split runs its
 * entire bracket as one "final" phase, which can be big enough to blow
 * Start.gg's query complexity cap at SET_PAGE_SIZE. On that specific error,
 * drop to SET_PAGE_SIZE_FALLBACK and restart this phase's pagination rather
 * than aborting the whole tournament (see SET_PAGE_SIZE_FALLBACK's comment).
 */
async function fetchPhaseSets(eventId, phaseId) {
  const all = [];
  let perPage = SET_PAGE_SIZE;
  let maxPages = MAX_SET_PAGES;
  for (let page = 1; page <= maxPages; page++) {
    let data;
    try {
      data = await ggRetry(PHASE_SETS, { eventId, phaseId, page, perPage });
    } catch (err) {
      if (perPage === SET_PAGE_SIZE && /query complexity/i.test(err.message)) {
        perPage = SET_PAGE_SIZE_FALLBACK;
        maxPages = MAX_SET_PAGES_FALLBACK;
        all.length = 0;
        page = 0;
        continue;
      }
      throw err;
    }
    const conn = data?.event?.sets;
    const nodes = conn?.nodes || [];
    all.push(...nodes);
    if (nodes.length < perPage || page >= (conn?.pageInfo?.totalPages ?? 1)) break;
  }
  return all;
}

/**
 * Same pagination as fetchPhaseSets, but with the lighter HISTORY_PHASE_SETS
 * query and a much smaller page size — early bracket rounds at huge events
 * (Evo-scale, hundreds of entrants) exceed Start.gg's query complexity cap at
 * the Top 8 path's page size, since history tracking here always requests
 * every non-final phase up front rather than one small finals phase.
 */
async function fetchHistoryPhaseSets(eventId, phaseId) {
  const all = [];
  for (let page = 1; page <= MAX_HISTORY_SET_PAGES; page++) {
    const data = await ggRetry(HISTORY_PHASE_SETS, { eventId, phaseId, page, perPage: HISTORY_SET_PAGE_SIZE });
    const conn = data?.event?.sets;
    const nodes = conn?.nodes || [];
    all.push(...nodes);
    if (nodes.length < HISTORY_SET_PAGE_SIZE || page >= (conn?.pageInfo?.totalPages ?? 1)) break;
  }
  return all;
}

/**
 * The tournament/events/phases shell (no set data yet) - the one piece both
 * fetchActiveEvents and fetchHistoryPhases need. Fetched once per tournament
 * per poll cycle and passed to both, instead of each independently re-issuing
 * this same query - with several tournaments live at once, that duplicate
 * call was itself a meaningful chunk of the request volume triggering
 * start.gg's rate limit.
 */
async function fetchTournamentEvents(startggId) {
  const data = await ggRetry(LIVE_PHASES, { id: startggId });
  return data?.tournament?.events || [];
}

// True once an event's game has at least one tracked set AND none of them
// are still open/closed/pending — i.e. nothing left that could possibly
// change. A big multi-game major (e.g. "Only The Best 2026", 20+ events)
// re-fetching every event's final phase AND every event's pre-Top-8 history
// phases on every 60s cycle is enough call volume on its own to blow through
// Start.gg's rate limit (confirmed live: ggRetry's own 429 backoff comment,
// plus a Grand Final observed stuck 'open' for ~6 hours despite is_live=1
// and a healthy poller, while unrelated games in the same tournament had
// long since settled and had nothing left to say). Skipping events that
// are provably done cuts a large tournament's per-cycle call volume once
// most of its games have finished, leaving the rate-limit budget for
// whatever's actually still live.
async function isGameFullyResolved(tournamentId, startggVideogameId) {
  if (tournamentId == null || startggVideogameId == null) return false;
  const game = await db.getAsync('SELECT id FROM games WHERE startgg_id = ?', [String(startggVideogameId)]);
  if (!game) return false;
  const unresolved = await db.getAsync(
    `SELECT 1 FROM set_markets WHERE tournament_id = ? AND game_id = ? AND state IN ('open','closed','pending')
       AND startgg_set_id NOT LIKE 'preview_%' LIMIT 1`,
    [tournamentId, game.id]
  );
  if (unresolved) return false;
  // Excludes preview_* rows: a projected matchup market that got voided the
  // moment the real bracket appeared elsewhere (fillBracketSlot's preview
  // cleanup) is not evidence the game's real Top 8/finals ever ran. Without
  // this, a game whose ONLY markets were ever void previews reads as "has a
  // row, nothing unresolved" -> permanently marked fully resolved, and this
  // function's caller (fetchActiveEvents) stops fetching its real bracket
  // data forever - even though its actual finals haven't started yet.
  // Confirmed live at VSFighting XIV: 13 of ~15 non-Tekken/Marvel-Tokon games
  // never got real markets because each one's only set_markets rows were
  // void previews, tripping this exact false positive every poll cycle.
  const any = await db.getAsync(
    `SELECT 1 FROM set_markets WHERE tournament_id = ? AND game_id = ? AND startgg_set_id NOT LIKE 'preview_%' LIMIT 1`,
    [tournamentId, game.id]
  );
  return Boolean(any);
}

/**
 * Resolve each event's FINAL phase (highest phaseOrder) and fetch its sets,
 * returning the { id, name, videogame, sets: { nodes } } shape that
 * processTournamentEvents consumes. Targeting the finals phase — instead of the
 * first page of the event-wide set list — is what makes Top 8 detection reliable
 * for large tournaments. Accepts pre-fetched `events` (see fetchTournamentEvents)
 * to avoid a redundant LIVE_PHASES call; fetches its own if omitted. `tournamentId`
 * (our local id, optional) lets already-fully-resolved events skip their fetch
 * entirely — see isGameFullyResolved.
 */
async function fetchActiveEvents(startggId, events = null, tournamentId = null) {
  const evs = events ?? (await fetchTournamentEvents(startggId));
  const out = [];
  for (const ev of evs) {
    if (!isTrackedEvent(ev, evs)) continue;
    if (await isGameFullyResolved(tournamentId, ev.videogame?.id)) continue;
    const phases = ev.phases || [];
    if (phases.length === 0) continue;
    const finalPhase = resolveFinalPhase(phases);
    // One event's fetch failing (even after fetchPhaseSets' own fallback)
    // must not take the other 20+ events at the same tournament down with it
    // — a single oversized side-bracket previously aborted the whole
    // tournament's sync. Skip just this event and let it retry next poll.
    let nodes;
    try {
      nodes = await fetchPhaseSets(ev.id, finalPhase.id);
    } catch (err) {
      console.error(`[sync-live] "${ev.name}" (event ${ev.id}) final phase fetch failed, skipping this event: ${err.message}`);
      continue;
    }
    out.push({ id: ev.id, name: ev.name, videogame: ev.videogame, sets: { nodes } });
  }
  return out;
}

/**
 * Sets from every phase EXCEPT the final one (fetchActiveEvents already
 * covers the final/Top-8 phase for real markets). Read-only — feeds
 * bracket_history via processHistorySets, never set_markets. Returns one
 * entry per non-final phase so groupSetsIntoRounds can tell pools apart from
 * bracket rounds by phaseName. Accepts pre-fetched `events` (see
 * fetchTournamentEvents) to avoid a redundant LIVE_PHASES call; fetches its
 * own if omitted. `tournamentId` (optional) skips already-fully-resolved
 * events the same way fetchActiveEvents does — if the Top-8 is done, the
 * pre-Top-8 rounds that fed into it obviously can't change either.
 */
async function fetchHistoryPhases(startggId, events = null, tournamentId = null) {
  const evs = events ?? (await fetchTournamentEvents(startggId));
  const out = [];
  for (const ev of evs) {
    if (!isTrackedEvent(ev, evs)) continue;
    if (await isGameFullyResolved(tournamentId, ev.videogame?.id)) continue;
    const phases = ev.phases || [];
    if (phases.length < 2) continue; // nothing before the final phase to track
    const finalPhase = resolveFinalPhase(phases);
    for (const phase of phases) {
      if (phase.id === finalPhase.id) continue;
      const nodes = await fetchHistoryPhaseSets(ev.id, phase.id);
      out.push({ eventId: ev.id, videogame: ev.videogame, phaseOrder: phase.phaseOrder ?? 0, phaseName: phase.name, sets: nodes });
    }
  }
  return out;
}

// An ordinary (non-manually-flagged) tournament is only ever picked up here
// via the date window below — nothing in the regular discovery pipeline ever
// sets is_live=1 for it. That window slides with "now", not with the
// tournament's own date, so once "now" passes date+2 the tournament falls out
// of tracking entirely regardless of whether it's actually still running.
// Confirmed live: "BR Kumite - World Warrior 2026 - Brazil 3" (date Jul 15)
// had a Losers Quarter-Final still sitting 'closed' (genuinely in progress)
// on Jul 16, but fell out of the -1/+2 day window as of Jul 17 and sat
// completely un-polled for the next day and a half. Also including any
// tournament with real unresolved sets (liveMarkets.unresolvedSetsSql, the
// same shared "is this actually over" definition used everywhere else) means
// a bracket that simply runs long never gets silently abandoned mid-event.
async function getActiveTournaments() {
  return db.allAsync(
    `SELECT id, name, startgg_id FROM tournaments t
     WHERE startgg_id IS NOT NULL
       AND (is_live = 1
            OR date(date) BETWEEN date('now','-1 day') AND date('now','+2 day')
            OR ${lm.unresolvedSetsSql('sm', 't')})`
  );
}

// Low-frequency safety net (see scheduleStaleMarketReconcile in server.js,
// runs ~daily) — deliberately NOT the same population getActiveTournaments()
// polls every 60s. That query's STALE_PENDING_DAYS cutoff exists on purpose:
// without it, a tournament with a genuinely-abandoned pending set (start.gg
// never finishing a report) would poll forever. But the cutoff has a real
// cost - confirmed live on "KOF XV & SAMSHO at EVO 2026 BYOC": 2 sets
// (Winners Semi-Final, Losers Quarter-Final) were still 'pending' in our DB
// when the tournament aged out of the -1/+2 day and STALE_PENDING_DAYS
// windows, so the 60s poller stopped checking it - even though start.gg
// itself had already recorded real, decisive results for both. They sat
// stuck for a week, with 99 FM in real bets never resolving.
//
// This sweep has no such cutoff: it finds EVERY real (non-preview) market
// still open/closed/pending, however old, and does one direct per-set
// lookup against start.gg rather than re-walking the tournament's whole
// event/phase tree (cheap, and doesn't care whether the tournament still
// "looks live" by any of getActiveTournaments' criteria). Running daily
// instead of every 60s is what makes checking even long-dead tournaments
// affordable - most sets resolve within days and simply stop appearing in
// this query once settled, so the steady-state cost is near zero.
// Pure decision + write step for one stale market, given its DB row and the
// freshly-fetched start.gg `set` object (or null if start.gg no longer has
// it) — separated from the fetch loop below so it's testable with a mocked
// `set` payload the same way processTournamentEvents takes pre-fetched
// `events` rather than calling startgg() itself.
async function reconcileOneStaleMarket(m, set, { eventStillExists = false } = {}) {
  if (!set) {
    // start.gg returns set: null for an id it no longer has. On its own that
    // is too weak to act on, so leave it - unless the caller has confirmed the
    // set's EVENT is still on start.gg, which means the bracket was reset or
    // regenerated and this set id is gone for good. An open/closed market on
    // such a set can never settle, holds the tournament in Happening Now
    // forever (no updatedAt, so the 7-day abandoned rule never fires), and
    // fillBracketSlot's stillActive guard blocks both players from every later
    // set. Real case: World Warrior 2026 - Japan 5's Top 8 was regenerated;
    // the old Winners Semi-Final (inaba vs backn) stayed open, so their new
    // Winners Semi-Final was never created and the Winners Final, Losers
    // Quarter-Final and Grand Final stayed stuck pending with a TBD slot.
    if (eventStillExists && (m.state === 'open' || m.state === 'closed')) {
      await lm.voidMarket(m.id);
      console.log(`[reconcile-stale] voided market ${m.id} (set ${m.startgg_set_id}, "${m.round_text}") - set deleted from start.gg, event still exists`);
      return 'voided';
    }
    return 'skipped';
  }
  const e0 = set.slots?.[0]?.entrant;
  const e1 = set.slots?.[1]?.entrant;
  const p1s = scoreOf(set.slots?.[0]);
  const p2s = scoreOf(set.slots?.[1]);

  // A stale market can still have a TBD slot locally (player_id 0) even when
  // start.gg clearly has both real entrants now - confirmed live on KOF XV &
  // SAMSHO's 2 stuck markets, both genuinely completed on start.gg's side but
  // never settled here because they'd never been backfilled. Always re-fill
  // both slots first when start.gg knows them, exactly like
  // processTournamentEvents' own "always re-fill before closing/settling"
  // step, before deciding what to do with the market.
  if (e0?.id && e1?.id && (set.state === 2 || set.state === 3)) {
    const p0 = await findOrCreatePlayerId(e0);
    const p1 = await findOrCreatePlayerId(e1);
    if (p0 && p1) {
      await lm.fillBracketSlot({
        tournamentId: m.tournament_id, gameId: m.game_id, startggSetId: m.startgg_set_id,
        roundText: m.round_text, roundInt: m.round_int, phaseGroupId: m.phase_group_id,
        slot: 1, playerId: p0,
      });
      await lm.fillBracketSlot({
        tournamentId: m.tournament_id, gameId: m.game_id, startggSetId: m.startgg_set_id,
        roundText: m.round_text, roundInt: m.round_int, phaseGroupId: m.phase_group_id,
        slot: 2, playerId: p1,
      });
    }
  }

  if (set.state === 3 && set.winnerId != null && e0?.id && e1?.id) {
    const winnerEntrant = set.winnerId === e0.id ? e0 : e1;
    const winnerPid = await findOrCreatePlayerId(winnerEntrant);
    await lm.settleMarket(m.id, winnerPid, p1s, p2s);
    console.log(`[reconcile-stale] settled market ${m.id} (set ${m.startgg_set_id}, "${m.round_text}")`);
    return 'settled';
  }
  // Abandoned set: started (or opened) here but start.gg hasn't touched it in
  // ABANDONED_SET_DAYS. Real case: Saltmine League Europe West Finals' Grand
  // Final Reset sat "in progress" 1-1 on start.gg for 13 days because the TO
  // never reported it, pinning the whole tournament in Happening Now. Void
  // (refunds every pick) so the tournament can finish. Only open/closed
  // markets - a 'pending' set was never started, and the poller's own
  // STALE_PENDING_DAYS cutoff already stops it holding a tournament open.
  // Never-played set in a tournament start.gg already calls COMPLETED: it
  // will not be played. Real case: SNK World Championship 2026 ended on Nov 29,
  // but 5 [LCQ] sets nobody needed once the qualifiers were known stayed
  // "not started" in events the organizer never closed. Their open markets
  // kept the whole tournament in Happening Now until the 7-day rule below.
  // Pending markets too: the one TBD Losers Semi-Final there would otherwise
  // hold it live for STALE_PENDING_DAYS. The tournament is over, so nothing
  // can still fill the slot.
  if (['open', 'closed', 'pending'].includes(m.state) && isUnplayedInFinishedTournament(set)) {
    await lm.voidMarket(m.id);
    console.log(`[reconcile-stale] voided market ${m.id} (set ${m.startgg_set_id}, "${m.round_text}") - never played, tournament completed on start.gg`);
    return 'voided';
  }
  if ((m.state === 'open' || m.state === 'closed') && isAbandonedSet(set)) {
    await lm.voidMarket(m.id);
    console.log(`[reconcile-stale] voided abandoned market ${m.id} (set ${m.startgg_set_id}, "${m.round_text}") - no start.gg update in ${ABANDONED_SET_DAYS}+ days`);
    return 'voided';
  }
  if (set.state === 2 && e0?.id && e1?.id) {
    await lm.closeMarket(m.id, p1s, p2s);
    return 'closed';
  }
  return 'skipped'; // still genuinely unresolved on start.gg's own side - nothing to do yet
}

// start.gg tournament state 3 = COMPLETED; set state 1 = not started.
function isUnplayedInFinishedTournament(set, now = Date.now()) {
  const t = set?.event?.tournament;
  if (set?.state !== 1 || Number(t?.state) !== 3) return false;
  return !t.endAt || Number(t.endAt) * 1000 < now; // belt and braces: its end time has passed too
}

const ABANDONED_SET_DAYS = 7;
function isAbandonedSet(set, now = Date.now()) {
  if (set.state === 3 || !set.updatedAt) return false; // completed, or no timestamp to judge by - never guess
  return now - Number(set.updatedAt) * 1000 > ABANDONED_SET_DAYS * 24 * 60 * 60 * 1000;
}

async function reconcileStaleMarkets() {
  const stale = await db.allAsync(
    `SELECT id, state, tournament_id, game_id, startgg_set_id, player1_id, player2_id, round_text, round_int, phase_group_id,
            startgg_event_id
     FROM set_markets
     WHERE state IN ('open','closed','pending')
       AND startgg_set_id GLOB '[0-9]*'` // excludes preview_*/manual-* synthetic ids
  );
  const stats = { checked: stale.length, settled: 0, closed: 0, voided: 0, skipped: 0, errors: 0 };
  for (const m of stale) {
    try {
      const data = await startgg(
        `query { set(id: ${m.startgg_set_id}) {
           state winnerId updatedAt
           event { tournament { state endAt } }
           slots { entrant { id name participants { images { type url } player { id } } } standing { stats { score { value } } } }
         } }`,
        {}
      );
      let eventStillExists = false;
      if (!data.set && (m.state === 'open' || m.state === 'closed') && /^[0-9]+$/.test(String(m.startgg_event_id || ''))) {
        await sleep(REQ_DELAY_MS);
        const ev = await startgg(`query { event(id: ${m.startgg_event_id}) { id } }`, {});
        eventStillExists = !!ev?.event?.id;
      }
      const result = await reconcileOneStaleMarket(m, data.set, { eventStillExists });
      stats[result]++;
    } catch (err) {
      stats.errors++;
      console.error(`[reconcile-stale] set ${m.startgg_set_id} (market ${m.id}) failed: ${err.message}`);
    }
    await sleep(REQ_DELAY_MS);
  }
  if (stale.length) {
    console.log(`[reconcile-stale] checked ${stats.checked}: ${stats.settled} settled, ${stats.closed} closed, ${stats.voided} voided (abandoned), ${stats.skipped} still unresolved, ${stats.errors} error(s)`);
  }
  return stats;
}

async function syncLive({ all = false, tournamentIds = null } = {}) {
  const tournaments = tournamentIds && tournamentIds.length > 0
    ? await db.allAsync(
        `SELECT id, name, startgg_id FROM tournaments WHERE startgg_id IS NOT NULL AND id IN (${tournamentIds.map(() => '?').join(',')})`,
        tournamentIds
      )
    : all
    ? await db.allAsync('SELECT id, name, startgg_id FROM tournaments WHERE startgg_id IS NOT NULL')
    : await getActiveTournaments();
  if (tournaments.length === 0) return { tournaments: 0, opened: 0, closed: 0, settled: 0 };

  const totals = { tournaments: 0, opened: 0, closed: 0, settled: 0 };
  for (const tRow of tournaments) {
    try {
      const tournamentEvents = await fetchTournamentEvents(tRow.startgg_id);
      const events = await fetchActiveEvents(tRow.startgg_id, tournamentEvents, tRow.id);
      const s = await processTournamentEvents(tRow, events);
      totals.tournaments++;
      totals.opened += s.opened; totals.closed += s.closed; totals.settled += s.settled;

      // Read-only round history for pre-Top-8 rounds — separate pass, separate
      // table, never touches set_markets/odds/bets.
      const historyPhases = await fetchHistoryPhases(tRow.startgg_id, tournamentEvents, tRow.id);
      const byGame = new Map();
      for (const phase of historyPhases) {
        const gameId = await findOrCreateGameId(phase.videogame);
        if (!gameId) continue;
        await upsertTournamentGame(tRow.id, gameId); // see the same call in processTournamentEvents for why
        if (!byGame.has(gameId)) byGame.set(gameId, []);
        byGame.get(gameId).push(phase);
      }
      for (const [gameId, phases] of byGame) {
        await processHistorySets(tRow, gameId, groupSetsIntoRounds(phases));
      }
    } catch (err) {
      console.error(`[sync-live] ${tRow.name} (${tRow.startgg_id}) failed: ${err.message}`);
    }
  }
  // Auto-clear is_live for tournaments that have ended, using the shared
  // "unresolved sets" definition (liveMarkets.unresolvedSetsSql) — checked
  // regardless of date, so a same-day major clears the moment its last set
  // settles instead of waiting for its date to become "past" (that lag used
  // to keep finished same-day events out of Past Tournaments). Sharing the
  // helper with getMarkets()'s current/past split keeps is_live from ever
  // drifting out of sync with what the UI considers "over".
  await db.runAsync(`
    UPDATE tournaments
    SET is_live = 0
    WHERE is_live = 1
      AND NOT ${lm.unresolvedSetsSql('sm', 'tournaments')}
  `);

  console.log(`[sync-live] ${totals.tournaments} tournament(s): +${totals.opened} open, ${totals.closed} closed, ${totals.settled} settled`);
  return totals;
}

module.exports = {
  syncLive, processTournamentEvents, fetchActiveEvents, selectTop8Sets, isTop8Round,
  isPoolsPhase, isSideEvent, isSecondaryTeamEvent, isSmallerDuplicateEvent, isTrackedEvent, isGameFullyResolved, resolveFinalPhase, classifyRoundStatus, groupSetsIntoRounds, fetchHistoryPhases, processHistorySets,
  getActiveTournaments, reconcileStaleMarkets, reconcileOneStaleMarket,
};

if (require.main === module) {
  if (process.argv.includes('--reconcile-stale')) {
    reconcileStaleMarkets().then(() => process.exit(0)).catch((e) => { console.error(e.message); process.exit(1); });
  } else {
    const all = process.argv.includes('--all');
    const idsArg = process.argv.find((a) => a.startsWith('--tournament-id='));
    const tournamentIds = idsArg
      ? idsArg.slice('--tournament-id='.length).split(',').map((s) => parseInt(s.trim(), 10)).filter(Number.isFinite)
      : null;
    syncLive({ all, tournamentIds }).then(() => process.exit(0)).catch((e) => { console.error(e.message); process.exit(1); });
  }
}
