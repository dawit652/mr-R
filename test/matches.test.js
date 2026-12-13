import test from 'node:test';
import assert from 'node:assert/strict';
import {
    MATCH_LIST_PATHS, NO_SEQUENCE, countriesOf, isReadSport, leagueCatalogue, leaguesOf, listEvent, listEvents, matchListPaths, matchView, mergeLists,
    namedEvent, namesOf, sequencesOf, sportNamesOf, upcomingEvents, upcomingMatches,
} from '../matches.js';

// Shapes as meribets sent them on 12 Dec 2026 (pc/AD009/6046, lc/AD009, pc/AD017/1 - AD020, pc/AD023, pc/AD024): a
// pre-match list is keyed by event id, the live list is an array; outrights (AJ true) are not matches.
const KICKOFF = 1_797_091_200_000; // 2026-12-12T16:00:00Z
const H = 3_600_000;
const prematch = (id, sport, league, country, hoursAhead, home, away, extra = {}) => ({
    AA: id, AB: sport, AC: league, AD: country, AE: 1, AI: KICKOFF + hoursAhead * H, AJ: false, AQ: home, AR: away, AT: `League ${league}`, ...extra,
});
const list = {
    Status: 1,
    Data: {
        23387260: { AA: 23387260, AB: 6046, AC: 22109, AE: 1, AI: KICKOFF + 24 * H, AJ: true, AQ: 'World Cup 2027', AT: 'World Cup. Outright' },
        31447631: prematch(31447631, 6046, 564, 97257, 3, 'Manchester City', 'Bradford City', { AT: 'EFL Cup', AF: 101, AG: 102, AH: 433, AL: 4 }),
        31447632: prematch(31447632, 6046, 564, 97257, 1, 'Arsenal', 'Chelsea'),
        31447633: prematch(31447633, 154830, 1421, 9722, 2, 'VBK Klagenfurt', 'TSV Hartberg'),
        31447634: prematch(31447634, 6046, 1913, 97117, 1, 'Foggia', 'Team Altamura'),
        31447635: { ...prematch(31447635, 6046, 1913, 97117, -1, 'Started', 'Already'), AE: 2 },
        31447636: prematch(31447636, 6046, 1913, 97117, 48, 'Far', 'Ahead'),
    },
};
const sportNames = new Map([[6046, 'Football'], [154830, 'Volleyball']]);

test('an event of a match list is read into plain fields; outrights and events without an id are not matches', () => {
    assert.deepEqual(listEvent(list.Data[31447631]), {
        id: 31447631, sportId: 6046, leagueId: 564, countryId: 97257, state: 1, homeId: 101, awayId: 102,
        home: 'Manchester City', away: 'Bradford City', league: 'EFL Cup', kickoffMs: KICKOFF + 3 * H, markets: 433, bets: 4, score: null,
    });
    assert.equal(listEvent(list.Data[23387260]), null, 'outright');
    for (const notOne of [null, 'x', {}, { AA: 'abc' }]) assert.equal(listEvent(notOne), null);
    assert.deepEqual(listEvent({ AA: '7', AQ: ' Home ', AI: 0 }), {
        id: 7, sportId: null, leagueId: null, countryId: null, state: null, homeId: null, awayId: null, home: 'Home', away: null, league: null, kickoffMs: null,
        markets: null, bets: null, score: null,
    });
});

test('a list is an array or keyed by event id; any other answer is refused', () => {
    assert.equal(listEvents(list).length, 7);
    assert.equal(listEvents({ Status: 1, Data: [list.Data[31447631]] }).length, 1);
    for (const bad of [null, {}, { Status: 0, Data: [] }, { Status: 1, Data: null }, { Status: 1, Data: 'x' }]) {
        assert.throws(() => listEvents(bad), /answered no match list/);
    }
});

