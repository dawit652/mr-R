// Upcoming matches (GET /api/matches): meribets' pre-match lists, every match not started yet - football in a list of
// its own, GET /pc/AD009/6046, every other sport in GET /pc/AD009/0. Its pages ask for both and merge them (its scripts
// of 12 Dec 2026: bindPrematchEvents([6046, 0]), the football list only while the site offers football), and so does
// mergeLists. The matches are read into plain fields, with the sport names of GET /pc/AD017/1 (1: English). proxy.js
// asks for the lists through the session page like /api/fetch does, and caches them (CACHE_RULES), so however often
// /api/matches is read, the site gets each list once a minute at most.
//
// A match list as meribets sent it on 12 Dec 2026 (test/matches.test.js): `Data` is keyed by event id (pc/AD009) or an
// array (lc/AD009, the live list), and each event is { AA id, AB sport, AC league, AD country, AE state (1 pre-match,
// 2 live, 3 finished), AI kickoff in ms, AJ outright, AQ home, AR away, AT league name, ... }. An outright (AJ true:
// "World Cup 2027" in AQ, no AR) is not a match. What the other codes mean is not known yet, so they are left out.
// Prices are not in the list: the site asks for them by encrypted POSTs, which odds.js makes (GET /api/odds).

export const FOOTBALL = 6046;
/** The pre-match lists, in the order the site's pages ask for them: football's, then every other sport's. */
export const MATCH_LIST_PATHS = [`/pc/AD009/${FOOTBALL}`, '/pc/AD009/0'];
export const SPORT_NAMES_PATH = '/pc/AD017/1';
export const EVENT_PREMATCH = 1;
export const EVENT_FINISHED = 3;

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const int = (v) => (Number.isSafeInteger(Number(v)) && v !== null && v !== '' ? Number(v) : null);
const isAnswer = (body) => body?.Status === 1 && Boolean(body.Data) && typeof body.Data === 'object';
const notAList = (body) => new Error(`the site answered no match list (Status ${JSON.stringify(body?.Status ?? null)})`);

/** One event of a match list ({pc,lc}/AD009), or null when it is not a match (an outright, or no id). */
export function listEvent(e) {
    if (!e || typeof e !== 'object' || e.AJ === true) return null;
    const id = int(e.AA);
    if (id === null) return null;
    const kickoff = Number(e.AI);
    return {
        id, sportId: int(e.AB), leagueId: int(e.AC), countryId: int(e.AD), state: int(e.AE),
        home: text(e.AQ), away: text(e.AR), league: text(e.AT),
        kickoffMs: Number.isFinite(kickoff) && kickoff > 0 ? kickoff : null,
    };
}

/** A match list's events, whichever form its `Data` takes. Throws on an answer that is not one (Status other than 1). */
export function listEvents(body) {
    if (!isAnswer(body)) throw notAList(body);
    return Array.isArray(body.Data) ? body.Data : Object.values(body.Data);
}

/**
 * Match lists as one, merged as the site's pages merge theirs: by event id, a later list's copy of an event replacing an
 * earlier one's. An answer that is no list (Status other than 1) is left out, as the pages leave it out; throws when
 * none of them is one. The result reads like a list: { Status: 1, Data: [events] }.
 */
export function mergeLists(bodies) {
    const byId = new Map();
    let refused = null;
    let lists = 0;
    for (const body of bodies) {
        if (!isAnswer(body)) {
            refused ??= body;
            continue;
        }
        lists++;
        for (const e of listEvents(body)) {
            const id = int(e?.AA);
            if (id !== null) byId.set(id, e);
        }
    }
    if (!lists) throw notAList(refused);
    return { Status: 1, Data: [...byId.values()] };
}

/** Sport id -> name, from /pc/AD017/<language> ({ Status: 1, Data: { 6046: "Football", ... } }); empty for anything else. */
export function sportNamesOf(body) {
    const names = new Map();
    if (!isAnswer(body)) return names;
    for (const [id, name] of Object.entries(body.Data)) if (int(id) !== null && text(name)) names.set(int(id), text(name));
    return names;
}

/**
 * The upcoming matches of a pre-match list: not started (state 1, or none given), no outrights, kicking off from
 * `fromMs` to `toMs` (epoch ms) when given, of one sport / league / country when given; by kickoff, then id, `limit`
 * of them from `offset`. `sports` counts the matches of each sport in that time range - what `sportId` can take.
 */
export function upcomingMatches(body, {
    sportNames = new Map(), sportId = null, leagueId = null, countryId = null, fromMs = null, toMs = null, limit = 500, offset = 0,
} = {}) {
    const inRange = [];
    for (const raw of listEvents(body)) {
        const e = listEvent(raw);
        if (!e || (e.state !== null && e.state !== EVENT_PREMATCH)) continue;
        if ((fromMs !== null || toMs !== null) && e.kickoffMs === null) continue; // a time range asked: unknown kickoffs are out
        if (fromMs !== null && e.kickoffMs < fromMs) continue;
        if (toMs !== null && e.kickoffMs > toMs) continue;
        inRange.push(e);
    }
    const perSport = new Map();
    for (const e of inRange) perSport.set(e.sportId, (perSport.get(e.sportId) ?? 0) + 1);
    const sports = [...perSport]
        .map(([id, matches]) => ({ id, name: sportNames.get(id) ?? null, matches }))
        .sort((a, b) => b.matches - a.matches || (a.id ?? 0) - (b.id ?? 0));
    const chosen = inRange
        .filter((e) => (sportId === null || e.sportId === sportId) && (leagueId === null || e.leagueId === leagueId)
            && (countryId === null || e.countryId === countryId))
        .sort((a, b) => (a.kickoffMs ?? Infinity) - (b.kickoffMs ?? Infinity) || a.id - b.id); // NaN (both unknown) -> by id
    const matches = chosen.slice(offset, offset + limit).map((e) => ({
        id: e.id, sportId: e.sportId, sport: sportNames.get(e.sportId) ?? null, leagueId: e.leagueId, league: e.league,
        countryId: e.countryId, home: e.home, away: e.away, kickoff: iso(e.kickoffMs),
    }));
    return { total: chosen.length, offset, more: offset + matches.length < chosen.length, sports, matches };
}
