import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { EVENT_FINISHED, HOLD_MAX_MS, periodScores, ResultsBook, resultsSourceOf, SOCKET_GAP_MS, unpackArgument } from '../results.js';
import { notRealMatch } from '../top.js';

// Shapes as meribets sent them on 12 Dec 2026 (lc/AD009, pc/AD009/6046, pc/AD017/1, ReceiveEventUpdates).
const KICKOFF = 1_797_091_200_000;
const liveList = {
    Status: 1,
    Data: [
        { AA: 31878897, AB: 6046, AC: 1913, AD: 97117, AE: 2, AF: 3875, AG: 300773, AI: KICKOFF, AO: '0:0', AQ: 'Foggia', AR: 'Team Altamura', AT: 'Serie C' },
        { AA: 31823207, AB: 154830, AC: 1421, AD: 9722, AE: 2, AI: KICKOFF, AQ: 'VBK Klagenfurt', AR: 'TSV Hartberg', AT: 'AVL 1. Bundesliga' },
    ],
};
const prematchList = { // keyed by event id; outrights (AJ true) are not matches
    Status: 1,
    Data: {
        23387260: { AA: 23387260, AB: 6046, AC: 22109, AE: 1, AI: KICKOFF + 86_400_000, AJ: true, AQ: 'World Cup 2027', AT: 'World Cup. Outright' },
        31447631: { AA: 31447631, AB: 6046, AC: 564, AD: 97257, AE: 1, AI: KICKOFF + 3_600_000, AJ: false, AQ: 'Manchester City', AR: 'Bradford City', AT: 'EFL Cup' },
    },
};
const sportNames = { Status: 1, Data: { 6046: 'Football', 154830: 'Volleyball' } };
const finished = (id, score, detail, extra = {}) => ({ AA: id, AB: score, AD: detail, AE: '93', AF: 'FT', AG: `${score}`, AH: false, AI: EVENT_FINISHED, ...extra });
const updates = (list, compressed = false) => ({
    type: 1,
    target: 'ReceiveEventUpdates',
    arguments: compressed ? [zlib.gzipSync(JSON.stringify(list)).toString('base64'), true] : [list, false],
});

function book(t, extra = {}) {
    let now = KICKOFF + 2 * 3_600_000;
    const b = new ResultsBook({ keepMs: 48 * 3_600_000, now: () => now, ...extra });
    return { b, tick: (ms) => { now += ms; } };
}

test('the answers it reads names from are told by their path', () => {
    for (const p of ['/lc/AD009', '/pc/AD009/0', '/pc/AD009/6046']) assert.equal(resultsSourceOf(p), 'events', p);
    assert.equal(resultsSourceOf('/pc/AD017/1'), 'sports');
    for (const p of ['/pc/AD028', '/pc/AD009/x', '/dc/AD009', '/pc/AD0091', '/pc/AD020/1']) assert.equal(resultsSourceOf(p), null, p);
});

test('period scores are read from the score with its periods', () => {
    assert.deepEqual(periodScores('3:2 (1S 29:27, 2S 21:25, 3S 25:20, 4S 27:29, 5S 15:9)'), { '1S': '29:27', '2S': '21:25', '3S': '25:20', '4S': '27:29', '5S': '15:9' });
    assert.deepEqual(periodScores('2:1 (1H 0:0, 2H 2:1, PEN 2:0)'), { '1H': '0:0', '2H': '2:1', PEN: '2:0' });
    assert.deepEqual(periodScores('0:0 '), {});
    assert.deepEqual(periodScores(null), {});
});

test('a finished match becomes a result with the names its match list gave', (t) => {
    const { b } = book(t);
    assert.equal(b.takeApi('/pc/AD017/1', sportNames), true);
    assert.equal(b.takeApi('/lc/AD009', liveList), true);
    assert.equal(b.takeApi('/pc/AD009/6046', prematchList), true);
    assert.equal(b.events.has(23387260), false, 'outrights are not matches');
    const live = { AA: 31878897, AB: '2:2', AD: '2:2 (1H 1:1)', AE: '40', AF: '1H', AH: true, AI: 2 };
    assert.equal(b.takeSocket(updates([live, finished(31878897, '3:3', '3:3 (1H 2:2, 2H 1:1, PEN 0:0)')])), 1);
    const { results, next, more, reset } = b.read();
    assert.deepEqual([next, more, reset], [1, false, false]);
    assert.deepEqual(results, [{
        id: 31878897, sportId: 6046, sport: 'Football', leagueId: 1913, league: 'Serie C', countryId: 97117, country: null,
        homeId: 3875, home: 'Foggia', awayId: 300773, away: 'Team Altamura', kickoff: new Date(KICKOFF).toISOString(),
        score: '3:3', detail: '3:3 (1H 2:2, 2H 1:1, PEN 0:0)', periods: { '1H': '2:2', '2H': '1:1', PEN: '0:0' }, period: 'FT',
        finishedAt: new Date(KICKOFF + 2 * 3_600_000).toISOString(), corrections: 0, messages: 1, seq: 1,
        updatedAt: new Date(KICKOFF + 2 * 3_600_000).toISOString(), inferred: false, scoreSeenAt: null,
    }]);
});

