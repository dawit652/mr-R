// The top feed (GET /api/top, GET /api/top/leagues; TOP_* settings): the upcoming matches of the site's best leagues, up
// to TOP_MATCHES (1600), with their main odds kept fresh in the background and served from memory - however often it is
// read, the site gets no call for it. proxy.js makes the calls; this file decides and keeps (test/top.test.js).
//
// Which leagues are best is read from the site itself (its answers and scripts of 12 Dec 2026):
//   - the operator's popular leagues, POST /pc/AD032 (Language_ID=1&Updated_Date=): [{ AA country, AB sport, AC league,
//     AD sequence, AE country name, AF league name, AG group, AH flag class, AI more league ids }]. Empty on meribets that
//     day; a league it lists comes before the ranked ones, in its order.
//   - how deep the site prices a league: AH, the odd count of each match in the match lists (UEFA Champions League 433,
//     Primera Nacional 335, Copa del Rey 98, Club Friendlies 12, Welsh Cup 2, a fight card 2-4);
//   - how much it is bet on: AL, each match's bet count (Champions League 4 a match, most matches 0);
//   - the operator's own order: the sequences its pages sort sports (/pc/AD016), countries (/pc/AD023) and leagues
//     (/pc/AD024) by - 1000 is none (World 1, Europe 1, Austria 7, Belgium 10; Mixed Martial Arts 80, Boxing 90).
// TOP_LEAGUES come first of all (the owner's choice), in their order; TOP_EXCLUDE_LEAGUES never; TOP_SPORTS, when set,
// keeps the feed to those sports, and TOP_EXCLUDE_SPORTS leaves sports out - by default every e-sport (isEsports). A
// league in TOP_LEAGUES is taken all the same. Simulated leagues ("Cyber Tennis AO2 Matches - Clay", "Volta Bundesliga
// 2x3", "LaLiga SRL") and the site's copies of real leagues for special markets ("Premier League - Cards and Corners":
// the same teams at the same time, their score counting corners or cards) are no real matches: TOP_EXCLUDE_LEAGUES
// leaves both out by default (simulated, special), and GET /api/results gives no result for them, nor for e-sports
// (notRealMatch). Let in, they come after every other league.
//
// The others are ranked by a score of 0-100, shown at GET /api/top/leagues:
//     45 x depth   the median odd count of its matches, on a log scale: 400 or more is 1
//   + 20 x bets    the bets on its matches, on a log scale: 100 or more is 1
//   + 15 x sport, 10 x country, 10 x league   the operator's order: 1 - sequence / 1000
//   +  2           a league already in the feed, so that the leagues at its edge do not come and go with each refresh
// Leagues are taken whole, best first, while their matches fit in TOP_MATCHES; the earliest matches of the first league
// that does not fit fill the rest (complete: false). Only matches kicking off within TOP_DAYS days count.
//
// Odds: each match's main markets, main line only (POST /pc/AD028, ten matches a call as the site asks), asked for again
// as they age - the nearer the kickoff, the sooner: within an hour of it every 2 minutes, within 6 hours every 5, a day
// 15, three days 30, later every 60 (times TOP_ODDS_AGE_SCALE). proxy.js makes one call every 60/TOP_ODDS_CALLS_PER_MIN
// seconds at most, for the ten matches most overdue - those kicking off within the hour first, then the ones never
// priced - topped up with ones half way there, so that no call goes out half empty, and none while there is nothing
// to ask. A match whose call failed waits apart from the others.
import fs from 'node:fs';
import path from 'node:path';
import { NO_SEQUENCE, matchView, namedEvent } from './matches.js';
import { BATCH, eventMarkets } from './odds.js';

export const POPULAR_LEAGUES_PATH = '/pc/AD032';
/** What the site's pages POST to POPULAR_LEAGUES_PATH: English, and every popular league (none "changed since"). */
export const POPULAR_LEAGUES_FORM = { Language_ID: 1, Updated_Date: null };
/** The tiers of the ranking, in order. */
export const TIERS = ['pinned', 'popular', 'ranked', 'demoted'];
export const WEIGHTS = Object.freeze({ depth: 45, bets: 20, sport: 15, country: 10, league: 10 });
export const KEPT_BONUS = 2;
const DEPTH_FULL = 400;
const BETS_FULL = 100;
const FILL_RATIO = 0.5; // a match half way to its next price check may fill a call that has room
const RETRY_MS = 60_000; // a match whose call failed: tried again after this, doubling, up to RETRY_MAX_MS
const RETRY_MAX_MS = 30 * 60_000;
/** How old a match's prices may get, by time to its kickoff: [until, age]. */
export const ODDS_AGES = Object.freeze([
    [3_600_000, 2 * 60_000], [6 * 3_600_000, 5 * 60_000], [24 * 3_600_000, 15 * 60_000], [72 * 3_600_000, 30 * 60_000], [Infinity, 60 * 60_000],
]);
const URGENT_MS = ODDS_AGES[0][0]; // a due match kicking off within this goes before every other (due)
const FILE_FORMAT = 1;

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
const int = (v) => (v !== null && v !== '' && v !== undefined && Number.isSafeInteger(Number(v)) ? Number(v) : null);
const round = (n, digits) => Math.round(n * 10 ** digits) / 10 ** digits;

