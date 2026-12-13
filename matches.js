// Upcoming matches (GET /api/matches) and leagues (GET /api/leagues): meribets' pre-match lists, every match not started
// yet - football in a list of its own, GET /pc/AD009/6046, every other sport in GET /pc/AD009/0. Its pages ask for both
// and merge them (its scripts of 12 Dec 2026: bindPrematchEvents([6046, 0]), the football list only while the site
// offers football), and so does mergeLists. mr-r reads only the sports of its SPORTS setting - football by default,
// so only football's list is asked for (matchListPaths) - and keeps only their matches (mergeLists). The matches are
// read into plain fields, with the display names of the site's name lists (below). proxy.js asks for the lists through
// the session page like /api/fetch does, and caches them (CACHE_RULES), so however often /api/matches is read, the site
// gets each list once a minute at most.
//
// What the site answers (12 Dec 2026, decoded from its own scripts; test/matches.test.js). Answers come in the
// `{ Status: 1, Data }` envelope and are read defensively - anything else reads as no list, or as no names:
//
//   /pc/AD009/6046, /pc/AD009/0   `Data` keyed by event id; /lc/AD009 (the live list, POST {}) an array. Each event:
//       AA id, AB sport id, AC league id, AD country id, AE status (1 pre-match, 2 live, 3 finished), AF home team id,
//       AG away team id, AH odd count, AI kickoff in ms, AJ outright, AK upcoming, AL bet count, AM event time,
//       AN period, AO score, AP set scores, AQ home name, AR away name, AS bet status, AT league name, AU live delay,
//       AV MBC. An outright (AJ true: "World Cup 2027" in AQ, no AR) is not a match.
//   /pc/AD017/1   { id: name }   sport names (1: English)
//   /pc/AD018/1   { id: name }   country display names (empty on 12 Dec 2026)
//   /pc/AD019/1   { id: name }   league display names, about 594 ("545": "La Liga")
//   /pc/AD020/1   { id: name }   team display names, about 5704 (157 KB)
//   /pc/AD016     { id: { AA id, AB sport name, AC sequence, AD pre-match, AE live } }, about 246
//   /pc/AD023     { id: { AA id, AB country name, AC sequence, AD flag class } }, about 301 ("971": World, "wd")
//   /pc/AD024     [{ AA league id, AB league name, AC sequence }], about 11364 with duplicates; no sport, no country
//
// A sequence (Sequence_No) is the operator's own order, which the site's pages sort by - sports, then countries, then
// leagues; 1000 is "none" (12 Dec 2026: World 1, Europe 1, Austria 7, Belgium 10, most others 1000). The page reads
// /pc/AD024 into a table by league id, so of a league listed twice the later entry counts.
//
// How the site names things: translate("L" + leagueId, { Default: event.AT }) - a league's AD019 name, else the event's
// own; a team's AD020 name, else AQ/AR; a country's AD018 name, else AD023's AB. It reloads league names hourly and
// country names daily; proxy.js caches them as long (CACHE_RULES).
// Prices are not in the list: the site asks for them by encrypted POSTs, which odds.js makes (GET /api/odds).

export const FOOTBALL = 6046;
/** The pre-match lists, in the order the site's pages ask for them: football's, then every other sport's. */
export const MATCH_LIST_PATHS = [`/pc/AD009/${FOOTBALL}`, '/pc/AD009/0'];
export const SPORT_NAMES_PATH = '/pc/AD017/1';
export const COUNTRY_NAMES_PATH = '/pc/AD018/1';
export const LEAGUE_NAMES_PATH = '/pc/AD019/1';
export const TEAM_NAMES_PATH = '/pc/AD020/1';
export const COUNTRIES_PATH = '/pc/AD023';
export const LEAGUES_PATH = '/pc/AD024';
export const SPORTS_LIST_PATH = '/pc/AD016';
/** The operator's "no place in its order" (the site's pages read a missing sequence as this too). */
export const NO_SEQUENCE = 1000;
export const EVENT_PREMATCH = 1;
export const EVENT_LIVE = 2;
export const EVENT_FINISHED = 3;

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const int = (v) => (Number.isSafeInteger(Number(v)) && v !== null && v !== '' ? Number(v) : null);

/** Whether a sport is one of `sports` (sport ids; null: every sport). */
export const isReadSport = (sportId, sports = null) => sports === null || sports.includes(sportId);

/**
 * The pre-match lists that hold the matches of `sports` (sport ids; null: every sport), in the site's order: football's
 * when football is one of them, every other sport's when another one is.
 */