test('live updates make no result; the same finished message again changes nothing; a new score is a correction', (t) => {
    const { b, tick } = book(t);
    b.takeApi('/lc/AD009', liveList);
    assert.equal(b.takeSocket(updates([{ AA: 31878897, AB: '1:0', AF: '2H', AI: 2 }])), 0);
    assert.equal(b.read().results.length, 0);
    b.takeSocket(updates([finished(31878897, '3:3', '3:3 (1H 2:2, 2H 1:1)')]));
    tick(5_000);
    assert.equal(b.takeSocket(updates([finished(31878897, '3:3', '3:3 (1H 2:2, 2H 1:1)')])), 0);
    assert.equal(b.read({ since: 1 }).results.length, 0, 'nothing changed after 1');
    assert.equal(b.takeSocket(updates([finished(31878897, '3:2', '3:2 (1H 2:2, 2H 1:0)')])), 1);
    const { results, next } = b.read({ since: 1 });
    assert.equal(next, 2);
    assert.deepEqual([results[0].score, results[0].corrections, results[0].messages, results[0].seq], ['3:2', 1, 3, 2]);
    assert.equal(results[0].finishedAt, new Date(KICKOFF + 2 * 3_600_000).toISOString(), 'finishedAt is when it first finished');
});

test('compressed updates are read too; broken ones are counted, not thrown', (t) => {
    const { b } = book(t);
    assert.equal(b.takeSocket(updates([finished(31823207, '3:2', '3:2 (1S 29:27, 2S 21:25)')], true)), 1);
    assert.equal(b.takeSocket({ type: 1, target: 'ReceiveEventUpdates', arguments: ['not gzip', true] }), 0);
    assert.equal(b.errors, 1);
    assert.match(b.lastError.message, /ReceiveEventUpdates/);
    for (const other of [{ type: 3, result: null }, { type: 1, target: 'ReceiveMainOdds', arguments: [[]] }, null, { type: 6 }]) {
        assert.equal(b.takeSocket(other), 0);
    }
    assert.deepEqual(unpackArgument([1], false), [1]);
});

test('a result seen before its match list gets its names later, and comes again', (t) => {
    const { b } = book(t);
    b.takeSocket(updates([finished(31823207, '3:2', '3:2 (1S 29:27)')]));
    assert.equal(b.read().results[0].home, null);
    assert.equal(b.snapshot({ enabled: true }).withoutNames, 1);
    b.takeApi('/pc/AD017/1', sportNames);
    b.takeApi('/lc/AD009', liveList);
    const { results } = b.read({ since: 1 });
    assert.deepEqual([results[0].home, results[0].away, results[0].sport, results[0].seq], ['VBK Klagenfurt', 'TSV Hartberg', 'Volleyball', 2]);
    assert.equal(b.snapshot({ enabled: true }).withoutNames, 0);
});

test('reading pages by `next`, by sport, and from a cursor the book never reached', (t) => {
    const { b } = book(t);
    b.takeApi('/lc/AD009', liveList);
    b.takeSocket(updates([finished(31878897, '1:0', '1:0'), finished(31823207, '3:0', '3:0'), finished(99, '2:0', '2:0')]));
    const first = b.read({ limit: 2 });
    assert.deepEqual([first.results.map((r) => r.id), first.next, first.more], [[31878897, 31823207], 2, true]);
    const second = b.read({ since: first.next, limit: 2 });
    assert.deepEqual([second.results.map((r) => r.id), second.next, second.more], [[99], 3, false]);
    assert.deepEqual(b.read({ since: 3 }), { next: 3, reset: false, more: false, results: [] });
    assert.deepEqual(b.read({ sportId: 154830 }).results.map((r) => r.id), [31823207]);
    const lost = b.read({ since: 40 });
    assert.equal(lost.reset, true);
    assert.equal(lost.results.length, 3);
});

test('results and events older than keepMs (by kickoff) are dropped', (t) => {
    const { b, tick } = book(t);
    b.takeApi('/lc/AD009', liveList);
    b.takeApi('/pc/AD009/6046', prematchList);
    b.takeSocket(updates([finished(31878897, '1:0', '1:0')]));
    tick(46 * 3_600_000);
    assert.equal(b.read().results.length, 1);
    tick(1 * 3_600_000);
    assert.equal(b.read().results.length, 0, 'kicked off 49h ago');
    assert.deepEqual([...b.events.keys()], [31447631], 'the event that kicks off an hour later is kept an hour longer');
});

test('the file keeps results across restarts; a missing or broken one means none', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-r-results-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'state', 'results.json');
    const warnings = [];
    const logger = { info() {}, warn: (m) => warnings.push(m) };
    const { b } = book(t, { file, logger });
    assert.equal(b.load(), null);
    assert.equal(b.save(), false, 'nothing to save');
    b.takeApi('/lc/AD009', liveList);
    b.takeSocket(updates([finished(31878897, '3:3', '3:3 (1H 2:2, 2H 1:1)')]));
    assert.equal(b.save(), true);
    assert.equal(b.save(), false, 'saved already');

    const { b: again } = book(t, { file, logger });
    assert.deepEqual(again.load(), { file, results: 1, live: 1 }); // Klagenfurt's (volleyball) match is still live
    assert.deepEqual(again.read().results, b.read().results);
    again.takeSocket(updates([finished(31823207, '3:0', '3:0')]));
    assert.equal(again.read({ since: 1 }).results[0].seq, 2, 'numbering goes on from the file');

    fs.writeFileSync(file, '{"results": 5}');
    assert.equal(new ResultsBook({ keepMs: 1, file, logger }).load(), null);
    fs.writeFileSync(file, 'not json');
    assert.equal(new ResultsBook({ keepMs: 1, file, logger }).load(), null);
    assert.equal(warnings.length, 2);
    assert.equal(fs.readdirSync(path.dirname(file)).filter((f) => f.endsWith('.tmp')).length, 0);
});

