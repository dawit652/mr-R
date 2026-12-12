import test from 'node:test';
import assert from 'node:assert/strict';
import { MATCH_LIST_PATHS, listEvent, listEvents, mergeLists, sportNamesOf, upcomingMatches } from '../matches.js';

// Shapes as meribets sent them on 12 Dec 2026 (pc/AD009/6046, lc/AD009, pc/AD017/1): a pre-match list is keyed by event
// id, the live list is an array; outrights (AJ true) are not matches.
const KICKOFF = 1_797_091_200_000; // 2026-12-12T16:00:00Z
const H = 3_600_000;
const prematch = (id, sport, league, country, hoursAhead, home, away, extra = {}) => ({
    AA: id, AB: sport, AC: league, AD: country, AE: 1, AI: KICKOFF + hoursAhead * H, AJ: false, AQ: home, AR: away, AT: `League ${league}`, ...extra,
});
const list = {
    Status: 1,
    Data: {
        23387260: { AA: 23387260, AB: 6046, AC: 22109, AE: 1, AI: KICKOFF + 24 * H, AJ: true, AQ: 'World Cup 2027', AT: 'World Cup. Outright' },
        31447631: prematch(31447631, 6046, 564, 97257, 3, 'Manchester City', 'Bradford City', { AT: 'EFL Cup' }),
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
        id: 31447631, sportId: 6046, leagueId: 564, countryId: 97257, state: 1,
        home: 'Manchester City', away: 'Bradford City', league: 'EFL Cup', kickoffMs: KICKOFF + 3 * H,
    });
    assert.equal(listEvent(list.Data[23387260]), null, 'outright');
    for (const notOne of [null, 'x', {}, { AA: 'abc' }]) assert.equal(listEvent(notOne), null);
    assert.deepEqual(listEvent({ AA: '7', AQ: ' Home ', AI: 0 }), {
        id: 7, sportId: null, leagueId: null, countryId: null, state: null, home: 'Home', away: null, league: null, kickoffMs: null,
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
        id: 31447631, sportId: 6046, sport: 'Football', leagueId: 564, league: 'EFL Cup', countryId: 97257,
        home: 'Manchester City', away: 'Bradford City', kickoff: '2026-12-12T19:00:00.000Z',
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
