import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    KEPT_BONUS, ODDS_AGES, POPULAR_LEAGUES_FORM, TopFeed, WEIGHTS, demotedFor, isEsports, notRealMatch, oddsTargetMs, popularLeaguesOf, rankLeagues, selectTop,
} from '../top.js';
import { formEncode } from '../odds.js';

const NOW = 1_797_091_200_000; // 2026-12-12T16:00:00Z
const H = 3_600_000;
const MIN = 60_000;
/** An upcoming match as matches.js listEvent reads it. */
const event = (id, leagueId, hoursAhead, extra = {}) => ({
    id, sportId: 6046, leagueId, countryId: 97257, state: 1, homeId: 2 * id, awayId: 2 * id + 1, home: `Home ${id}`, away: `Away ${id}`,
    league: `League ${leagueId}`, kickoffMs: NOW + hoursAhead * H, markets: 100, bets: 0, ...extra,
});
/** Prices of one match as the site sends them (odds.js): a match result and total goals in two lines, 2.5 the main one. */
const prices = (id, w1 = 2.1) => [
    { AA: id, AB: '1', AC: true, AD: true, AE: '', AG: w1, AO: `${id}1`, AP: '1', AQ: 9715498, AS: '0', AT: 'W1', AU: 1 },
    { AA: id, AB: '2', AC: true, AD: true, AE: '', AG: 3.3, AO: `${id}2`, AP: '1', AQ: 9715498, AS: '0', AT: 'Draw', AU: 2 },
    { AA: id, AB: '3', AC: true, AD: true, AE: '', AG: 3.6, AO: `${id}3`, AP: '1', AQ: 9715498, AS: '0', AT: 'W2', AU: 3 },
    { AA: id, AB: '4', AC: true, AD: true, AE: '2.5', AG: 1.9, AO: `${id}4`, AP: '2', AQ: 9715500, AS: '2.5', AT: 'Over ({h})', AU: 1 },
    { AA: id, AB: '5', AC: true, AD: true, AE: '2.5', AG: 1.9, AO: `${id}5`, AP: '2', AQ: 9715500, AS: '2.5', AT: 'Under ({h})', AU: 2 },
    { AA: id, AB: '6', AC: true, AD: true, AE: '3.5', AG: 2.9, AO: `${id}6`, AP: '3', AQ: 9715500, AS: '3.5', AT: 'Over ({h})', AU: 1 },
    { AA: id, AB: '7', AC: true, AD: true, AE: '3.5', AG: 1.4, AO: `${id}7`, AP: '3', AQ: 9715500, AS: '3.5', AT: 'Under ({h})', AU: 2 },
];
const marketNames = new Map([[9715498, 'Match Result'], [9715500, 'Total Goals']]);
const clock = (start = NOW) => {
    const c = { t: start, now: () => c.t };
    return c;
};
/** A feed with `events` selected (whole leagues, best first, up to `max`). */
function feedOf(events, { max = 100, c = clock(), ...options } = {}) {
    const feed = new TopFeed({ now: c.now, ...options });
    const { ranked, excluded } = rankLeagues(events, {}, {});
    feed.update({ ...selectTop(ranked, max), ranked, excluded });
    return feed;
}
const parsed = (page) => JSON.parse(page.json);

test("the site's popular leagues: in the operator's order, a record's league and its further ones, each once", () => {
    assert.equal(formEncode(POPULAR_LEAGUES_FORM), 'Language_ID=1&Updated_Date=', 'the form the site posts');
    const body = { Status: 1, Data: [{ AC: 7, AD: 5 }, { AC: 3, AD: 1, AI: '9, 10' }, { AC: 7, AD: 9, AI: [11, 'x'] }, null, { AC: 0, AD: 2 }] };
    assert.deepEqual(popularLeaguesOf(body), [3, 9, 10, 7, 11]);
    assert.deepEqual(popularLeaguesOf({ Status: 1, Data: { a: { AC: 4 }, b: { AC: 2, AD: 0 } } }), [2, 4], 'keyed records; no sequence is the last place');
    for (const none of [{ Status: 1, Data: [] }, { Status: 0, Data: [{ AC: 1 }] }, null, 'x']) assert.deepEqual(popularLeaguesOf(none), []);
});

