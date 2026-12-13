import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { EVENT_FINISHED, periodScores, ResultsBook, resultsSourceOf, unpackArgument } from '../results.js';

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
        updatedAt: new Date(KICKOFF + 2 * 3_600_000).toISOString(),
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
    assert.deepEqual(again.load(), { file, results: 1 });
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
    assert.deepEqual(b.load(), { file, results: 1 });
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
    assert.deepEqual(footballOnly.load(), { file, results: 2 });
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