test('read with the site\'s names: country, and the league and teams as the site shows them - what is kept stays as it came', (t) => {
    const { b } = book(t);
    b.takeApi('/lc/AD009', liveList);
    b.takeSocket(updates([finished(31878897, '1:0', '1:0'), finished(31823207, '3:0', '3:0')]));
    const names = {
        countries: new Map([[97117, 'Italy'], [9722, 'Austria']]),
        leagues: new Map([[1913, 'Serie C - Girone C']]),
        teams: new Map([[3875, 'Calcio Foggia 1920']]),
        sports: new Map([[6046, 'Soccer']]),
    };
    const [foggia, klagenfurt] = b.read({ names }).results;
    assert.deepEqual([foggia.country, foggia.league, foggia.home, foggia.away, foggia.sport],
        ['Italy', 'Serie C - Girone C', 'Calcio Foggia 1920', 'Team Altamura', 'Soccer']);
    assert.deepEqual([klagenfurt.country, klagenfurt.league, klagenfurt.homeId, klagenfurt.home], ['Austria', 'AVL 1. Bundesliga', null, 'VBK Klagenfurt']);
    assert.deepEqual([b.results.get(31878897).home, b.results.get(31878897).league], ['Foggia', 'Serie C'], 'the book keeps the lists\' names');
    assert.equal(b.read().results[0].country, null, 'no names given: no country');
});

test('a file written before team ids and countries still loads, and its results are read with names', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-r-results-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'results.json');
    const old = { // as df57867 wrote it: no homeId, awayId or country
        id: 31878897, sportId: 6046, sport: 'Football', leagueId: 1913, league: 'Serie C', countryId: 97117, home: 'Foggia', away: 'Team Altamura',
        kickoff: new Date(KICKOFF).toISOString(), score: '1:0', detail: '1:0', periods: {}, period: 'FT',
        finishedAt: new Date(KICKOFF + 2 * 3_600_000).toISOString(), corrections: 0, messages: 1, seq: 4, updatedAt: new Date(KICKOFF + 2 * 3_600_000).toISOString(),
    };
    fs.writeFileSync(file, JSON.stringify({ savedAt: old.updatedAt, seq: 4, results: [old] }));
    const { b } = book(t, { file });
    assert.deepEqual(b.load(), { file, results: 1, live: 0 });
    const [r] = b.read({ names: { countries: new Map([[97117, 'Italy']]), teams: new Map([[3875, 'Calcio Foggia 1920']]) } }).results;
    assert.deepEqual([r.id, r.country, r.homeId, r.home, r.awayId, r.away, r.score, r.seq], [31878897, 'Italy', null, 'Foggia', null, 'Team Altamura', '1:0', 4]);
});

test('SPORTS: results of the sports read only - another sport\'s match, once a list shows it, never gets one', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-r-results-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'results.json');
    const { b } = book(t, { sports: [6046], file });
    b.takeApi('/pc/AD017/1', sportNames);
    // A result that comes before any list showed its match: kept, but not shown while its sport is not known.
    b.takeSocket(updates([finished(31447631, '2:0', '2:0'), finished(31823207, '3:0', '3:0')]));
    assert.deepEqual(b.read().results, []);
    assert.equal(b.snapshot({ enabled: true }).ofUnknownSport, 2);
    b.takeApi('/lc/AD009', liveList); // Foggia (football) is live, VBK Klagenfurt (volleyball) too
    b.takeApi('/pc/AD009/6046', prematchList);
    b.takeSocket(updates([finished(31878897, '3:3', '3:3'), finished(31823207, '3:1', '3:1')]));
    assert.deepEqual(b.read().results.map((r) => [r.id, r.sport, r.home]).sort(), [[31447631, 'Football', 'Manchester City'], [31878897, 'Football', 'Foggia']],
        "the football results, one named once its list came; the volleyball match's result dropped, and its later one never made");
    assert.equal(b.events.has(31823207), false, 'the other sport\'s match is not kept among the events');
    assert.equal(b.snapshot({ enabled: true }).results, 2);
    assert.equal(b.snapshot({ enabled: true }).ofUnknownSport, 0);
    assert.deepEqual(b.read({ sportId: 154830 }).results, []);
    b.save();
    // A file from a run that read every sport: on load, results of another sport are left out.
    const { b: all } = book(t, { file });
    all.load();
    all.takeApi('/lc/AD009', liveList);
    all.takeSocket(updates([finished(31823207, '3:0', '3:0')]));
    all.save({ force: true });
    const { b: footballOnly } = book(t, { sports: [6046], file });
    assert.deepEqual(footballOnly.load(), { file, results: 2, live: 0 });
    assert.deepEqual(footballOnly.read().results.map((r) => r.id).sort(), [31447631, 31878897]);
});