test('simulated leagues and copies for special markets come last; real ones that look alike do not', () => {
    for (const name of ['Cyber Tennis AO2 Matches - Clay', 'Volta Bundesliga 2x3', 'eSoccer Battle', 'E-Football GT League', 'FIFA 24 Ultimate League',
        'SRL Premier League', 'Simulated Reality League', 'NBA 2K League']) {
        assert.equal(demotedFor(name), 'simulated', name);
    }
    for (const name of ['Premier League - Cards and Corners', 'La Liga - Cards and Corners', 'Premier League Bookings']) assert.equal(demotedFor(name), 'special markets', name);
    for (const name of ['UEFA Champions League', 'FIFA World Cup 2026', 'Volta a Catalunya', 'Volta Limburg Classic', 'Beach Soccer', 'Liga Pro', 'Club Friendlies']) {
        assert.equal(demotedFor(name), null, name);
    }
    assert.equal(demotedFor('Premier League', null, 'NBA2k'), 'simulated', "the sport's name counts too");
    assert.equal(demotedFor(null, undefined), null);
});

test('how old prices may get: the nearer the kickoff, the fresher', () => {
    assert.deepEqual([30 * MIN, H, 3 * H, 6 * H, 12 * H, 48 * H, 100 * H, null, NaN].map((ms) => oddsTargetMs(ms) / MIN), [2, 2, 5, 5, 15, 30, 60, 60, 60]);
    assert.equal(oddsTargetMs(30 * MIN, 0.5), MIN, 'TOP_ODDS_AGE_SCALE');
    assert.equal(ODDS_AGES.at(-1)[0], Infinity);
});

test('leagues are scored by depth, bets and the operator order, and ranked in tiers', () => {
    const events = [
        event(1, 10, 5, { markets: 400, bets: 60 }), event(2, 10, 3, { markets: 400, bets: 60 }), // the deepest, most bet on
        event(3, 20, 4, { markets: 120 }), event(4, 20, 2, { markets: 80 }),                       // median depth 100
        event(5, 30, 1, { markets: 2 }),                                                          // shallow
        event(6, 40, 6, { markets: 400, league: 'Cyber Tennis AO2 Matches - Clay' }),           // simulated
        event(7, 50, 7, { markets: 5 }),                                                          // pinned
        event(8, 60, 8, { markets: 5 }),                                                          // popular
        event(9, 70, 9, { markets: 400, sportId: 154830 }),                                       // another sport
        event(10, 80, 9, { markets: 400 }),                                                       // excluded
        event(11, null, 1),                                                                       // no league: left out
    ];
    const names = { sports: new Map([[6046, 'Football']]), leagues: new Map([[20, 'Shown Name']]), catalogue: new Map([[30, { id: 30, name: 'Catalogue Name', sequence: 3 }]]) };
    const signals = { names, sportSequences: new Map([[6046, 1]]), countrySequences: new Map([[97257, 0]]), popular: [60] };
    const { ranked, excluded } = rankLeagues(events, signals, { pinned: [50], exclude: [80], sports: [6046] });
    assert.deepEqual(ranked.map((l) => [l.rank, l.id, l.tier]), [[1, 50, 'pinned'], [2, 60, 'popular'], [3, 10, 'ranked'], [4, 20, 'ranked'], [5, 30, 'ranked'], [6, 40, 'demoted']]);
    assert.deepEqual(excluded.map((l) => [l.id, l.excludedBy]), [[80, 'TOP_EXCLUDE_LEAGUES'], [70, 'TOP_SPORTS']], 'best score first');
    const top = ranked.find((l) => l.id === 10);
    assert.equal(top.depth, 400);
    assert.equal(top.bets, 120);
    assert.ok(Math.abs(top.score - (WEIGHTS.depth + WEIGHTS.bets + WEIGHTS.sport * 0.999 + WEIGHTS.country + WEIGHTS.league * 0)) < 1e-9, `score ${top.score}`);
    assert.deepEqual(top.sequences, { sport: 1, country: 0, league: 1000 });
    assert.deepEqual(top.matches.map((e) => e.id), [2, 1], "a league's matches by kickoff");
    const second = ranked.find((l) => l.id === 20);
    assert.equal(second.depth, 100, 'the median of an even count');
    assert.equal(second.name, 'Shown Name');
    assert.ok(Math.abs(second.parts.depth - Math.log1p(100) / Math.log1p(400)) < 1e-12);
    const shallow = ranked.find((l) => l.id === 30);
    assert.equal(shallow.name, 'League 30', "the list's own name before the catalogue's");
    assert.equal(shallow.sequences.league, 3);
    assert.equal(ranked.find((l) => l.id === 40).reason, 'simulated');
    assert.equal(ranked[0].reason, 'TOP_LEAGUES');
    assert.equal(ranked[1].reason, "the site's popular leagues");
    const pinnedOtherSport = rankLeagues(events, signals, { pinned: [70], sports: [6046] });
    assert.equal(pinnedOtherSport.ranked[0].id, 70, 'a pinned league is ranked whatever its sport');
});