/** How old prices may get for a match kicking off in `msToKickoff` (unknown: as for a far one), times `scale`. */
export function oddsTargetMs(msToKickoff, scale = 1) {
    const ms = Number.isFinite(msToKickoff) ? msToKickoff : Infinity;
    return ODDS_AGES.find(([until]) => ms <= until)[1] * scale;
}

/**
 * The league ids of the site's popular leagues (/pc/AD032) in the operator's order (AD sequence, then as listed): each
 * record's AC, then its AI (more league ids: a list, or ids in a string). [] for anything else - an answer that is no
 * list, or none listed (meribets, 12 Dec 2026).
 */
export function popularLeaguesOf(body) {
    if (body?.Status !== 1 || !body.Data || typeof body.Data !== 'object') return [];
    const records = (Array.isArray(body.Data) ? body.Data : Object.values(body.Data)).filter((r) => r && typeof r === 'object');
    const ordered = records.map((r, i) => ({ r, i, sequence: int(r.AD) ?? NO_SEQUENCE })).sort((a, b) => a.sequence - b.sequence || a.i - b.i);
    const ids = new Set();
    for (const { r } of ordered) {
        const more = r.AI === null || r.AI === undefined ? [] : Array.isArray(r.AI) ? r.AI : String(r.AI).split(/[\s,;]+/);
        for (const id of [r.AC, ...more].map(int)) if (id !== null && id > 0) ids.add(id);
    }
    return [...ids];
}

const SIMULATED = /\b(cyber|virtual|simulated|simulation|srl|e-?(soccer|football|basketball|hockey|cricket|tennis)|nba ?2k|fifa ?\d{2}|madden)\b|\bvolta\b(?=.*\b(\d+x\d+|league|liga|bundesliga|serie|cup)\b)/i;
const SPECIAL_MARKETS = /\b(corners|bookings|specials)\b/i;

/**
 * Why a league comes after every other: 'simulated' (played by a computer, or on a console) or 'special markets' (the
 * site's copy of a real league for its corners, bookings and the like), from its names or its sport's - else null.
 */
export function demotedFor(...names) {
    const given = names.filter((name) => typeof name === 'string');
    if (given.some((name) => SIMULATED.test(name))) return 'simulated';
    if (given.some((name) => SPECIAL_MARKETS.test(name))) return 'special markets';
    return null;
}

// E-sports, by the sport's name as the site gives it. On 12 Dec 2026 its sport list (/pc/AD016, /pc/AD017/1) had at least 30,
// among its other sports by id: "Counter-Strike: GO (CS:GO)", "Dota 2", "League of Legends (LoL)", "Valorant", "King of
// Glory (KoG)", "NBA 2K", "FIFA", "Rainbow Six (R6)", "E-Football", "E-Basketball", "E-Ice hockey", "Electronic sports"...
// (/pc/AD016: "E-Sports", "CS:GO", "DOTA 2", "LOL", "NBA2k"). The site's virtual sports are simulated, not e-sports.
const ESPORT_SPORT = new RegExp(`\\b(${[
    'e-?sports?', 'electronic sports', 'counter-?strike', 'cs:? ?go', 'cs2', 'dota', 'league of legends', 'lol', 'hearthstone',
    'heroes of the storm', 'king of glory', 'honou?r of kings', 'nba ?2k', 'overwatch', 'rocket league', 'starcraft', 'rainbow six',
    'artifact', 'warcraft', 'fifa', 'call of duty', 'smite', 'fortnite', 'pubg', 'valorant', 'street fighter', 'world of tanks',
    'mobile legends', 'arena of valor', 'apex legends', 'free fire', 'tekken', 'mortal kombat',
    'e-?(football|soccer|basketball|tennis|ice ?hockey|hockey|volleyball|cricket|fighting)',
].join('|')})\\b`, 'i');
// ...and by a league's name, for e-sports filed under a real sport ("Esoccer Battle - 8 mins play" under Football).
// Narrower than the sport names: a league may be called "FIFA World Cup".
const ESPORT_LEAGUE = /\be-?(sports?|soccer|football|basketball|hockey|tennis|volleyball|cricket)\b/i;