export function matchListPaths(sports = null) {
    const [football, others] = MATCH_LIST_PATHS;
    if (sports === null) return [football, others];
    return [...(sports.includes(FOOTBALL) ? [football] : []), ...(sports.some((id) => id !== FOOTBALL) ? [others] : [])];
}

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
        homeId: int(e.AF), awayId: int(e.AG), home: text(e.AQ), away: text(e.AR), league: text(e.AT),
        kickoffMs: Number.isFinite(kickoff) && kickoff > 0 ? kickoff : null, markets: int(e.AH), bets: int(e.AL), score: text(e.AO),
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
 * none of them is one. Only the events of `sports` are kept (sport ids; null: every sport). The result reads like a
 * list: { Status: 1, Data: [events] }.
 */
export function mergeLists(bodies, sports = null) {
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
            if (id !== null && isReadSport(int(e.AB), sports)) byId.set(id, e);
        }
    }
    if (!lists) throw notAList(refused);
    return { Status: 1, Data: [...byId.values()] };
}

/** Id -> name, from a name list ({ Status: 1, Data: { 6046: "Football", ... } }: AD017-AD020); empty for anything else. */
export function namesOf(body) {
    const names = new Map();
    if (!isAnswer(body) || Array.isArray(body.Data)) return names;
    for (const [id, name] of Object.entries(body.Data)) if (int(id) !== null && text(name)) names.set(int(id), text(name));
    return names;
}

/** Sport id -> name, from /pc/AD017/<language>. */
export const sportNamesOf = namesOf;

/** The records of an answer whose `Data` is an array or keyed by id; [] for anything else. */
const recordsOf = (body) => (isAnswer(body) ? (Array.isArray(body.Data) ? body.Data : Object.values(body.Data)) : [])
    .filter((r) => r && typeof r === 'object');

/**
 * Country id -> name as the site shows it: the display name of /pc/AD018/<language> (`ad018`), else the name in the
 * country list /pc/AD023 (`ad023`: { AA id, AB name, ... }). Either may be missing or no answer.
 */
export function countriesOf(ad023, ad018) {
    const countries = new Map();
    for (const c of recordsOf(ad023)) {
        const id = int(c.AA);
        if (id !== null && text(c.AB)) countries.set(id, text(c.AB));
    }
    for (const [id, name] of namesOf(ad018)) countries.set(id, name);
    return countries;
}

/**
 * Every league the site knows, from /pc/AD024 ([{ AA league id, AB name, AC sequence }], each league there once or
 * more): league id -> { id, name, sequence }, each league once. As the site's page reads it, a later entry of a league
 * counts over an earlier one (an entry without a name keeps the name before it); a sequence that is missing or 0 is
 * NO_SEQUENCE, as the page reads it.
 */
export function leagueCatalogue(ad024) {
    const leagues = new Map();
    for (const l of recordsOf(ad024)) {
        const id = int(l.AA);
        if (id === null) continue;
        const name = text(l.AB) ?? leagues.get(id)?.name ?? null;
        if (name === null) continue;
        leagues.set(id, { id, name, sequence: int(l.AC) || NO_SEQUENCE });
    }
    return leagues;
}

/** Id -> the operator's sequence, from a list of { AA id, AC sequence } (/pc/AD016 sports, /pc/AD023 countries). */
export function sequencesOf(body) {
    const sequences = new Map();
    for (const r of recordsOf(body)) {
        const id = int(r.AA);
        if (id !== null) sequences.set(id, int(r.AC) ?? NO_SEQUENCE);
    }
    return sequences;
}

/** The name the site shows for `id` (a display name of `names`), else `fallback`. */
const shown = (names, id, fallback) => (id !== null && id !== undefined && names?.get(id)) || fallback || null;

/**
 * The display names of an event as the site shows them, from `names` ({ sports, countries, leagues, teams }: Maps,
 * each optional) and the event's own names (a matches.js listEvent).
 */
export function namedEvent(e, names = {}) {
    return {
        sport: shown(names.sports, e.sportId, null),
        country: shown(names.countries, e.countryId, null),
        league: shown(names.leagues, e.leagueId, e.league),
        home: shown(names.teams, e.homeId, e.home),
        away: shown(names.teams, e.awayId, e.away),
    };
}

/** A match as the API serves it (GET /api/matches, /api/top): ids, the site's display names, kickoff. */
export function matchView(e, names = {}) {
    const named = namedEvent(e, names);
    return {
        id: e.id, sportId: e.sportId, sport: named.sport, leagueId: e.leagueId, league: named.league, countryId: e.countryId,
        country: named.country, homeId: e.homeId, home: named.home, awayId: e.awayId, away: named.away, kickoff: iso(e.kickoffMs),
    };
}