test('the pre-match lists are merged as the site merges them: by id, the later list winning; one with no list is left out', () => {
    // The site's pages: bindPrematchEvents([6046, 0]) - football's list, then every other sport's (12 Dec 2026).
    assert.deepEqual(MATCH_LIST_PATHS, ['/pc/AD009/6046', '/pc/AD009/0']);
    const football = { Status: 1, Data: { 31447632: list.Data[31447632], 31447634: list.Data[31447634] } };
    const rest = {
        Status: 1,
        Data: { 31447633: list.Data[31447633], 31447634: { ...list.Data[31447634], AQ: 'Foggia Calcio' } }, // in both: this copy wins
    };
    const merged = mergeLists([football, rest]);
    assert.equal(merged.Status, 1);
    assert.deepEqual(merged.Data.map((e) => [e.AA, e.AQ]).sort(), [[31447632, 'Arsenal'], [31447633, 'VBK Klagenfurt'], [31447634, 'Foggia Calcio']]);
    assert.deepEqual(upcomingMatches(merged, { sportNames }).sports, [{ id: 6046, name: 'Football', matches: 2 }, { id: 154830, name: 'Volleyball', matches: 1 }]);
    assert.equal(mergeLists([{ Status: 0, Data: null }, rest]).Data.length, 2); // football's refused: the rest still comes
    assert.throws(() => mergeLists([{ Status: 0 }, { Status: 2, Data: {} }]), /answered no match list \(Status 0\)/);
    assert.throws(() => mergeLists([]), /answered no match list \(Status null\)/);
});

test('SPORTS: only the lists that hold the sports read are asked for, and only their matches are kept', () => {
    assert.deepEqual(matchListPaths(), ['/pc/AD009/6046', '/pc/AD009/0'], 'null: every sport, both lists');
    assert.deepEqual(matchListPaths([6046]), ['/pc/AD009/6046'], "football only: never the other sports' list");
    assert.deepEqual(matchListPaths([154830]), ['/pc/AD009/0']);
    assert.deepEqual(matchListPaths([154830, 6046]), ['/pc/AD009/6046', '/pc/AD009/0'], "in the site's order");
    assert.equal(isReadSport(154830, null), true);
    assert.equal(isReadSport(154830, [6046]), false);
    assert.equal(isReadSport(null, [6046]), false, 'a match of no known sport is of none read');
    const football = { Status: 1, Data: { 31447632: list.Data[31447632] } };
    const rest = { Status: 1, Data: [list.Data[31447633], { ...list.Data[31447634], AB: 6046 }, { AA: 31447699, AQ: 'No sport', AR: 'Given' }] };
    const ids = (sports) => mergeLists([football, rest], sports).Data.map((e) => e.AA).sort();
    assert.deepEqual(ids([6046]), [31447632, 31447634], "football, whichever list it came in; volleyball's and the sportless match left out");
    assert.deepEqual(ids([154830]), [31447633]);
    assert.deepEqual(ids(null), [31447632, 31447633, 31447634, 31447699]);
    assert.deepEqual(mergeLists([football], [154830]), { Status: 1, Data: [] }, 'a list of none of them reads as an empty list, not as no list');
});

test('sport names come from /pc/AD017/<language>', () => {
    assert.deepEqual([...sportNamesOf({ Status: 1, Data: { 6046: 'Football', 154830: ' Volleyball ', x: 'Bad', 9: '' } })],
        [[6046, 'Football'], [154830, 'Volleyball']]);
    assert.equal(sportNamesOf({ Status: 0 }).size, 0);
    assert.equal(sportNamesOf(null).size, 0);
});

test('upcoming matches: not started, no outrights, by kickoff, with sport names and counts per sport', () => {
    const page = upcomingMatches(list, { sportNames });
    assert.deepEqual(page.matches.map((m) => m.id), [31447632, 31447634, 31447633, 31447631, 31447636], 'by kickoff, then id');
    assert.equal(page.total, 5);
    assert.equal(page.more, false);
    assert.deepEqual(page.matches[3], {
        id: 31447631, sportId: 6046, sport: 'Football', leagueId: 564, league: 'EFL Cup', countryId: 97257, country: null,
        homeId: 101, home: 'Manchester City', awayId: 102, away: 'Bradford City', kickoff: '2026-12-12T19:00:00.000Z',
    });
    assert.deepEqual(page.sports, [{ id: 6046, name: 'Football', matches: 4 }, { id: 154830, name: 'Volleyball', matches: 1 }]);
    assert.equal(upcomingMatches(list).matches[0].sport, null, 'no names known: null');
});