test('a league already in the feed keeps its place against an equal one', () => {
    const events = [event(1, 10, 2), event(2, 20, 1)];
    assert.deepEqual(rankLeagues(events).ranked.map((l) => l.id), [20, 10], 'equal scores: the earlier kickoff first');
    const kept = rankLeagues(events, {}, { kept: new Set([10]) }).ranked;
    assert.deepEqual(kept.map((l) => l.id), [10, 20]);
    assert.equal(kept[0].parts.kept, KEPT_BONUS);
    assert.equal(kept[0].score - kept[1].score, KEPT_BONUS);
});

test('whole leagues, best first, while they fit; the earliest matches of the next fill the rest', () => {
    const events = [event(1, 10, 5, { markets: 300 }), event(2, 10, 6, { markets: 300 }), event(3, 20, 3, { markets: 200 }), event(4, 20, 1, { markets: 200 }),
        event(5, 20, 2, { markets: 200 }), event(6, 30, 1, { markets: 10 })];
    const { ranked } = rankLeagues(events);
    const { matches, chosen } = selectTop(ranked, 4);
    assert.deepEqual(matches.map((m) => m.event.id), [1, 2, 4, 5]);
    assert.deepEqual([...chosen], [[10, { selected: 2, complete: true }], [20, { selected: 2, complete: false }]]);
    assert.equal(selectTop(ranked, 100).matches.length, 6);
    assert.equal(selectTop([], 10).matches.length, 0);
});

test('e-sports: by the sport names the site gives (12 Dec 2026), and by league names for e-sports filed under a real sport', () => {
    const esports = ['E-Sports', 'Electronic sports', 'CS:GO', 'Counter-Strike: GO (CS:GO)', 'Dota 2', 'DOTA 2', 'LOL', 'League of Legends (LoL)',
        'Hearthstone (HS)', 'Heroes of the Storm (HotS)', 'King of Glory (KoG)', 'NBA 2K', 'NBA2k', 'Overwatch (Owatch)', 'Rocket League (Rocket L)',
        'StarCraft (SC)', 'Starcraft Broodwar', 'StarCraft 2 (SC2)', 'Rainbow Six (R6)', 'Artifact', 'Warcraft III (W3:TFT)', 'FIFA',
        'Call of Duty (COD)', 'Smite', 'Fortnite', 'PUBG', 'E-Tennis', 'E-Ice hockey', 'E-Volleyball', 'Valorant', 'Street Fighter V (SF5)',
        'E-Football', 'E-Basketball', 'World of Warcraft (W.o.W)', 'World of Tanks (W.o.T)'];
    for (const sport of esports) assert.equal(isEsports({ sport }), true, sport);
    const sports = ['Football', 'Basketball', 'Ice Hockey', 'Tennis', 'Volleyball', 'Handball', 'Table Tennis', 'Darts', 'Snooker', 'Baseball',
        'American Football', 'Rugby Union', 'Cricket', 'Futsal', 'Beach Football', 'Gaelic football', 'Ball Hockey', 'Fighting', 'Mixed Martial Arts',
        'Boxing', 'Chess', 'Poker', 'Fantasy Duels', 'Extreme sport', 'Formula 1', 'Virtual Football', 'Virtual Sports'];
    for (const sport of sports) assert.equal(isEsports({ sport }), false, sport);
    assert.equal(isEsports({ sport: 'Football', league: 'Esoccer Battle - 8 mins play' }), true);
    assert.equal(isEsports({ sport: 'Basketball', listName: 'Ebasketball H2H GG League - 4x5mins' }), true);
    for (const league of ['FIFA World Cup', 'Elite League', 'Eredivisie', 'EFL Cup', 'Euroleague', 'Esiliiga', 'Beach Football World Cup']) {
        assert.equal(isEsports({ sport: 'Football', league }), false, league);
    }
    assert.equal(isEsports(), false);
});