const esportSport = (sport) => typeof sport === 'string' && ESPORT_SPORT.test(sport);
const esportLeague = (...names) => names.some((name) => typeof name === 'string' && ESPORT_LEAGUE.test(name));

/** Whether a league is an e-sport's: by its sport's name, or by its own (`league`, `listName`). */
export function isEsports({ sport = null, league = null, listName = null } = {}) {
    return esportSport(sport) || esportLeague(league, listName);
}

/**
 * Why a match is no real match, as the feed's settings leave such leagues out - 'esports' (TOP_EXCLUDE_SPORTS=esports),
 * 'simulated' or 'special markets' (TOP_EXCLUDE_LEAGUES=simulated,special) - else null. A result of one is no match's
 * result either: a copy for special markets has the real match's teams and kickoff, and its score, with its two halves and
 * FT like any other, counts corners or cards ("Premier League - Cards and Corners" 2:2 at 78', 12 Dec 2026). proxy.js
 * leaves them out of GET /api/results with it, so that no reader takes such a count for the match's score.
 */
export function notRealMatch({ sport = null, league = null, listName = null } = {}, { esports = false, simulated = false, special = false } = {}) {
    if (esports && isEsports({ sport, league, listName })) return 'esports';
    const demoted = demotedFor(league, listName, sport);
    if (demoted === 'simulated' && simulated) return 'simulated';
    if (demoted === 'special markets' && special) return 'special markets';
    return null;
}

const median = (sorted) => (sorted.length ? (sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2) : 0);
const byKickoff = (a, b) => (a.kickoffMs ?? Infinity) - (b.kickoffMs ?? Infinity) || a.id - b.id; // NaN (both unknown) -> by id
const placed = (sequence) => 1 - Math.min(Math.max(sequence, 0), NO_SEQUENCE) / NO_SEQUENCE;
/** The earliest known kickoff of `entries` (Infinity: none). */
function earliestKickoff(entries) {
    let earliest = Infinity;
    for (const entry of entries) if (entry.kickoffMs !== null && entry.kickoffMs < earliest) earliest = entry.kickoffMs;
    return earliest;
}

/**
 * The leagues of `events` (matches.js listEvent, upcoming matches), best first: { ranked, excluded }, each league
 * { id, name, sportId, sport, countryId, country, tier, reason, score, parts, sequences, depth, bets, matches: [events
 * by kickoff], nextKickoffMs }, the ranked ones with their `rank` (1 = best).
 *   signals: { names: { sports, countries, leagues, catalogue } (Maps, as matches.js namedEvent and leagueCatalogue give
 *            them), sportSequences, countrySequences (Maps id -> sequence), popular: [league ids] }
 *   options: { pinned: [league ids] (TOP_LEAGUES), exclude: [league ids] (TOP_EXCLUDE_LEAGUES), sports: [sport ids]
 *            (TOP_SPORTS; none: every sport), excludeSports: [sport ids] and excludeEsports (TOP_EXCLUDE_SPORTS; an e-sport
 *            listed in `sports` is taken all the same, an e-sport's league under another sport not), excludeSimulated and
 *            excludeSpecial (TOP_EXCLUDE_LEAGUES=simulated,special: the leagues demotedFor calls so), kept: Set of the
 *            league ids in the feed now }
 * A pinned league is ranked whatever its sport; excluded ones are in `excluded`, with the setting that left them out.
 */