test('upcoming matches: filters by sport, league, country and kickoff time; pages with limit and offset', () => {
    const ids = (opts) => upcomingMatches(list, { sportNames, ...opts }).matches.map((m) => m.id);
    assert.deepEqual(ids({ sportId: 154830 }), [31447633]);
    assert.deepEqual(ids({ leagueId: 564 }), [31447632, 31447631]);
    assert.deepEqual(ids({ countryId: 97117 }), [31447634, 31447636]);
    assert.deepEqual(ids({ fromMs: KICKOFF + 2 * H, toMs: KICKOFF + 24 * H }), [31447633, 31447631]);
    assert.deepEqual(ids({ sportId: 999 }), []);
    const windowed = upcomingMatches(list, { sportNames, toMs: KICKOFF + 2 * H });
    assert.deepEqual(windowed.sports, [{ id: 6046, name: 'Football', matches: 2 }, { id: 154830, name: 'Volleyball', matches: 1 }],
        'counts per sport follow the time range, not the sport filter');
    const first = upcomingMatches(list, { sportNames, limit: 2 });
    assert.deepEqual([first.total, first.offset, first.more, first.matches.length], [5, 0, true, 2]);
    const last = upcomingMatches(list, { sportNames, limit: 2, offset: 4 });
    assert.deepEqual([last.more, last.matches.map((m) => m.id)], [false, [31447636]]);
});

test('a match without a kickoff comes last, and is left out once a time range is asked for', () => {
    const withUnknown = { Status: 1, Data: [...Object.values(list.Data), { AA: 5, AB: 6046, AE: 1, AQ: 'No', AR: 'Time' }] };
    const all = upcomingMatches(withUnknown).matches;
    assert.equal(all[all.length - 1].id, 5);
    assert.equal(all[all.length - 1].kickoff, null);
    assert.equal(upcomingMatches(withUnknown, { fromMs: 0 }).matches.some((m) => m.id === 5), false);
});

// The site's name lists (12 Dec 2026): display names by id (AD017-AD020), the country list (AD023) and the league
// catalogue (AD024, with duplicates, no sport or country).
const ad018 = { Status: 1, Data: {} };
const ad019 = { Status: 1, Data: { 564: 'Carabao Cup', 1421: 'Austrian Volley League' } };
const ad020 = { Status: 1, Data: { 101: 'Man City', 102: 'Bradford' } };
const ad023 = {
    Status: 1,
    Data: {
        971: { AA: 971, AB: 'World', AC: 1, AD: 'wd' }, 97257: { AA: 97257, AB: 'England', AC: 2, AD: 'en' },
        9722: { AA: 9722, AB: 'Austria', AC: 3, AD: 'at' }, 97117: { AA: 97117, AB: 'Italy', AC: 4, AD: 'it' },
    },
};
const ad024 = {
    Status: 1,
    Data: [
        { AA: 564, AB: 'EFL Cup', AC: 1 }, { AA: 1913, AB: 'Serie C', AC: 2 }, { AA: 564, AB: 'EFL Cup (again)', AC: 9 },
        { AA: 545, AB: 'La Liga', AC: 3 }, { AA: 999, AB: '', AC: 4 }, { AA: 'x', AB: 'Bad' }, null, { AA: 999, AB: 'Late Name', AC: 5 },
    ],
};
const names = () => ({
    sports: sportNames, countries: countriesOf(ad023, ad018), leagues: namesOf(ad019), teams: namesOf(ad020), catalogue: leagueCatalogue(ad024),
});

test('name lists: id -> display name; anything that is not one reads as no names', () => {
    assert.equal(sportNamesOf, namesOf, 'sport names are a name list like the others');
    assert.deepEqual([...namesOf(ad020)], [[101, 'Man City'], [102, 'Bradford']]);
    assert.equal(namesOf(ad018).size, 0, 'empty, as the site sends it today');
    for (const bad of [null, 'x', { Status: 0, Data: { 1: 'a' } }, { Status: 1, Data: ['a'] }, { Status: 1, Data: null }]) assert.equal(namesOf(bad).size, 0);
});