test('TOP_EXCLUDE_SPORTS: sports by id, e-sports by name; a pinned league, or an e-sport listed in TOP_SPORTS, is taken all the same', () => {
    const names = { sports: new Map([[6046, 'Football'], [250, 'Counter-Strike: GO (CS:GO)'], [282, 'Valorant'], [154830, 'Volleyball']]) };
    const events = [
        event(1, 10, 5), // football
        event(2, 20, 5, { sportId: 250 }), // CS:GO
        event(3, 30, 5, { sportId: 282 }), // Valorant
        event(4, 40, 5, { league: 'Esoccer Battle - 8 mins play' }), // an e-sport's league in football's list
        event(5, 50, 5, { sportId: 154830 }), // volleyball
    ];
    const rank = (options) => {
        const { ranked, excluded } = rankLeagues(events, { names }, options);
        return [ranked.map((l) => l.id).sort((a, b) => a - b), excluded.map((l) => [l.id, l.excludedBy]).sort((a, b) => a[0] - b[0])];
    };
    const ES = 'TOP_EXCLUDE_SPORTS=esports';
    assert.deepEqual(rank({ excludeEsports: true }), [[10, 50], [[20, ES], [30, ES], [40, ES]]]);
    assert.deepEqual(rank({ excludeEsports: true, excludeSports: [154830], pinned: [30] }), [[10, 30], [[20, ES], [40, ES], [50, 'TOP_EXCLUDE_SPORTS']]],
        'a pinned league is taken whatever its sport');
    assert.deepEqual(rank({ excludeEsports: true, sports: [250, 6046] }), [[10, 20], [[30, ES], [40, ES], [50, 'TOP_SPORTS']]],
        'CS:GO named in TOP_SPORTS is taken; football named there does not bring the e-soccer league back');
    const all = rankLeagues(events, { names }, {});
    assert.deepEqual([all.ranked.length, all.excluded.length], [5, 0], 'off: every league ranked');
    assert.equal(all.ranked.find((l) => l.id === 40).tier, 'demoted', 'the e-soccer league still last, as before');
});

test('TOP_EXCLUDE_LEAGUES=simulated,special: no simulated leagues and no copies for special markets - unless pinned', () => {
    const events = [
        event(1, 10, 5, { league: 'Premier League' }),
        event(2, 20, 5, { league: 'Premier League - Cards and Corners' }), // the same match, its score counting corners
        event(3, 30, 5, { league: 'LaLiga SRL' }), // simulated
        event(4, 40, 5, { league: 'Volta Bundesliga 2x3' }), // simulated
        event(5, 50, 5, { league: 'Premier League Bookings' }), // special markets
    ];
    const rank = (options) => {
        const { ranked, excluded } = rankLeagues(events, {}, options);
        return [ranked.map((l) => l.id), excluded.map((l) => [l.id, l.excludedBy]).sort((a, b) => a[0] - b[0])];
    };
    const [SIM, SPECIAL] = ['TOP_EXCLUDE_LEAGUES=simulated', 'TOP_EXCLUDE_LEAGUES=special'];
    assert.deepEqual(rank({ excludeSimulated: true, excludeSpecial: true }), [[10], [[20, SPECIAL], [30, SIM], [40, SIM], [50, SPECIAL]]]);
    assert.deepEqual(rank({ excludeSimulated: true }), [[10, 20, 50], [[30, SIM], [40, SIM]]], 'copies for special markets let in: last');
    assert.deepEqual(rank({ excludeSimulated: true, excludeSpecial: true, pinned: [30] }), [[30, 10], [[20, SPECIAL], [40, SIM], [50, SPECIAL]]],
        'a pinned league is taken whatever it is');
    assert.deepEqual(rank({})[1], [], 'off: every league ranked, the demoted ones last');
    assert.deepEqual(rank({ excludeSpecial: true, exclude: [20] })[1], [[20, 'TOP_EXCLUDE_LEAGUES'], [50, SPECIAL]], 'its id named: the id says why');
});