export function rankLeagues(events, { names = {}, sportSequences = new Map(), countrySequences = new Map(), popular = [] } = {},
    { pinned = [], exclude = [], sports = [], excludeSports = [], excludeEsports = false, excludeSimulated = false, excludeSpecial = false,
        kept = new Set() } = {}) {
    const pinnedAt = new Map(pinned.map((id, i) => [id, i]));
    const popularAt = new Map(popular.map((id, i) => [id, i]));
    const excludedIds = new Set(exclude);
    const wantedSports = new Set(sports);
    const unwantedSports = new Set(excludeSports);
    /** The setting that leaves a league out, or null. */
    const excludedBy = (league, listName, demoted) => {
        if (league.tier === 'pinned') return null;
        if (excludedIds.has(league.id)) return 'TOP_EXCLUDE_LEAGUES';
        if (unwantedSports.has(league.sportId)) return 'TOP_EXCLUDE_SPORTS';
        if (excludeEsports && (esportSport(league.sport) ? !wantedSports.has(league.sportId) : esportLeague(league.name, listName))) {
            return 'TOP_EXCLUDE_SPORTS=esports';
        }
        if (wantedSports.size && !wantedSports.has(league.sportId)) return 'TOP_SPORTS';
        if (demoted === 'simulated' && excludeSimulated) return 'TOP_EXCLUDE_LEAGUES=simulated';
        if (demoted === 'special markets' && excludeSpecial) return 'TOP_EXCLUDE_LEAGUES=special';
        return null;
    };
    const byId = new Map();
    for (const e of events) {
        if (e.leagueId === null || e.leagueId === undefined) continue;
        let league = byId.get(e.leagueId);
        if (!league) {
            const named = namedEvent(e, names);
            league = {
                id: e.leagueId, name: named.league ?? names.catalogue?.get(e.leagueId)?.name ?? null, listName: e.league,
                sportId: e.sportId, sport: named.sport, countryId: e.countryId, country: named.country, matches: [],
            };
            byId.set(e.leagueId, league);
        }
        league.matches.push(e);
    }
    const ranked = [];
    const excluded = [];
    for (const { listName, ...league } of byId.values()) {
        league.matches.sort(byKickoff);
        const depth = median(league.matches.map((e) => e.markets ?? 0).sort((a, b) => a - b));
        const bets = league.matches.reduce((sum, e) => sum + (e.bets ?? 0), 0);
        const sequences = {
            sport: sportSequences.get(league.sportId) ?? NO_SEQUENCE,
            country: countrySequences.get(league.countryId) ?? NO_SEQUENCE,
            league: names.catalogue?.get(league.id)?.sequence ?? NO_SEQUENCE,
        };
        const parts = {
            depth: Math.log1p(Math.min(depth, DEPTH_FULL)) / Math.log1p(DEPTH_FULL),
            bets: Math.log1p(Math.min(bets, BETS_FULL)) / Math.log1p(BETS_FULL),
            sport: placed(sequences.sport), country: placed(sequences.country), league: placed(sequences.league),
        };
        const keptBonus = kept.has(league.id) ? KEPT_BONUS : 0;
        const score = Object.entries(WEIGHTS).reduce((sum, [part, weight]) => sum + weight * parts[part], keptBonus);
        const demoted = demotedFor(league.name, listName, league.sport);
        const tier = pinnedAt.has(league.id) ? 'pinned' : popularAt.has(league.id) ? 'popular' : demoted ? 'demoted' : 'ranked';
        const reason = { pinned: 'TOP_LEAGUES', popular: "the site's popular leagues", demoted, ranked: null }[tier];
        const out = { ...league, tier, reason, score, parts: { ...parts, kept: keptBonus }, sequences, depth, bets, nextKickoffMs: league.matches[0]?.kickoffMs ?? null };
        const why = excludedBy(out, listName, demoted);
        if (why) excluded.push({ ...out, excludedBy: why });
        else ranked.push(out);
    }
    const tierOf = (l) => TIERS.indexOf(l.tier);
    ranked.sort((a, b) => tierOf(a) - tierOf(b)
        || (a.tier === 'pinned' ? pinnedAt.get(a.id) - pinnedAt.get(b.id) : 0)
        || (a.tier === 'popular' ? popularAt.get(a.id) - popularAt.get(b.id) : 0)
        || b.score - a.score
        || (a.nextKickoffMs ?? Infinity) - (b.nextKickoffMs ?? Infinity)
        || a.id - b.id);
    ranked.forEach((league, i) => { league.rank = i + 1; });
    excluded.sort((a, b) => b.score - a.score || a.id - b.id);
    return { ranked, excluded };
}

/**
 * The feed's matches from ranked leagues (rankLeagues): whole leagues, best first, while they fit in `maxMatches`; the
 * earliest matches of the first one that does not fit fill the rest. { matches: [{ event, league }] in that order,
 * chosen: Map(league id -> { selected, complete }) }.
 */
export function selectTop(ranked, maxMatches) {
    const matches = [];
    const chosen = new Map();
    for (const league of ranked) {
        const room = maxMatches - matches.length;
        if (room <= 0) break;
        const taken = league.matches.slice(0, room);
        for (const event of taken) matches.push({ event, league });
        chosen.set(league.id, { selected: taken.length, complete: taken.length === league.matches.length });
    }
    return { matches, chosen };
}