test('the snapshot for /health', (t) => {
    const { b } = book(t);
    b.takeApi('/lc/AD009', liveList);
    b.takeSocket(updates([finished(31878897, '3:3', '3:3')]));
    b.takeSocket(updates([finished(31878897, '3:2', '3:2')]));
    const s = b.snapshot({ enabled: true });
    assert.deepEqual([s.enabled, s.results, s.corrected, s.lastSeq, s.knownEvents, s.keepHours, s.errors], [true, 1, 1, 2, 2, 48, 0]);
    assert.ok(s.lastUpdateAt && s.lastResultAt && s.lastListAt);
});

// What proxy.js gives the book: the top feed's settings, by default (TOP_EXCLUDE_LEAGUES=simulated,special, TOP_EXCLUDE_SPORTS=esports)
const leftOut = (match) => notRealMatch(match, { esports: true, simulated: true, special: true });

test('no real match gets a result: the site\'s copies for corners or cards (the real match\'s teams and kickoff), simulated leagues, e-sports', (t) => {
    const { b } = book(t, { leftOut });
    b.takeApi('/pc/AD017/1', sportNames);
    const teams = { AF: 3875, AG: 300773, AQ: 'Arsenal', AR: 'Chelsea', AI: KICKOFF };
    b.takeApi('/lc/AD009', { Status: 1, Data: [
        { AA: 1, AB: 6046, AC: 538, AE: 2, ...teams, AT: 'Premier League' },
        { AA: 2, AB: 6046, AC: 9001, AE: 2, ...teams, AT: 'Premier League - Cards and Corners' },
        { AA: 3, AB: 6046, AC: 9002, AE: 2, AI: KICKOFF, AQ: 'Real Madrid SRL', AR: 'Barcelona SRL', AT: 'LaLiga SRL' },
        { AA: 4, AB: 6046, AC: 9003, AE: 2, AI: KICKOFF, AQ: 'Arsenal (Kray)', AR: 'Chelsea (Boom)', AT: 'Esoccer Battle - 8 mins play' },
    ] });
    // The socket's final word on each: the copy's is like the real one - its halves, FT - but it counts corners
    b.takeSocket(updates([
        finished(1, '2:1', '2:1 (1H 1:0, 2H 1:1)'), finished(2, '7:4', '7:4 (1H 3:2, 2H 4:2)'),
        finished(3, '2:2', '2:2 (1H 1:1, 2H 1:1)'), finished(4, '5:3', '5:3 (1H 2:2, 2H 3:1)'),
    ]));
    assert.deepEqual(b.read().results.map((r) => [r.id, r.league, r.home, r.away, r.score]), [[1, 'Premier League', 'Arsenal', 'Chelsea', '2:1']],
        'the real match only: a reader matching by teams and kickoff finds no corner count');
    assert.deepEqual(b.read({ sportId: 6046, inferred: false }).results.map((r) => r.id), [1]);
    const s = b.snapshot({ enabled: true });
    assert.deepEqual([s.results, s.leftOut, s.ofUnknownSport], [1, { 'special markets': 1, simulated: 1, esports: 1 }, 0], 'kept, counted, never shown');
    assert.equal(b.results.size, 4, 'kept as they came: a setting let in shows them');

    const all = book(t, { leftOut: (match) => notRealMatch(match, {}) }).b; // TOP_EXCLUDE_LEAGUES=off, TOP_EXCLUDE_SPORTS=off
    all.takeApi('/lc/AD009', { Status: 1, Data: [{ AA: 2, AB: 6046, AC: 9001, AE: 2, ...teams, AT: 'Premier League - Cards and Corners' }] });
    all.takeSocket(updates([finished(2, '7:4', '7:4 (1H 3:2, 2H 4:2)')]));
    assert.deepEqual(all.read().results.map((r) => r.id), [2], 'the words off: shown, as the feed then carries their prices too');
});

// -- the live list, tracked: what ended while no socket message came --------------------------------------------------

const liveEvent = (id, score, extra = {}) => ({
    AA: id, AB: 6046, AC: 1913, AD: 97117, AE: 2, AF: 3875, AG: 300773, AI: KICKOFF, AO: score, AQ: 'Foggia', AR: 'Team Altamura', AT: 'Serie C', ...extra,
});
const liveOf = (...events) => ({ Status: 1, Data: events });
// No wait for a socket to come back (gapWaitMs, tested below): with none heard, a match that leaves the list is guessed at once
const inferring = { inferAfterMs: 80 * 60_000, confirmMs: 30_000, gapWaitMs: 0 };