test("countries: AD018's display name wins, else AD023's name", () => {
    assert.deepEqual([...countriesOf(ad023, ad018)], [[971, 'World'], [9722, 'Austria'], [97117, 'Italy'], [97257, 'England']]);
    const shown = countriesOf(ad023, { Status: 1, Data: { 97257: 'England (UK)', 5: 'Elsewhere' } });
    assert.equal(shown.get(97257), 'England (UK)');
    assert.equal(shown.get(5), 'Elsewhere', 'a country only AD018 names is known too');
    assert.equal(countriesOf({ Status: 1, Data: [{ AA: 1, AB: ' Array ' }, { AA: 2 }, 'x'] }, null).get(1), 'Array', 'a list as an array reads too');
    assert.equal(countriesOf(null, undefined).size, 0);
});

test("the league catalogue: each league once, its later entry counting as on the site's pages", () => {
    const catalogue = leagueCatalogue(ad024);
    assert.deepEqual([...catalogue.keys()], [564, 1913, 545, 999]);
    assert.deepEqual(catalogue.get(564), { id: 564, name: 'EFL Cup (again)', sequence: 9 });
    assert.deepEqual(catalogue.get(999), { id: 999, name: 'Late Name', sequence: 5 }, 'an entry without a name does not count');
    const later = leagueCatalogue({ Status: 1, Data: [{ AA: 7, AB: 'Named', AC: 2 }, { AA: 7, AB: ' ', AC: 3 }, { AA: 8, AB: 'Zero', AC: 0 }, { AA: 9, AB: 'None' }] });
    assert.deepEqual(later.get(7), { id: 7, name: 'Named', sequence: 3 }, 'a later entry without a name keeps the name, not the sequence');
    assert.equal(later.get(8).sequence, NO_SEQUENCE, 'a sequence of 0 is none, as the page reads it');
    assert.equal(later.get(9).sequence, NO_SEQUENCE);
    assert.equal(leagueCatalogue({ Status: 1, Data: { 7: { AA: 7, AB: 'Keyed' } } }).get(7).name, 'Keyed');
    assert.equal(leagueCatalogue({ Status: 0 }).size, 0);
});

test("the operator's order of sports and countries: id -> sequence, a missing one none (1000)", () => {
    const sports = sequencesOf({ Status: 1, Data: { 11: { AA: 11, AB: 'Boxing', AC: 90 }, 10: { AA: 10, AB: 'Cycling', AC: 1000 }, 6046: { AA: 6046, AB: 'Football' } } });
    assert.deepEqual([...sports].sort((a, b) => a[0] - b[0]), [[10, 1000], [11, 90], [6046, NO_SEQUENCE]]);
    assert.deepEqual([...sequencesOf(ad023)].sort((a, b) => a[0] - b[0]), [[971, 1], [9722, 3], [97117, 4], [97257, 2]]);
    assert.equal(sequencesOf({ Status: 1, Data: [{ AA: 5, AC: 0 }] }).get(5), 0, 'the page sorts a 0 first: kept');
    for (const notOne of [null, { Status: 0 }, { Status: 1, Data: 'x' }]) assert.equal(sequencesOf(notOne).size, 0);
});

test('a match as the API serves it, and the upcoming events of a list', () => {
    const e = listEvent(list.Data[31447631]);
    assert.deepEqual(matchView(e, names()), {
        id: 31447631, sportId: 6046, sport: 'Football', leagueId: 564, league: 'Carabao Cup', countryId: 97257, country: 'England',
        homeId: 101, home: 'Man City', awayId: 102, away: 'Bradford', kickoff: '2026-12-12T19:00:00.000Z',
    });
    const upcoming = upcomingEvents(list);
    assert.ok(upcoming.every((u) => u.state === 1 || u.state === null) && !upcoming.some((u) => u.id === 23387260), 'no outright, nothing started');
    assert.equal(upcoming.find((u) => u.id === 31447631).markets, 433);
});