/** A league as GET /api/top/leagues shows it. */
function leagueView(league, chosen) {
    const { matches, nextKickoffMs, score, parts, ...rest } = league;
    const pick = chosen?.get(league.id);
    return {
        rank: league.rank ?? null, ...rest, score: round(score, 1), parts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, round(v, 3)])),
        matches: matches.length, selected: pick?.selected ?? 0, complete: pick ? pick.complete : false, nextKickoff: iso(nextKickoffMs),
    };
}

const VIEW_FIELDS = ['id', 'sportId', 'sport', 'leagueId', 'league', 'countryId', 'country', 'homeId', 'home', 'awayId', 'away', 'kickoff'];
const sameView = (a, b) => VIEW_FIELDS.every((field) => a[field] === b[field]);

/**
 * The feed: its matches (in league rank order), their odds, and a change number per match, so that readers can take
 * only what changed since their last read (`next` -> `since`). Every change to a match - in, its details, its prices
 * asked for again (changed or confirmed: `oddsAt` moves on), out - gets the next number; matches that left come as
 * `removed` ids, the last `maxRemoved` of them (a reader that fell further behind starts over: `reset`). `version`
 * moves on with every change a full read shows (the order too), and only then: ETags, with `epoch`. Kept in `file`, so
 * that a restart serves it at once.
 *
 * The numbers start over with each start (load): above every number given out before - the clock in ms, which no
 * feed's changes outrun - so that every `since` from before is one the feed knows it can't answer (`reset`). The file
 * is written every few minutes: after a crash, the numbers given out since were lost with the changes they numbered,
 * so no reader's place can be trusted across a restart.
 */
export class TopFeed {
    constructor({ file = null, now = Date.now, oddsAgeScale = 1, maxRemoved = 10_000, logger = { info() {}, warn() {} } } = {}) {
        this.file = file;
        this.now = now;
        this.oddsAgeScale = oddsAgeScale;
        this.maxRemoved = maxRemoved;
        this.logger = logger;
        this.entries = new Map(); // match id -> entry
        this.order = [];          // match ids: league rank, then kickoff
        this.seq = 0;             // number of the newest change
        this.epoch = 0;           // the first number of this run (load): ETags, with version
        this.version = 0;         // moves on with every change a full read shows, and only then: for ETags
        this.updatedAt = 0;       // when it last did
        this.removed = [];        // { id, seq, sportId, leagueId, countryId }, oldest first
        this.floor = 0;           // removals up to this number are forgotten
        this.leagues = [];        // the last ranking, as GET /api/top/leagues shows it
        this.excluded = [];       // leagues the settings left out
        this.listAt = 0;          // when the site's lists of the last selection were read
        this.selectedAt = 0;      // when the selection was last made
        this.leaguesJson = '';    // the ranking as last kept, to see whether it changed
        this.nextKickoffMs = Infinity;
        this.dirty = false;
        this.savedAt = 0;
        this.loaded = null;       // { matches, savedAt } once read back from `file`
        this.lastFull = null;     // the last full read's JSON: { key, json }
    }

    changed() {
        this.version++;
        this.updatedAt = this.now();
        this.dirty = true;
        this.lastFull = null;
    }

    /** The league ids in the feed now (rankLeagues' `kept`). */
    leagueIds() {
        return new Set([...this.entries.values()].map((entry) => entry.leagueId));
    }