test('a live match that leaves the live list is a result - the score it last showed, marked inferred - once two lists agree', (t) => {
    const { b, tick } = book(t, inferring);
    const changes = [];
    b.onChange = () => changes.push(b.results.size);
    b.takeApi('/pc/AD017/1', sportNames);
    b.takeApi('/lc/AD009', liveOf(liveEvent(31878897, '1:0')));
    tick(60_000);
    b.takeApi('/lc/AD009', liveOf(liveEvent(31878897, '2:1')));
    assert.equal(b.snapshot({ enabled: true }).live.tracked, 1);
    tick(60_000);
    b.takeApi('/lc/AD009', liveOf());
    assert.deepEqual(b.read().results, [], 'gone from one list: it may be a hiccup');
    tick(10_000);
    b.takeApi('/lc/AD009', liveOf());
    assert.deepEqual(b.read().results, [], 'and from a second, but only 10 s later');
    tick(25_000);
    b.takeApi('/lc/AD009', liveOf());
    const { results } = b.read();
    assert.equal(results.length, 1);
    const [r] = results;
    assert.deepEqual([r.id, r.home, r.away, r.sport, r.league, r.score, r.period, r.inferred, r.messages],
        [31878897, 'Foggia', 'Team Altamura', 'Football', 'Serie C', '2:1', null, true, 0]);
    assert.equal(r.scoreSeenAt, new Date(KICKOFF + 2 * 3_600_000 + 60_000).toISOString(), 'when its score was last seen');
    assert.deepEqual(changes, [1], 'the book says a result was made');
    assert.deepEqual(b.read({ inferred: false }).results, [], 'readers that want only the sure ones can leave it out');
    const snap = b.snapshot({ enabled: true });
    assert.deepEqual(snap.live, {
        tracked: 0, inferring: true, inferred: 1, confirmed: 0, wrong: 0, waiting: 1, unannounced: 1, held: 0, withdrawn: 0, listening: false,
    }, 'no socket heard at all: nothing to wait for');
});

test('a copy for special markets that leaves the live list is never guessed - the real match is', (t) => {
    const { b, tick } = book(t, { ...inferring, leftOut });
    b.takeApi('/lc/AD009', liveOf(liveEvent(5, '1:0'), liveEvent(6, '6:3', { AC: 9001, AT: 'Serie C - Corners' })));
    for (let i = 0; i < 3; i++) {
        tick(40_000);
        b.takeApi('/lc/AD009', liveOf());
    }
    assert.deepEqual(b.read().results.map((r) => [r.id, r.score, r.inferred]), [[5, '1:0', true]]);
    assert.deepEqual([b.live.has(6), b.results.has(6)], [false, false], 'forgotten: its result would never be shown');
    assert.deepEqual(b.snapshot({ enabled: true }).live.inferred, 1, 'and no guess counted for it');
});

test('inferring waits for the time after kickoff, needs a score, and is off when asked', (t) => {
    const { b, tick } = book(t, inferring);
    const now = KICKOFF + 2 * 3_600_000;
    const soon = now - 30 * 60_000; // kicked off 30 minutes ago
    b.takeApi('/lc/AD009', liveOf(liveEvent(1, '0:0', { AI: soon }), liveEvent(2, null), liveEvent(3, '1:1')));
    for (let i = 0; i < 3; i++) {
        tick(40_000);
        b.takeApi('/lc/AD009', liveOf());
    }
    assert.deepEqual(b.read().results.map((r) => r.id), [3], 'match 1 kicked off too recently, match 2 showed no score: nothing to keep');
    tick(50 * 60_000); // now 80 minutes after match 1's kickoff
    b.takeApi('/lc/AD009', liveOf());
    assert.deepEqual(b.read().results.map((r) => r.id).sort(), [1, 3]);
    assert.equal(b.live.has(2), true, 'it stays tracked until it is forgotten');

    const off = book(t, { inferAfterMs: null }).b;
    off.takeApi('/lc/AD009', liveOf(liveEvent(7, '1:0')));
    off.takeApi('/lc/AD009', liveOf());
    assert.equal(off.live.size, 1);
    assert.deepEqual(off.read().results, [], 'off: a match that leaves the list is never taken for finished');
});

test('a match that comes back to the live list is not finished; one the socket announced needs no guess', (t) => {
    const { b, tick } = book(t, inferring);
    b.takeApi('/lc/AD009', liveOf(liveEvent(1, '1:0'), liveEvent(2, '0:0')));
    tick(40_000);
    b.takeApi('/lc/AD009', liveOf(liveEvent(2, '0:0')));       // 1 missing
    b.takeSocket(updates([finished(2, '0:0', '0:0')]));          // the socket says 2 ended
    tick(40_000);
    b.takeApi('/lc/AD009', liveOf(liveEvent(1, '2:0')));        // 1 is back (a hiccup), and 2 is gone
    tick(40_000);
    b.takeApi('/lc/AD009', liveOf(liveEvent(1, '2:0')));
    assert.deepEqual(b.read().results.map((r) => [r.id, r.inferred]), [[2, false]]);
    assert.equal(b.live.get(1).missingSince, null);
    assert.equal(b.snapshot({ enabled: true }).live.inferred, 0);
});