test('an event is named as the site names it: display names first, its own names else', () => {
    const e = listEvent(list.Data[31447631]);
    assert.deepEqual(namedEvent(e, names()), { sport: 'Football', country: 'England', league: 'Carabao Cup', home: 'Man City', away: 'Bradford' });
    assert.deepEqual(namedEvent(e), { sport: null, country: null, league: 'EFL Cup', home: 'Manchester City', away: 'Bradford City' });
    const page = upcomingMatches(list, { names: names() });
    assert.deepEqual(page.matches.find((m) => m.id === 31447631), {
        id: 31447631, sportId: 6046, sport: 'Football', leagueId: 564, league: 'Carabao Cup', countryId: 97257, country: 'England',
        homeId: 101, home: 'Man City', awayId: 102, away: 'Bradford', kickoff: '2026-12-12T19:00:00.000Z',
    });
    assert.equal(page.matches.find((m) => m.id === 31447632).home, 'Arsenal', 'a team without a display name keeps its own');
    assert.deepEqual(page.sports.map((s) => s.name), ['Football', 'Volleyball']);
});

test('upcoming matches: all of them unless a limit is given', () => {
    const many = { Status: 1, Data: Array.from({ length: 1200 }, (_, i) => prematch(40_000_000 + i, 6046, 564, 97257, i, `H${i}`, `A${i}`)) };
    const page = upcomingMatches(many);
    assert.deepEqual([page.total, page.matches.length, page.more], [1200, 1200, false]);
});

test('leagues with upcoming matches: counts and next kickoff, by sport, country and name', () => {
    const leagues = leaguesOf(list, names());
    assert.deepEqual(leagues, [
        { id: 564, name: 'Carabao Cup', sportId: 6046, sport: 'Football', countryId: 97257, country: 'England', matches: 2, nextKickoff: '2026-12-12T17:00:00.000Z' },
        { id: 1913, name: 'League 1913', sportId: 6046, sport: 'Football', countryId: 97117, country: 'Italy', matches: 2, nextKickoff: '2026-12-12T17:00:00.000Z' },
        { id: 1421, name: 'Austrian Volley League', sportId: 154830, sport: 'Volleyball', countryId: 9722, country: 'Austria', matches: 1, nextKickoff: '2026-12-12T18:00:00.000Z' },
    ], 'no outright league (22109), and the started match is not counted');
    assert.deepEqual(leaguesOf(list, names(), { sportId: 154830 }).map((l) => l.id), [1421]);
    assert.deepEqual(leaguesOf(list, names(), { countryId: 97117 }).map((l) => l.id), [1913]);
    assert.deepEqual(leaguesOf(list, names(), { sportId: 6046, countryId: 9722 }), []);
    const bare = leaguesOf(list);
    assert.deepEqual(bare.map((l) => [l.id, l.name, l.sport, l.country]), [
        [1913, 'League 1913', null, null], [564, 'EFL Cup', null, null], [1421, 'League 1421', null, null],
    ], 'without names: the events\' own league names; ordered by sport id, then country id');
});

test('leagues with all: every league of the catalogue, those without an upcoming match last and without sport or country', () => {
    const leagues = leaguesOf(list, names(), { all: true });
    assert.deepEqual(leagues.map((l) => l.id), [564, 1913, 1421, 545, 999], 'catalogue leagues by name: "La Liga", then "Late Name"');
    assert.deepEqual(leagues.find((l) => l.id === 545), {
        id: 545, name: 'La Liga', sportId: null, sport: null, countryId: null, country: null, matches: 0, nextKickoff: null,
    });
    assert.equal(leagues.filter((l) => l.id === 564).length, 1, 'a league with matches comes once');
    assert.deepEqual(leaguesOf(list, names(), { all: true, sportId: 6046 }).map((l) => l.id), [564, 1913], 'a sport asked for: no catalogue-only league');
    assert.throws(() => leaguesOf({ Status: 0 }, names()), /answered no match list/);
});