    /**
     * A new selection (selectTop) takes the feed's place: matches new to it come in, ones whose details changed (their
     * names, their kickoff) come again, ones not selected any more leave. `ranked` / `excluded`: rankLeagues', for GET
     * /api/top/leagues; `names`: as matches.js matchView takes them; `listAt`: when the site's lists were read. Returns
     * whether the feed changed.
     */
    update({ matches, chosen, ranked = [], excluded = [], names = {}, listAt = this.now() }) {
        const now = this.now();
        const order = [];
        const seen = new Set();
        let changed = false;
        for (const { event } of matches) {
            if ((event.kickoffMs !== null && event.kickoffMs <= now) || seen.has(event.id)) continue; // kicked off since the lists were read
            seen.add(event.id);
            order.push(event.id);
            const view = matchView(event, names);
            const entry = this.entries.get(event.id);
            if (entry && sameView(entry.match, view)) continue;
            const next = entry ?? { id: event.id, marketsJson: null, oddsAt: 0, changedAt: 0, triedAt: 0, fails: 0 };
            Object.assign(next, {
                match: view, kickoffMs: event.kickoffMs, sportId: event.sportId, leagueId: event.leagueId, countryId: event.countryId,
                seq: ++this.seq, json: null, plain: null,
            });
            this.entries.set(event.id, next);
            changed = true;
        }
        for (const entry of [...this.entries.values()]) {
            if (seen.has(entry.id)) continue;
            this.drop(entry);
            changed = true;
        }
        if (order.length !== this.order.length || order.some((id, i) => id !== this.order[i])) changed = true;
        this.order = order;
        this.leagues = ranked.map((league) => leagueView(league, chosen));
        this.excluded = excluded.map((league) => leagueView(league, null));
        const leaguesJson = JSON.stringify([this.leagues, this.excluded]);
        if (leaguesJson !== this.leaguesJson) this.dirty = true; // kept in the file, but not shown by /api/top
        this.leaguesJson = leaguesJson;
        this.listAt = listAt;
        this.selectedAt = now;
        if (this.loaded) changed = true; // no longer the copy read back from the file (`stale` in /api/top)
        this.loaded = null;
        this.nextKickoffMs = earliestKickoff(this.entries.values());
        if (changed) this.changed();
        return changed;
    }

    /** A match leaves the feed. */
    drop(entry) {
        this.entries.delete(entry.id);
        this.removed.push({ id: entry.id, seq: ++this.seq, sportId: entry.sportId, leagueId: entry.leagueId, countryId: entry.countryId });
        if (this.removed.length > this.maxRemoved) this.floor = this.removed.splice(0, this.removed.length - this.maxRemoved).at(-1).seq;
        this.changed();
    }

    /** Matches that kicked off leave the feed (it serves upcoming matches only). */
    expire(now = this.now()) {
        if (now < this.nextKickoffMs) return 0;
        let gone = 0;
        let next = Infinity;
        for (const entry of [...this.entries.values()]) {
            if (entry.kickoffMs !== null && entry.kickoffMs <= now) {
                this.drop(entry);
                gone++;
            } else if (entry.kickoffMs !== null) next = Math.min(next, entry.kickoffMs);
        }
        if (gone) this.order = this.order.filter((id) => this.entries.has(id));
        this.nextKickoffMs = next;
        return gone;
    }

    /**
     * The `batch` matches whose prices are most overdue (their age over the age their kickoff allows), topped up with
     * ones half way there; none when no match is overdue - then no call is worth making. Due matches kicking off within
     * the hour come first: the prices just before kickoff matter most, and a first round of 1600 matches takes 15-20
     * minutes, in which they would otherwise wait behind matches days away (seen on meribets, 13 Dec 2026). Then the
     * never-priced, then the most overdue; the nearest kickoffs first. A match whose last call failed waits RETRY_MS,
     * doubling with each failure.
     */
    due(now = this.now(), batch = BATCH) {
        const candidates = [];
        let overdue = false;
        for (const entry of this.entries.values()) {
            if (entry.kickoffMs !== null && entry.kickoffMs <= now) continue;
            if (entry.fails && now - entry.triedAt < Math.min(RETRY_MS * 2 ** (entry.fails - 1), RETRY_MAX_MS)) continue;
            const toKickoff = entry.kickoffMs === null ? null : entry.kickoffMs - now;
            const ratio = entry.oddsAt ? (now - entry.oddsAt) / oddsTargetMs(toKickoff, this.oddsAgeScale) : Infinity;
            if (ratio < FILL_RATIO) continue;
            overdue ||= ratio >= 1;
            const urgent = ratio >= 1 && toKickoff !== null && toKickoff <= URGENT_MS;
            candidates.push({ entry, ratio, urgent });
        }
        if (!overdue) return [];
        // NaN (both never priced) -> by kickoff
        candidates.sort((a, b) => b.urgent - a.urgent || b.ratio - a.ratio || byKickoff(a.entry, b.entry));
        return candidates.slice(0, batch).map((c) => c.entry.id);
    }

    /**
     * Prices for `ids` (one call's matches), as odds.js oddsByEvent gives them: each match's main markets, main line
     * only, named with `marketNames` and its teams. A match the answer has nothing for has no markets ([]). Each match
     * asked for gets a new change number - its `oddsAt` moved on, whether its prices changed or not. Returns how many
     * matches' markets changed.
     */
    setOdds(ids, byEvent, { marketNames = new Map(), at = this.now() } = {}) {
        let changed = 0;
        let asked = 0;
        for (const id of ids) {
            const entry = this.entries.get(id);
            if (!entry) continue; // left the feed while the call was out
            const markets = eventMarkets(byEvent.get(id) ?? [], { marketNames, home: entry.match.home, away: entry.match.away, lines: 'main' });
            const json = JSON.stringify(markets);
            if (json !== entry.marketsJson) {
                Object.assign(entry, { marketsJson: json, changedAt: at });
                changed++;
            }
            Object.assign(entry, { oddsAt: at, triedAt: at, fails: 0, json: null, seq: ++this.seq });
            asked++;
        }
        if (asked) this.changed();
        return changed;
    }