test('the socket\'s message confirms or corrects an inferred result, and the book counts which', (t) => {
    const { b, tick } = book(t, inferring);
    b.takeApi('/lc/AD009', liveOf(liveEvent(1, '2:1'), liveEvent(2, '1:0')));
    for (let i = 0; i < 2; i++) {
        tick(40_000);
        b.takeApi('/lc/AD009', liveOf());
    }
    assert.deepEqual(b.read().results.map((r) => [r.id, r.inferred, r.score, r.seq]), [[1, true, '2:1', 1], [2, true, '1:0', 2]]);
    assert.equal(b.takeSocket(updates([finished(1, '2:1', '2:1 (1H 1:0, 2H 1:1)')])), 1);
    assert.equal(b.takeSocket(updates([finished(2, '2:0', '2:0 (1H 1:0, 2H 1:0)')])), 1, 'a goal in the last minutes: the guess was wrong');
    const { results } = b.read({ since: 2 });
    assert.deepEqual(results.map((r) => [r.id, r.inferred, r.score, r.period, r.corrections, r.scoreSeenAt]),
        [[1, false, '2:1', 'FT', 0, null], [2, false, '2:0', 'FT', 0, null]], 'both come again, now sure');
    assert.deepEqual(b.snapshot({ enabled: true }).live, {
        tracked: 0, inferring: true, inferred: 2, confirmed: 2, wrong: 1, waiting: 0, unannounced: 0, held: 0, withdrawn: 0, listening: true,
    });
    assert.equal(b.takeSocket(updates([finished(1, '2:1', '2:1 (1H 1:0, 2H 1:1)')])), 0, 'the same message again changes nothing');
});

// -- what the socket covers: matches leave the live list before they end, so while it listens, its word is waited for ---

const liveUpdate = (id, score) => ({ AA: id, AB: score, AD: score, AE: '70', AF: '2H', AH: true, AI: 2 });
// A socket just listening holds every match for resumeGraceMs (below): these tests are about what comes after
const settled = { ...inferring, resumeGraceMs: 0 };

test('a match the socket covers is held, not guessed, while the socket listens - its own message ends it', (t) => {
    const { b, tick } = book(t, settled);
    b.takeApi('/lc/AD009', liveOf(liveEvent(1, '1:0'), liveEvent(2, '0:0')));
    b.takeSocket(updates([liveUpdate(1, '1:0')])); // the socket covers match 1, not match 2
    for (let i = 0; i < 2; i++) {
        tick(40_000);
        b.takeSocket(updates([liveUpdate(3, '0:0')])); // other matches keep it talking
        b.takeApi('/lc/AD009', liveOf()); // both gone from the list - as matches on the site are, while they play on
    }
    assert.deepEqual(b.read().results.map((r) => [r.id, r.inferred]), [[2, true]], 'match 2, which the socket never spoke of, is guessed');
    assert.equal(b.live.has(1), true, 'match 1 is not: the socket would have said if it had ended');
    let live = b.snapshot({ enabled: true }).live;
    assert.deepEqual([live.held, live.listening, live.inferred], [1, true, 1]);
    for (let i = 0; i < 20; i++) { // twenty minutes on, still gone from the list, the socket talking of other matches
        tick(60_000);
        b.takeSocket(updates([liveUpdate(3, '1:0')]));
        b.takeApi('/lc/AD009', liveOf());
    }
    assert.equal(b.results.has(1), false, 'still held');
    assert.equal(b.takeSocket(updates([finished(1, '1:1', '1:1 (1H 1:0, 2H 0:1)')])), 1, 'the socket says how it ended');
    const r = b.read().results.find((x) => x.id === 1);
    assert.deepEqual([r.score, r.inferred, r.period], ['1:1', false, 'FT'], "the real score - the list's last was 1:0");
    live = b.snapshot({ enabled: true }).live;
    assert.deepEqual([live.held, live.tracked, live.confirmed, live.wrong], [0, 0, 0, 0], 'no guess was made, so none was wrong');
});

test('after a gap in what the socket heard - its socket closed, a long silence - a match that left the list is guessed', (t) => {
    const { b, tick } = book(t, settled);
    const start = KICKOFF + 2 * 3_600_000;
    b.takeApi('/lc/AD009', liveOf(liveEvent(1, '1:0'), liveEvent(2, '0:0')));
    tick(5_000);
    b.takeSocket(updates([liveUpdate(1, '2:0'), liveUpdate(2, '0:0')])); // the socket is ahead of the list: 2:0
    b.socketGap(); // proxy.js: the socket that brings the updates closed
    assert.equal(b.snapshot({ enabled: true }).live.listening, false);
    tick(20_000);
    b.takeSocket(updates([liveUpdate(2, '0:0')])); // a new socket: match 2 is live; match 1 is never spoken of again
    for (let i = 0; i < 2; i++) {
        tick(40_000);
        b.takeSocket(updates([liveUpdate(3, '0:0')]));
        b.takeApi('/lc/AD009', liveOf());
    }
    const [r] = b.read().results;
    assert.deepEqual([r.id, r.score, r.inferred, r.scoreSeenAt], [1, '2:0', true, new Date(start + 5_000).toISOString()],
        "match 1 was last live before the gap: its end may have gone unheard - guessed, with the socket's newer score");
    assert.equal(b.snapshot({ enabled: true }).live.held, 1, 'match 2 was heard of after it: held');
    tick(SOCKET_GAP_MS + 1_000); // and now nothing comes at all for as long as a gap
    b.takeApi('/lc/AD009', liveOf());
    assert.deepEqual(b.read().results.map((x) => x.id), [1, 2], 'the silence is a gap: match 2 is guessed too');
    assert.equal(b.snapshot({ enabled: true }).live.listening, false);
});