/** The upcoming matches of a match list: not started (state 1, or none given), no outrights. */
export function upcomingEvents(body) {
    const events = [];
    for (const raw of listEvents(body)) {
        const e = listEvent(raw);
        if (e && (e.state === null || e.state === EVENT_PREMATCH)) events.push(e);
    }
    return events;
}

const byName = (a, b) => (a === null) - (b === null) || (a ?? '').localeCompare(b ?? '');

/**
 * The leagues of a pre-match list that have upcoming matches, with their counts: [{ id, name, sportId, sport,
 * countryId, country, matches, nextKickoff }], by sport, then country, then league name (names without one last).
 * `names`: { sports, countries, leagues, teams, catalogue } - Maps, each optional; `catalogue` is leagueCatalogue's.
 * Of one sport / country when given. With `all`, every league of the catalogue without an upcoming match follows,
 * its sport and country unknown (null) - so a sport or country asked for leaves those out.
 */
export function leaguesOf(body, names = {}, { all = false, sportId = null, countryId = null } = {}) {
    const byId = new Map();
    for (const e of upcomingEvents(body)) {
        if (e.leagueId === null) continue;
        if ((sportId !== null && e.sportId !== sportId) || (countryId !== null && e.countryId !== countryId)) continue;
        let league = byId.get(e.leagueId);
        if (!league) {
            const named = namedEvent(e, names);
            league = {
                id: e.leagueId, name: named.league ?? names.catalogue?.get(e.leagueId)?.name ?? null,
                sportId: e.sportId, sport: named.sport, countryId: e.countryId, country: named.country, matches: 0, nextKickoffMs: null,
            };
            byId.set(e.leagueId, league);
        }
        league.matches++;
        if (e.kickoffMs !== null && (league.nextKickoffMs === null || e.kickoffMs < league.nextKickoffMs)) league.nextKickoffMs = e.kickoffMs;
        if (league.name === null && e.league) league.name = e.league;
    }
    const leagues = [...byId.values()].map(({ nextKickoffMs, ...l }) => ({ ...l, nextKickoff: iso(nextKickoffMs) }));
    if (all && sportId === null && countryId === null) {
        for (const l of names.catalogue?.values() ?? []) {
            if (byId.has(l.id)) continue;
            leagues.push({
                id: l.id, name: shown(names.leagues, l.id, l.name), sportId: null, sport: null, countryId: null, country: null, matches: 0, nextKickoff: null,
            });
        }
    }
    return leagues.sort((a, b) => byName(a.sport, b.sport) || (a.sportId ?? Infinity) - (b.sportId ?? Infinity)
        || byName(a.country, b.country) || (a.countryId ?? Infinity) - (b.countryId ?? Infinity)
        || byName(a.name, b.name) || a.id - b.id);
}

/**
 * The upcoming matches of a pre-match list: not started (state 1, or none given), no outrights, kicking off from
 * `fromMs` to `toMs` (epoch ms) when given, of one sport / league / country when given; by kickoff, then id, `limit`
 * of them (all by default) from `offset`. Names as the site shows them (namedEvent): `names` is { sports, countries,
 * leagues, teams }, Maps, each optional; `sportNames` stands in for names.sports. `sports` counts the matches of each
 * sport in that time range - what `sportId` can take.
 */
export function upcomingMatches(body, {
    names = {}, sportNames = null, sportId = null, leagueId = null, countryId = null, fromMs = null, toMs = null, limit = Infinity, offset = 0,
} = {}) {
    const known = { ...names, sports: names.sports ?? sportNames ?? new Map() };
    const inRange = [];
    for (const e of upcomingEvents(body)) {
        if ((fromMs !== null || toMs !== null) && e.kickoffMs === null) continue; // a time range asked: unknown kickoffs are out
        if (fromMs !== null && e.kickoffMs < fromMs) continue;
        if (toMs !== null && e.kickoffMs > toMs) continue;
        inRange.push(e);
    }
    const perSport = new Map();
    for (const e of inRange) perSport.set(e.sportId, (perSport.get(e.sportId) ?? 0) + 1);
    const sports = [...perSport]
        .map(([id, matches]) => ({ id, name: shown(known.sports, id, null), matches }))
        .sort((a, b) => b.matches - a.matches || (a.id ?? 0) - (b.id ?? 0));
    const chosen = inRange
        .filter((e) => (sportId === null || e.sportId === sportId) && (leagueId === null || e.leagueId === leagueId)
            && (countryId === null || e.countryId === countryId))
        .sort((a, b) => (a.kickoffMs ?? Infinity) - (b.kickoffMs ?? Infinity) || a.id - b.id); // NaN (both unknown) -> by id
    const matches = chosen.slice(offset, offset + limit).map((e) => matchView(e, known));
    return { total: chosen.length, offset, more: offset + matches.length < chosen.length, sports, matches };
}