    /** A call for `ids` failed: they wait apart from the others (due). */
    failed(ids, at = this.now()) {
        for (const id of ids) {
            const entry = this.entries.get(id);
            if (entry) Object.assign(entry, { triedAt: at, fails: entry.fails + 1 });
        }
    }

    /** One match as a read shows it: its details, and - `odds` - when its prices were confirmed, and its markets (null: not asked yet). */
    entryJson(entry, odds) {
        if (!odds) return (entry.plain ??= JSON.stringify(entry.match));
        entry.json ??= `${JSON.stringify(entry.match).slice(0, -1)},"oddsAt":${JSON.stringify(iso(entry.oddsAt))},"markets":${entry.marketsJson ?? 'null'}}`;
        return entry.json;
    }

    /**
     * The feed's upcoming matches - of one sport / league / country when given - as JSON (`json`, an array), in league
     * rank order or by kickoff (`order`), `limit` from `offset`: { json, total, offset, more, next, reset, removed }. With
     * `since` (a read's `next`), only what changed after it, in the order it changed: the matches as they are now, and
     * the ids of the ones that left (`removed`); `limit` of them, `next` the number to read on from. A `since` the feed
     * can't answer (from before what it remembers, or after its newest change: a feed started over) reads it all, with
     * `reset`.
     */
    read({ since = null, sportId = null, leagueId = null, countryId = null, odds = true, order = 'rank', limit = Infinity, offset = 0 } = {}) {
        this.expire();
        const wanted = (x) => (sportId === null || x.sportId === sportId) && (leagueId === null || x.leagueId === leagueId)
            && (countryId === null || x.countryId === countryId);
        const reset = since !== null && since > 0 && (since < this.floor || since > this.seq);
        if (since === null || since === 0 || reset) {
            const plain = sportId === null && leagueId === null && countryId === null && offset === 0 && limit === Infinity;
            const key = `${this.version}|${odds}|${order}`;
            if (plain && this.lastFull?.key === key) return { json: this.lastFull.json, total: this.lastFull.total, offset, more: false, next: this.seq, reset, removed: [] };
            let list = this.order.map((id) => this.entries.get(id)).filter((entry) => entry && wanted(entry));
            if (order === 'kickoff') list = list.sort(byKickoff);
            const page = list.slice(offset, offset + limit);
            const json = `[${page.map((entry) => this.entryJson(entry, odds)).join(',')}]`;
            if (plain) this.lastFull = { key, json, total: list.length };
            return { json, total: list.length, offset, more: offset + page.length < list.length, next: this.seq, reset, removed: [] };
        }
        const changes = [
            ...[...this.entries.values()].filter((entry) => entry.seq > since && wanted(entry)).map((entry) => ({ seq: entry.seq, entry })),
            ...this.removed.filter((r) => r.seq > since && wanted(r)).map((r) => ({ seq: r.seq, removed: r.id })),
        ].sort((a, b) => a.seq - b.seq);
        const page = changes.slice(0, limit);
        const more = page.length < changes.length;
        const matches = page.filter((c) => c.entry);
        return {
            json: `[${matches.map((c) => this.entryJson(c.entry, odds)).join(',')}]`,
            total: changes.length, offset: 0, more, next: more ? page.at(-1).seq : this.seq, reset: false,
            removed: page.filter((c) => c.removed !== undefined).map((c) => c.removed),
        };
    }