test('after a gap, the socket listening again has resumeGraceMs to speak of a match before it is guessed - a restart is one', (t) => {
    const { b, tick } = book(t, inferring); // two minutes
    b.takeApi('/lc/AD009', liveOf(liveEvent(1, '1:0'), liveEvent(2, '0:0')));
    b.takeSocket(updates([liveUpdate(1, '1:0'), liveUpdate(2, '0:0')]));
    b.socketGap(); // its socket closed (or the proxy restarted: a new book hears nothing at first)
    tick(10_000);
    b.takeSocket(updates([liveUpdate(3, '0:0')])); // listening again - of another match so far
    for (let i = 0; i < 2; i++) {
        tick(40_000);
        b.takeApi('/lc/AD009', liveOf()); // 1 and 2 gone from the list, last live before the gap
    }
    assert.deepEqual(b.read().results, [], 'within the grace: neither is guessed yet');
    assert.equal(b.snapshot({ enabled: true }).live.held, 2);
    b.takeSocket(updates([liveUpdate(1, '1:1')])); // the socket speaks of match 1: it plays on
    for (let i = 0; i < 2; i++) {
        tick(40_000);
        b.takeSocket(updates([liveUpdate(3, '0:0')]));
        b.takeApi('/lc/AD009', liveOf());
    }
    assert.deepEqual(b.read().results.map((r) => [r.id, r.score, r.inferred]), [[2, '0:0', true]],
        'the grace is over: match 2, never spoken of again, may have ended in the gap - guessed; match 1 is held');
    assert.equal(b.snapshot({ enabled: true }).live.held, 1);
});

test('in a gap, a match that leaves the list waits gapWaitMs for the socket to come back - from the start, or its socket closing', (t) => {
    const { b, tick } = book(t, { ...inferring, gapWaitMs: 10 * 60_000 }); // and two minutes' grace
    // A new book - the proxy just started - has heard nothing yet: a gap since its start
    b.takeApi('/lc/AD009', liveOf(liveEvent(1, '1:0'), liveEvent(2, '0:0'), liveEvent(3, '2:2')));
    for (let i = 0; i < 3; i++) {
        tick(40_000);
        b.takeApi('/lc/AD009', liveOf(liveEvent(3, '2:2'))); // 1 and 2 gone from the list
    }
    assert.deepEqual(b.read().results, [], 'no socket heard yet: it is waited for');
    let live = b.snapshot({ enabled: true }).live;
    assert.deepEqual([live.held, live.listening], [2, false]);
    b.takeSocket(updates([liveUpdate(1, '1:1')])); // the socket is up: match 1 plays on; of match 2 it says nothing
    for (let i = 0; i < 4; i++) {
        tick(40_000);
        b.takeSocket(updates([liveUpdate(3, '2:2')]));
        b.takeApi('/lc/AD009', liveOf(liveEvent(3, '2:2')));
    }
    assert.deepEqual(b.read().results.map((r) => [r.id, r.score, r.inferred]), [[2, '0:0', true]],
        'the grace over, match 2 - which ended before the socket was up, unheard - is guessed; match 1 is held');
    b.socketGap(); // the socket closes, and does not come back
    for (let i = 1; i <= 11; i++) {
        tick(60_000);
        b.takeApi('/lc/AD009', liveOf(liveEvent(3, '2:2')));
        if (i < 10) assert.equal(b.results.has(1), false, `match 1 waits for the socket: ${i} min into the gap`);
    }
    const r = b.read().results.find((x) => x.id === 1);
    assert.deepEqual([r?.score, r?.inferred], ['1:1', true], "ten minutes without it: guessed, with the socket's last word on it");
    live = b.snapshot({ enabled: true }).live;
    assert.deepEqual([live.held, live.listening, live.inferred], [0, false, 2]);
});

test('a held match the socket says nothing of for HOLD_MAX_MS is guessed after all', (t) => {
    const { b, tick } = book(t, inferring);
    b.takeApi('/lc/AD009', liveOf(liveEvent(1, '1:0')));
    b.takeSocket(updates([liveUpdate(1, '1:0')]));
    const minutes = HOLD_MAX_MS / 60_000;
    for (let i = 1; i <= minutes; i++) {
        tick(60_000);
        b.takeSocket(updates([liveUpdate(3, '0:0')])); // the socket goes on, of other matches
        b.takeApi('/lc/AD009', liveOf());
        if (i < minutes) assert.equal(b.results.has(1), false, `held at minute ${i}`);
    }
    const [r] = b.read().results;
    assert.deepEqual([r.id, r.score, r.inferred], [1, '1:0', true], 'its last score, marked as a guess: nothing is lost');
});

test('a guess whose match is live again is withdrawn - by the live list, or by the socket - and the match tracked again', (t) => {
    const { b, tick } = book(t, inferring);
    b.takeApi('/lc/AD009', liveOf(liveEvent(1, '1:0'), liveEvent(2, '0:0')));
    for (let i = 0; i < 2; i++) {
        tick(40_000);
        b.takeApi('/lc/AD009', liveOf());
    }
    assert.deepEqual(b.read().results.map((r) => r.id), [1, 2], 'both guessed: no socket spoke of them');
    tick(60_000);
    b.takeApi('/lc/AD009', liveOf(liveEvent(1, '2:0')));
    assert.deepEqual(b.read().results.map((r) => r.id), [2], 'match 1 is listed live again: its guess goes');
    assert.equal(b.live.get(1).score, '2:0');
    assert.equal(b.takeSocket(updates([liveUpdate(2, '0:1')])), 1, 'the socket says match 2 is live: its guess goes too');
    assert.deepEqual(b.read().results, []);
    assert.equal(b.live.has(2), true, 'tracked again');
    assert.equal(b.snapshot({ enabled: true }).live.withdrawn, 2);
    assert.equal(b.takeSocket(updates([finished(1, '2:1', '2:1'), finished(2, '0:1', '0:1')])), 2);
    assert.deepEqual(b.read().results.map((r) => [r.id, r.score, r.inferred]), [[1, '2:1', false], [2, '0:1', false]],
        'they end as the socket says: the real results, by the same ids');
    assert.equal(b.live.size, 0);
    assert.equal(b.takeSocket(updates([liveUpdate(1, '2:1')])), 0, 'a late live update changes no sure result');
});