test('notRealMatch: what the feed leaves out as no real match, by the same settings - so that the results leave it out too', () => {
    const all = { esports: true, simulated: true, special: true };
    assert.equal(notRealMatch({ league: 'Premier League - Cards and Corners', sport: 'Football' }, all), 'special markets');
    assert.equal(notRealMatch({ league: 'Premier League', listName: 'Premier League Bookings' }, all), 'special markets', 'either name tells');
    assert.equal(notRealMatch({ league: 'LaLiga SRL', sport: 'Football' }, all), 'simulated');
    assert.equal(notRealMatch({ league: 'Esoccer Battle - 8 mins play', sport: 'Football' }, all), 'esports', 'e-soccer filed under football');
    assert.equal(notRealMatch({ league: 'Major League', sport: 'Counter-Strike: GO (CS:GO)' }, all), 'esports');
    // UEFA's three club competitions, as the site names them (league 566: "UEFA Champions League", 12 Dec 2026), and others
    for (const league of ['UEFA Champions League', 'UEFA Europa League', 'UEFA Conference League', 'UEFA Europa Conference League',
        'Premier League', 'Copa del Rey', 'Primera Nacional']) {
        assert.equal(notRealMatch({ league, sport: 'Football' }, all), null, league);
    }
    assert.equal(notRealMatch({ league: 'Premier League - Cards and Corners' }, { esports: true, simulated: true }), null, 'special let in');
    assert.equal(notRealMatch({ league: 'LaLiga SRL' }, { special: true }), null, 'simulated let in');
    assert.equal(notRealMatch({ league: 'Esoccer Battle - 8 mins play' }, { simulated: true }), 'simulated', 'e-sports let in: still simulated');
    assert.equal(notRealMatch({ league: 'Esoccer Battle - 8 mins play' }, {}), null, 'every setting off');
    assert.equal(notRealMatch({}, all), null, 'no names: nothing to say');
});

test('the feed: a selection comes in with change numbers, in rank order; one that changes nothing changes no version', () => {
    const c = clock();
    const events = [event(1, 10, 5, { markets: 300 }), event(2, 10, 6, { markets: 300 }), event(3, 20, 3, { markets: 100 })];
    const feed = feedOf(events, { c });
    assert.deepEqual(feed.order, [1, 2, 3]);
    assert.equal(feed.seq, 3);
    const full = feed.read();
    assert.equal(full.total, 3);
    assert.equal(full.next, 3);
    const [m1] = parsed(full);
    assert.deepEqual(m1, {
        id: 1, sportId: 6046, sport: null, leagueId: 10, league: 'League 10', countryId: 97257, country: null, homeId: 2, home: 'Home 1', awayId: 3, away: 'Away 1',
        kickoff: new Date(NOW + 5 * H).toISOString(), oddsAt: null, markets: null,
    });
    assert.deepEqual(Object.keys(parsed(feed.read({ odds: false }))[0]).includes('markets'), false, 'odds=0: no odds fields');
    const version = feed.version;
    const { ranked, excluded } = rankLeagues(events, {}, { kept: feed.leagueIds() });
    assert.equal(feed.update({ ...selectTop(ranked, 100), ranked, excluded }), false);
    assert.equal(feed.version, version, 'nothing changed: the same version (and ETag)');
    assert.equal(feed.read().json, full.json, 'and the same full read');
    assert.deepEqual(feed.leagues.map((l) => [l.rank, l.id, l.selected, l.complete]), [[1, 10, 2, true], [2, 20, 1, true]]);
    assert.equal(typeof feed.leagues[0].score, 'number');
    assert.equal(feed.leagues[0].matches, 2);
});