    /** What /health shows: matches, leagues, how fresh the prices are. */
    snapshot(now = this.now()) {
        let priced = 0;
        let withMarkets = 0;
        let overdue = 0;
        let oldest = 0;
        for (const entry of this.entries.values()) {
            if (entry.kickoffMs !== null && entry.kickoffMs <= now) continue;
            if (entry.oddsAt) {
                priced++;
                if (entry.marketsJson !== '[]') withMarkets++;
                oldest = Math.max(oldest, now - entry.oddsAt);
            }
            const target = oddsTargetMs(entry.kickoffMs === null ? null : entry.kickoffMs - now, this.oddsAgeScale);
            if (!entry.oddsAt || now - entry.oddsAt >= target) overdue++;
        }
        return {
            matches: this.entries.size, leagues: this.leagues.filter((l) => l.selected).length, seq: this.seq, version: this.version,
            updatedAt: iso(this.updatedAt), listAt: iso(this.listAt), selectedAt: iso(this.selectedAt),
            odds: { priced, withMarkets, overdue, oldestSec: Math.round(oldest / 1000) },
            file: this.file, savedAt: iso(this.savedAt), loaded: this.loaded && { ...this.loaded, savedAt: iso(this.loaded.savedAt) },
        };
    }

    // -- file -----------------------------------------------------------------------------------------------------

    /** This run's change numbers: from above every one given out before (the class comment). Readers from before start over. */
    startNumbering() {
        this.seq = Math.max(this.seq, Math.floor(this.now()));
        this.floor = this.seq;
        this.epoch = this.seq;
        this.removed = [];
    }

    /**
     * Reads `file`: the feed as it was saved, less the matches that kicked off since, with this run's numbering (a
     * missing or broken file too). Never throws: a missing or broken file is no feed yet.
     */
    load() {
        if (!this.file) return null;
        let data;
        try {
            data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        } catch (err) {
            if (err.code !== 'ENOENT') this.logger.warn(`[top] ignoring ${this.file}: ${err.message}`);
            this.startNumbering();
            return null;
        }
        if (data?.format !== FILE_FORMAT || !Array.isArray(data.entries) || !Array.isArray(data.order)) {
            this.logger.warn(`[top] ignoring ${this.file}: unexpected format`);
            this.startNumbering();
            return null;
        }
        for (const e of data.entries) {
            if (int(e?.id) === null || int(e.seq) === null || !e.match || typeof e.match !== 'object') continue;
            this.entries.set(e.id, {
                id: e.id, match: e.match, kickoffMs: int(e.kickoffMs), sportId: int(e.sportId), leagueId: int(e.leagueId), countryId: int(e.countryId),
                marketsJson: Array.isArray(e.markets) ? JSON.stringify(e.markets) : null, oddsAt: int(e.oddsAt) ?? 0, changedAt: int(e.changedAt) ?? 0,
                triedAt: 0, fails: 0, seq: e.seq, json: null, plain: null,
            });
        }
        this.order = data.order.filter((id) => this.entries.has(id));
        this.seq = int(data.seq) ?? 0;
        for (const { seq } of this.entries.values()) if (seq > this.seq) this.seq = seq;
        this.leagues = Array.isArray(data.leagues) ? data.leagues : [];
        this.excluded = Array.isArray(data.excluded) ? data.excluded : [];
        this.listAt = int(data.listAt) ?? 0;
        this.selectedAt = int(data.selectedAt) ?? 0;
        this.leaguesJson = JSON.stringify([this.leagues, this.excluded]);
        this.nextKickoffMs = earliestKickoff(this.entries.values());
        this.expire();
        this.startNumbering();
        this.loaded = { matches: this.entries.size, savedAt: Date.parse(data.savedAt) || 0 };
        this.changed();
        this.updatedAt = int(data.updatedAt) ?? this.updatedAt;
        this.dirty = false;
        return { file: this.file, matches: this.entries.size, savedAt: data.savedAt ?? null };
    }

    /** Writes `file` when something changed (or `force`), through a temporary file so that a crash never leaves half a file. */
    save({ force = false } = {}) {
        if (!this.file || (!this.dirty && !force)) return false;
        const at = this.now();
        const entries = [...this.entries.values()].map((entry) => ({
            id: entry.id, match: entry.match, kickoffMs: entry.kickoffMs, sportId: entry.sportId, leagueId: entry.leagueId, countryId: entry.countryId,
            markets: entry.marketsJson === null ? null : JSON.parse(entry.marketsJson), oddsAt: entry.oddsAt, changedAt: entry.changedAt, seq: entry.seq,
        }));
        // No removals and no reader's place: readers start over after a restart (the class comment).
        const body = JSON.stringify({
            format: FILE_FORMAT, savedAt: iso(at), seq: this.seq, updatedAt: this.updatedAt, listAt: this.listAt, selectedAt: this.selectedAt,
            order: this.order, entries, leagues: this.leagues, excluded: this.excluded,
        });
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        const tmp = `${this.file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, body);
        fs.renameSync(tmp, this.file);
        this.dirty = false;
        this.savedAt = at;
        return true;
    }
}