test('score changes in the live list that no socket message announced are counted - a deaf socket shows that way', (t) => {
    const { b, tick } = book(t, inferring);
    b.takeApi('/lc/AD009', liveOf(liveEvent(1, '0:0'), liveEvent(2, '1:1'), liveEvent(3, null)));
    tick(60_000);
    b.takeApi('/lc/AD009', liveOf(liveEvent(1, '1:0'), liveEvent(2, '1:1'), liveEvent(3, '0:0')));
    assert.equal(b.unannounced, 1, "match 1's goal; match 3's first score is no change");
    tick(60_000);
    b.takeApi('/lc/AD009', liveOf(liveEvent(1, '1:0'), liveEvent(2, '2:1'), liveEvent(3, '0:0')));
    assert.equal(b.unannounced, 2);
    b.takeSocket(updates([{ AA: 2, AB: '2:1', AI: 2 }])); // any update at all: the socket is subscribed
    assert.equal(b.unannounced, 0);
    tick(10 * 60_000);
    b.takeApi('/lc/AD009', liveOf(liveEvent(1, '2:0'), liveEvent(2, '2:1'), liveEvent(3, '0:0')));
    assert.equal(b.unannounced, 0, 'not against a list read 10 minutes ago: the socket may have said it long since');
    tick(60_000);
    b.takeApi('/lc/AD009', liveOf(liveEvent(1, '2:0'), liveEvent(2, '2:1'), liveEvent(3, '0:1')));
    assert.equal(b.snapshot({ enabled: true }).live.unannounced, 1);
});

test('live matches are saved with the results: one that ends while the proxy is down is found when it is back', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-r-results-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'results.json');
    const { b } = book(t, { ...inferring, file });
    b.takeApi('/lc/AD009', liveOf(liveEvent(31878897, '1:1'), liveEvent(31823207, '0:0', { AB: 154830 })));
    assert.equal(b.save(), true);

    const { b: back, tick } = book(t, { ...inferring, file, sports: [6046] });
    assert.deepEqual(back.load(), { file, results: 0, live: 1 }); // the volleyball match was saved by a run that read every sport
    back.takeApi('/lc/AD009', liveOf());
    tick(40_000);
    back.takeApi('/lc/AD009', liveOf());
    const { results } = back.read();
    assert.deepEqual(results.map((r) => [r.id, r.home, r.score, r.inferred]), [[31878897, 'Foggia', '1:1', true]],
        'named from what was saved, though no list has been read since; the other sport has none');
});

test('the file is kept as a copy before each save, and a broken file falls back on it', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-r-results-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'results.json');
    const warnings = [];
    const logger = { info() {}, warn: (m) => warnings.push(m) };
    const { b } = book(t, { file, logger });
    b.takeApi('/lc/AD009', liveList);
    b.takeSocket(updates([finished(31878897, '3:3', '3:3')]));
    b.save();
    assert.equal(fs.existsSync(`${file}.bak`), false, 'nothing to copy the first time');
    b.takeSocket(updates([finished(31823207, '3:0', '3:0')]));
    b.save();
    assert.equal(JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8')).results.length, 1, 'the copy is the save before');
    assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')).length, 0);

    fs.writeFileSync(file, '{"results": [{"id": 1, "seq"'); // cut off, as a crash could leave it without the rename
    const { b: again } = book(t, { file, logger });
    assert.deepEqual(again.load(), { file: `${file}.bak`, results: 1, live: 1 }); // and Klagenfurt's match, still live
    assert.deepEqual(again.read().results.map((r) => r.id), [31878897]);
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /ignoring .*results\.json/);
    assert.match(warnings[1], /read the copy before it instead/);

    fs.rmSync(file); // a crash between the two renames: no file, only the copy
    const { b: third } = book(t, { file, logger });
    assert.equal(third.load()?.file, `${file}.bak`);
    fs.rmSync(`${file}.bak`);
    assert.equal(book(t, { file, logger }).b.load(), null, 'neither: no results yet');
});

test('reads do not scan every event each time: pruning waits 30 s', (t) => {
    const { b, tick } = book(t);
    b.takeApi('/lc/AD009', liveList);
    assert.equal(b.events.size, 2);
    b.read();
    b.events.set(1, { id: 1, kickoffMs: KICKOFF - 100 * 3_600_000, seenAt: 0 }); // long past keepMs
    tick(5_000);
    b.read();
    assert.equal(b.events.has(1), true, 'not pruned again within 30 s');
    tick(30_000);
    b.read();
    assert.equal(b.events.has(1), false);
});