test('the feed: changed details come again, matches not chosen any more leave, readers take only what changed', () => {
    const c = clock();
    const feed = feedOf([event(1, 10, 5), event(2, 10, 6), event(3, 20, 3)], { c });
    const next = feed.read().next;
    assert.deepEqual(parsed(feed.read({ since: next })), [], 'nothing changed since');
    const changed = [event(1, 10, 5, { home: 'Renamed' }), event(2, 10, 6), event(4, 20, 4)];
    const { ranked, excluded } = rankLeagues(changed);
    assert.equal(feed.update({ ...selectTop(ranked, 100), ranked, excluded }), true);
    const since = feed.read({ since: next });
    // League 20 now kicks off first (match 4, 4h ahead): ranked before league 10, so its match changed first.
    assert.deepEqual(parsed(since).map((m) => [m.id, m.home]), [[4, 'Home 4'], [1, 'Renamed']], 'in the order they changed');
    assert.deepEqual(since.removed, [3]);
    assert.equal(since.next, feed.seq);
    assert.equal(since.reset, false);
    assert.deepEqual(parsed(feed.read({ since: next, leagueId: 20 })).map((m) => m.id), [4], 'filters apply to changes');
    assert.deepEqual(feed.read({ since: next, leagueId: 10 }).removed, [], 'and to removals');
    const paged = feed.read({ since: next, limit: 1 });
    assert.equal(paged.more, true);
    assert.deepEqual(parsed(paged).map((m) => m.id), [4]);
    const rest = feed.read({ since: paged.next });
    assert.deepEqual([parsed(rest).map((m) => m.id), rest.removed, rest.more], [[1], [3], false], "read on from a page's next");
    const ahead = feed.read({ since: feed.seq + 5 });
    assert.equal(ahead.reset, true, 'a since the feed never reached: it started over');
    assert.equal(ahead.total, 3, 'and the whole feed comes');
});

test('the feed forgets old removals: a reader further behind starts over', () => {
    const c = clock();
    const feed = feedOf([event(1, 10, 5), event(2, 10, 6), event(3, 10, 7)], { c, maxRemoved: 2 });
    for (const id of [1, 2, 3]) feed.drop(feed.entries.get(id));
    assert.equal(feed.removed.length, 2);
    assert.equal(feed.floor, 4, 'removals up to change 4 forgotten');
    assert.equal(feed.read({ since: 3 }).reset, true);
    assert.deepEqual(feed.read({ since: 4 }).removed, [2, 3]);
});

test('matches that kick off leave the feed', () => {
    const c = clock();
    const feed = feedOf([event(1, 10, 1), event(2, 10, 2)], { c });
    const next = feed.read().next;
    c.t = NOW + 1.5 * H;
    const page = feed.read();
    assert.deepEqual(parsed(page).map((m) => m.id), [2]);
    assert.deepEqual(feed.read({ since: next }).removed, [1]);
    assert.equal(feed.expire(), 0, 'nothing more to expire until the next kickoff');
});

test('prices are asked for the most overdue matches first, ten at a time, topped up with ones half way there', () => {
    const c = clock();
    const events = Array.from({ length: 14 }, (_, i) => event(i + 1, 10, i + 0.5)); // 0.5h ... 13.5h ahead
    const feed = feedOf(events, { c });
    const first = feed.due(c.t);
    assert.deepEqual(first, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 'never priced: the nearest kickoffs first');
    feed.setOdds(first, new Map(first.map((id) => [id, prices(id)])), { marketNames });
    assert.deepEqual(feed.due(c.t), [11, 12, 13, 14]);
    feed.setOdds([11, 12, 13, 14], new Map([11, 12, 13, 14].map((id) => [id, prices(id)])), { marketNames });
    assert.deepEqual(feed.due(c.t), [], 'all fresh: no call');
    c.t += 1.5 * MIN; // match 1 (within an hour: 2 minutes) is 75% there: not due yet
    assert.deepEqual(feed.due(c.t), []);
    c.t += 1 * MIN; // match 1 overdue; the 5-minute ones (1-6h ahead) are half way there and fill the call
    assert.deepEqual(feed.due(c.t), [1, 2, 3, 4, 5, 6]);
    feed.failed([1]);
    assert.deepEqual(feed.due(c.t), [], 'a failed match waits; the others alone are not overdue');
    c.t += 61_000;
    assert.equal(feed.due(c.t)[0], 1, 'and is tried again after a minute');
    feed.failed([1]);
    c.t += 61_000;
    assert.notEqual(feed.due(c.t)[0], 1, 'after a second failure, two minutes');
});

