const { test } = require('node:test');
const assert = require('node:assert');

// Real case (2026-11-27 tournament reality check): start.gg's "Evo" search
// returned "Evo Singapore 2027 Side Tourneys by Rocket Punch (pending
// approval)" — a 0-entrant third-party SoulCalibur VI page. It passed the
// /^evo\b/ brand regex, and findBrandTournaments only skipped "Community
// Tournaments" pages, so the official Tournaments page listed it as a major
// of its own beside the real Evo Singapore 2027.
const { findBrandTournaments } = require('../../scripts/sync-upcoming');

test('brand search skips side-tourney / pending-approval companion pages but keeps the main event', async () => {
  const fake = async (_query, { name }) => ({
    tournaments: {
      nodes: name === 'Evo' ? [
        { slug: 'tournament/evo-singapore-2027', name: 'Evo Singapore 2027' },
        { slug: 'tournament/evo-singapore-2027-side-tourneys-by-rocket-punch-pending-approval', name: 'Evo Singapore 2027 Side Tourneys by Rocket Punch (pending approval)' },
        { slug: 'tournament/evo-2026-community-tournaments', name: 'Evo 2026 Community Tournaments' },
        { slug: 'tournament/evo-france-2026-side-events', name: 'EVO France 2026 Side Events' },
      ] : [],
    },
  });
  const seen = await findBrandTournaments('q', 0, 1, [1], fake);
  assert.deepStrictEqual([...seen.keys()], ['tournament/evo-singapore-2027']);
});

// Real case (2026-12-11 tournament reality check): "Frosty Faustings Vampire
// Savior 3on3 Teams", a separate start.gg page for a team side event (its one
// event had 0 entrants), passed /^frosty\s+faustings\b/ and was listed as a
// major of its own beside Frosty Faustings XIX 2027, which already runs the
// Vampire Savior singles bracket.
test('brand search skips team-format side-event pages (3on3, 2v2, 5 vs 5)', async () => {
  const fake = async (_query, { name }) => ({
    tournaments: {
      nodes: name === 'Frosty Faustings' ? [
        { slug: 'tournament/frosty-faustings-xix-2027', name: 'Frosty Faustings XIX 2027' },
        { slug: 'tournament/frosty-faustings-vampire-savior-3on3-teams', name: 'Frosty Faustings Vampire Savior 3on3 Teams' },
        { slug: 'tournament/frosty-faustings-2v2', name: 'Frosty Faustings 2v2 Waseda' },
        { slug: 'tournament/frosty-faustings-5-vs-5', name: 'Frosty Faustings 5 vs 5 Crew Battle' },
      ] : [],
    },
  });
  const seen = await findBrandTournaments('q', 0, 1, [1], fake);
  assert.deepStrictEqual([...seen.keys()], ['tournament/frosty-faustings-xix-2027']);
});

// Real case (2026-12-14 tournament reality check): "Evo Singapore 2027 BYOC
// BBCF" (2 entrants) and "EVO Singapore 2027 BYOC SoulCalibur VI" (0 entrants,
// its one event titled "Side Tourney") are separate bring-your-own-console
// side-event pages. Both passed /^evo\b/ and were listed as majors of their
// own beside Evo Singapore 2027.
test('brand search skips BYOC side-event pages', async () => {
  const fake = async (_query, { name }) => ({
    tournaments: {
      nodes: name === 'Evo' ? [
        { slug: 'tournament/evo-singapore-2027', name: 'Evo Singapore 2027' },
        { slug: 'tournament/evo-singapore-2027-byoc-bbcf', name: 'Evo Singapore 2027 BYOC BBCF' },
        { slug: 'tournament/evo-singapore-2027-byoc-soulcalibur-vi', name: 'EVO Singapore 2027 BYOC SoulCalibur VI' },
      ] : [],
    },
  });
  const seen = await findBrandTournaments('q', 0, 1, [1], fake);
  assert.deepStrictEqual([...seen.keys()], ['tournament/evo-singapore-2027']);
});