test('a due match kicking off within the hour goes before the never-priced ones: prices just before kickoff matter most', () => {
    const c = clock();
    const events = [event(1, 10, 0.5), ...Array.from({ length: 20 }, (_, i) => event(i + 2, 20, 30 + i))]; // one soon, 20 a day+ away
    const feed = feedOf(events, { c });
    const first = feed.due(c.t);
    assert.deepEqual(first, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    feed.setOdds(first, new Map(first.map((id) => [id, prices(id)])), { marketNames });
    c.t += 2.5 * MIN; // match 1 past its 2 minutes, and eleven matches still never priced
    assert.deepEqual(feed.due(c.t), [1, 11, 12, 13, 14, 15, 16, 17, 18, 19], 'match 1 first, though the never-priced alone would fill the call');
});

test('prices: main markets, main line only, named; each match asked for gets a change number', () => {
    const c = clock();
    const feed = feedOf([event(1, 10, 5), event(2, 10, 6)], { c });
    const before = feed.seq;
    c.t += 1000;
    const changed = feed.setOdds([1, 2, 99], new Map([[1, prices(1)]]), { marketNames, at: c.t });
    assert.equal(changed, 2, 'both changed: one got markets, the other none ([] after null)');
    assert.equal(feed.seq, before + 2, 'unknown ids are skipped');
    const [m1, m2] = parsed(feed.read());
    assert.equal(m1.oddsAt, new Date(c.t).toISOString());
    assert.deepEqual(m1.markets.map((m) => [m.name, m.lines.map((l) => l.line)]), [['Match Result', [null]], ['Total Goals', [2.5]]]);
    assert.deepEqual(m1.markets[1].lines[0].selections.map((s) => `${s.name} ${s.price}`), ['Over (2.5) 1.9', 'Under (2.5) 1.9']);
    assert.deepEqual(m2.markets, [], 'the site had none: [] (null is "not asked yet")');
    const next = feed.read().next;
    c.t += 1000;
    assert.equal(feed.setOdds([1], new Map([[1, prices(1)]]), { marketNames, at: c.t }), 0, 'the same prices: no change counted');
    const since = feed.read({ since: next });
    assert.deepEqual(parsed(since).map((m) => [m.id, m.oddsAt]), [[1, new Date(c.t).toISOString()]], 'but readers learn they were confirmed');
    feed.setOdds([1], new Map([[1, prices(1, 2.4)]]), { marketNames, at: c.t });
    assert.equal(parsed(feed.read())[0].markets[0].lines[0].selections[0].price, 2.4);
});

test('reads: by kickoff, filtered, paged; a full read is kept until the feed changes', () => {
    const c = clock();
    const events = [event(1, 10, 9, { markets: 300 }), event(2, 10, 1, { markets: 300 }), event(3, 20, 5, { sportId: 154830, countryId: 9722 })];
    const feed = feedOf(events, { c });
    assert.deepEqual(parsed(feed.read()).map((m) => m.id), [2, 1, 3], 'rank order: league by league, by kickoff');
    assert.deepEqual(parsed(feed.read({ order: 'kickoff' })).map((m) => m.id), [2, 3, 1]);
    assert.deepEqual(parsed(feed.read({ sportId: 154830 })).map((m) => m.id), [3]);
    assert.deepEqual(parsed(feed.read({ countryId: 97257 })).map((m) => m.id), [2, 1]);
    const page = feed.read({ limit: 2, offset: 1 });
    assert.deepEqual([parsed(page).map((m) => m.id), page.total, page.more], [[1, 3], 3, false]);
    assert.equal(feed.read({ limit: 1 }).more, true);
    const a = feed.read();
    assert.equal(feed.lastFull.json, a.json);
    feed.setOdds([3], new Map(), { marketNames });
    assert.equal(feed.lastFull, null, 'a change drops it');
    assert.notEqual(feed.read().json, a.json);
});

test('the feed is kept in a file: read back at a restart, less what kicked off since, numbered anew; a broken file is no feed', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'top-test-'));
    const file = path.join(dir, 'state', 'top.json');
    try {
        const c = clock();
        const feed = feedOf([event(1, 10, 1), event(2, 10, 2), event(3, 20, 3)], { c, file });
        feed.setOdds([1, 2], new Map([[1, prices(1)], [2, prices(2)]]), { marketNames });
        feed.drop(feed.entries.get(3));
        assert.equal(feed.save(), true);
        assert.equal(feed.save(), false, 'unchanged: not written again');
        assert.equal(feed.save({ force: true }), true);
        assert.deepEqual(fs.readdirSync(path.dirname(file)), ['top.json'], 'no temporary file left');

        c.t = NOW + 1.5 * H; // match 1 kicked off while the proxy was down
        const warnings = [];
        const back = new TopFeed({ file, now: c.now, logger: { warn: (m) => warnings.push(m) } });
        const loaded = back.load();
        assert.equal(loaded.matches, 1);
        assert.deepEqual([...back.entries.keys()], [2]);
        assert.equal(back.seq, NOW + 1.5 * H, 'change numbers start over from the clock, above every one given out before');
        assert.deepEqual([back.floor, back.epoch, back.removed], [back.seq, back.seq, []]);
        assert.equal(back.dirty, false, 'read back: nothing to write');
        assert.ok(!('removed' in JSON.parse(fs.readFileSync(file, 'utf8'))), 'no removals kept: readers start over');
        const before = back.read({ since: feed.seq });
        assert.deepEqual([before.reset, before.total, before.removed], [true, 1, []], 'a reader from before the restart starts over');
        assert.equal(back.read({ since: 0 }).reset, false);
        const next = back.read().next;
        back.setOdds([2], new Map([[2, prices(2, 2.4)]]), { marketNames });
        const after = back.read({ since: next });
        assert.deepEqual([after.reset, parsed(after).map((m) => m.id)], [false, [2]], 'and carries on from its next in this run');
        const [m2] = parsed(back.read());
        assert.equal(m2.markets[1].name, 'Total Goals', 'prices read back');
        assert.deepEqual(back.leagues.map((l) => l.id), [10, 20]);
        assert.equal(back.loaded.matches, 1);
        assert.deepEqual(warnings, []);

        fs.writeFileSync(file, '{ not json');
        const broken = new TopFeed({ file, now: c.now, logger: { warn: (m) => warnings.push(m) } });
        assert.equal(broken.load(), null);
        assert.equal(broken.seq, NOW + 1.5 * H, 'numbered anew all the same: a reader from before starts over');
        fs.writeFileSync(file, JSON.stringify({ format: 99, entries: [], order: [] }));
        assert.equal(new TopFeed({ file, logger: { warn: (m) => warnings.push(m) } }).load(), null);
        assert.equal(warnings.length, 2);
        assert.equal(new TopFeed({ file: path.join(dir, 'missing.json') }).load(), null, 'no file: no feed, no warning');
        assert.equal(warnings.length, 2);
        assert.equal(new TopFeed().load(), null);
        assert.equal(new TopFeed().save({ force: true }), false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('what /health shows of the feed', () => {
    const c = clock();
    const feed = feedOf([event(1, 10, 0.5), event(2, 10, 30)], { c });
    feed.setOdds([1], new Map([[1, prices(1)]]), { marketNames });
    c.t += 3 * MIN;
    const s = feed.snapshot();
    assert.deepEqual(s.odds, { priced: 1, withMarkets: 1, overdue: 2, oldestSec: 180 }, 'one never priced, one past its 2 minutes');
    assert.equal(s.matches, 2);
    assert.equal(s.leagues, 1);
    assert.equal(s.loaded, null);
});
