// Fake meribets.com for `node test.js --mock` (no live network calls): a Next.js-style site whose /sport/digitain page
// loads JSON from its own /api/ routes, behind a Cloudflare-style challenge; the same API on a second port
// (cross-origin, for TARGET_API_BASE on another host); and HTTP forward proxies (Basic auth) - each switchable
// into failure modes, with counters the checks read. Most checks use a sample match list on an obviously fake path, only
// JSON the proxy passes through: /api/mock/matches?status=SCHEDULED|LIVE|FINISHED&limit=&date=&sportSlug= -> { fixtures,
// pagination }. GET /api/matches and /api/odds are checked against meribets' own pre-match list, sport names and price
// calls - encrypted like the site's - in its shapes, under MERIBETS_API_PATH.
// The page also gets matches over a WebSocket (SOCKET_PATH) in pissbett1's protocol (wss://sp.pissbett1.com/uws-player),
// which /api/ws/messages and the sports feed (feed.js) are tested against.
import http from 'node:http';
import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';
import zlib from 'node:zlib';

// What the home page fetches: a large match list (over the 20 KB scripts/discover.js lists by default)
// and a small live list.
export const PAGE_CALLS = ['/api/mock/matches?status=SCHEDULED&limit=500&date=2026-12-10&sportSlug=football', '/api/mock/live'];

const TOTAL_FIXTURES = 250;
const LEAGUE = { id: 'league-mock', name: 'Mock League', logo: null, country: 'Mockland', sport: 'football', rank: 1 };
const team = (id, name) => ({ id: `team-${id}`, name, shortName: name.replace(/\W/g, '').slice(0, 3).toUpperCase(), logo: null });
const fixture = (i, status) => ({
    id: `fixture-${status.toLowerCase()}-${i}`,
    homeTeam: team(2 * i, `Home Team ${i}`),
    awayTeam: team(2 * i + 1, `Away Team ${i}`),
    league: LEAGUE,
    status,
    kickoffAt: new Date(Date.UTC(2026, 11, status === 'FINISHED' ? 9 : 10, 12) + i * 15 * 60_000).toISOString(),
    homeScore: status === 'SCHEDULED' ? null : i % 4,
    awayScore: status === 'SCHEDULED' ? null : (i * 3) % 5,
    minute: status === 'FINISHED' ? 90 : status === 'LIVE' ? 30 + (i % 50) : null,
    odds: ['1', 'X', '2', '1X', 'X2', '12', 'O2.5', 'U2.5'].map((pick, n) => ({ market: n < 3 ? '1X2' : n < 6 ? 'DC' : 'OU', pick, price: 1.2 + ((i + n) % 9) / 3 })),
});

// meribets' own API in its shapes of 12 Dec 2026 (matches.js), under MERIBETS_API_PATH (mock instances point
// TARGET_API_BASE at it): the pre-match lists keyed by event id, split as meribets splits them - /pc/AD009/6046
// football's (MERIBETS_FOOTBALL_MATCHES matches, an outright and a match that has started, neither of them upcoming;
// Status 0 while setMeribetsFootball(false)), /pc/AD009/0 every other sport's (MERIBETS_OTHER_MATCHES volleyball
// matches), all kicking off 1-30 hours from the call (in reverse order) - and the name lists: /pc/AD017/1 sport names,
// /pc/AD018/1 country display names (empty, as the site's are today), /pc/AD019/1 league display names (only EFL Cup),
// /pc/AD020/1 team display names (MERIBETS_TEAM_NAMES: the first two matches' teams), /pc/AD023 the country list
// (England, Austria) and /pc/AD024 the league catalogue (one league twice, and La Liga, which has no match). What the
// top feed (top.js) ranks leagues by: each match's odd count (AH) and bet count (AL) by league (MERIBETS_LEAGUE_COUNTS),
// the operator's order of sports (/pc/AD016: football 1, volleyball none) and countries (/pc/AD023: England 2, Austria
// none), and its popular leagues (POST /pc/AD032: none, as on the site, until setMeribetsPopular). setMeribetsExtra adds
// matches to the pre-match lists (live ones to the live list), and sport names to /pc/AD017/1, until called again with none.
export const MERIBETS_API_PATH = '/api/meribets';
export const MERIBETS_FOOTBALL = 6046;
export const MERIBETS_FOOTBALL_MATCHES = 20;
export const MERIBETS_OTHER_MATCHES = 10;
const MERIBETS_VOLLEYBALL = 154830;
/** Team ids of the mock's matches: match i plays team MERIBETS_TEAM + 2i at home and MERIBETS_TEAM + 2i + 1 away. */
export const MERIBETS_TEAM = 500_000;
export const MERIBETS_TEAM_NAMES = { 500000: 'Arsenal', 500001: 'Chelsea', 500002: 'Liverpool', 500003: 'Everton' };
export const MERIBETS_COUNTRIES = { 97257: 'England', 9722: 'Austria' };
export const MERIBETS_LEAGUE_NAMES = { 564: 'EFL Cup' };
/** Each match's odd count (AH) and bet count (AL), by league. */
export const MERIBETS_LEAGUE_COUNTS = { 564: { AH: 120, AL: 1 }, 565: { AH: 300, AL: 0 }, 566: { AH: 8, AL: 0 }, 1421: { AH: 40, AL: 0 } };
export const MERIBETS_SPORT_SEQUENCES = { [MERIBETS_FOOTBALL]: 1, [MERIBETS_VOLLEYBALL]: 1000 };
export const MERIBETS_COUNTRY_SEQUENCES = { 97257: 2, 9722: 1000 };
/** The form the site's pages POST to /pc/AD032 for its popular leagues. */
export const MERIBETS_POPULAR_FORM = 'Language_ID=1&Updated_Date=';
export const MERIBETS_CATALOGUE = [
    { AA: 564, AB: 'Carabao Cup', AC: 1 }, { AA: 565, AB: 'League One', AC: 2 }, { AA: 566, AB: 'League Two', AC: 3 },
    { AA: 1421, AB: 'AVL', AC: 4 }, { AA: 564, AB: 'EFL Cup', AC: 5 }, { AA: 545, AB: 'La Liga', AC: 6 },
];

// meribets' price calls (odds.js), under MERIBETS_API_PATH too. The key their POSTs are encrypted with comes from
// /dc/font/circlesvg - here another key than the site's, which the proxy has to read from there. POST /pc/AD028: main
// markets (match result, total goals in three lines) of the upcoming matches asked for, at most MERIBETS_ODDS_BATCH a
// call; POST /pc/AD029: every market of one (also both teams to score and an Asian handicap), answered encrypted with
// X-Type: Encrypted as the site answers some calls; POST /lc/AD009: the live list, for an empty form (encrypted too); GET /lc/AD029/<id>:
// every market of a live match (MERIBETS_LIVE_MATCH has prices); GET /pc/AD021/1: market names. A form the key does not
// open, or that is not in the site's encoding, is answered 400 and counted (state.badForms); readable ones are kept
// (state.forms: { path, form }).
export const MERIBETS_KEY = 'mock-key-16bytes';
export const MERIBETS_IV = 'mock-iv-16-bytes';
export const MERIBETS_ODDS_BATCH = 10;
export const MERIBETS_LIVE_MATCH = 32_000_001;
const MERIBETS_SVG = `<svg xmlns='http://www.w3.org/2000/svg' width="500" height="300"><circle id="k" data-dx="${Buffer.from(MERIBETS_KEY).toString('base64')}" `
    + `cx="100" cy="100" r="60"/><circle id="iv" data-dx="${Buffer.from(MERIBETS_IV).toString('base64')}" cx="100" cy="100" r="60"/>`
    + '<circle id="epe" data-dx="1" cx="100" cy="100" r="60"/></svg>';
const MERIBETS_MARKET_NAMES = {
    9715498: 'Match Result', 9715500: 'Total Goals', 9715508: 'Both Teams To Score', 97110046: 'Asian Handicap',
    9725498: 'Match Result', 9725500: 'Total Goals',
};
const sealed = (text) => {
    const cipher = createCipheriv('aes-128-cbc', Buffer.from(MERIBETS_KEY), Buffer.from(MERIBETS_IV));
    return Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]).toString('base64');
};
const opened = (base64) => {
    try {
        const decipher = createDecipheriv('aes-128-cbc', Buffer.from(MERIBETS_KEY), Buffer.from(MERIBETS_IV));
        return Buffer.concat([decipher.update(Buffer.from(base64, 'base64')), decipher.final()]).toString('utf8');
    } catch {
        return null;
    }
};
/** The ids of a form the site encodes from a list - 0=<id>&1=<id>... - or null for anything else. */
function idsOfForm(form) {
    const ids = form.split('&').map((part) => /^(\d+)=(\d+)$/.exec(part)).map((m, i) => (m && Number(m[1]) === i ? Number(m[2]) : NaN));
    return ids.length && !ids.some(Number.isNaN) ? ids : null;
}
const meribetsPrice = (event, market, line, name, ae, as, price, order) => ({
    AA: event, AB: String(market * 10 + order), AC: true, AD: true, AE: ae, AG: price, AM: '0', AN: '0', AO: `${line}${order}`,
    AP: String(line), AQ: market, AS: as, AT: name, AU: order, AW: true,
});
/** A match's prices as the site sends them: main markets, or every market (`all`); live ones carry live market ids. */
function meribetsPrices(event, { live = false, all = false } = {}) {
    const k = event % 7;
    const [result, totals] = live ? [9725498, 9725500] : [9715498, 9715500];
    const prices = [
        meribetsPrice(event, result, event * 10 + 1, 'W1', '', '0', 1.5 + k / 4, 1),
        meribetsPrice(event, result, event * 10 + 1, 'Draw', '', '0', 3.4, 2),
        meribetsPrice(event, result, event * 10 + 1, 'W2', '', '0', 5.2 - k / 4, 3),
    ];
    for (const [n, line, over, under] of [[2, '1.5', 1.3, 3.4], [3, '2.5', 1.85, 1.95], [4, '3.5', 3.1, 1.35]]) {
        prices.push(meribetsPrice(event, totals, event * 10 + n, 'Over ({h})', line, line, over, 1));
        prices.push(meribetsPrice(event, totals, event * 10 + n, 'Under ({h})', line, line, under, 2));
    }
    if (all) {
        prices.push(meribetsPrice(event, 9715508, event * 10 + 5, 'Yes', '', '0', 1.7, 1), meribetsPrice(event, 9715508, event * 10 + 5, 'No', '', '0', 2.05, 2));
        prices.push(meribetsPrice(event, 97110046, event * 10 + 6, '{t1} ({-h})', '0.75', '-0.75', 1.74, 1));
        prices.push(meribetsPrice(event, 97110046, event * 10 + 6, '{t2} ({h})', '-0.75', '-0.75', 1.96, 2));
    }
    return prices;
}

/**
 * /pc/AD009/<sport>: football's pre-match list (6046) or every other sport's (0); without `sport`, every match of both.
 * `extra` (setMeribetsExtra): more matches, in the site's shape but for the kickoff - { inHours, ...AA-AT } - but for
 * the live ones ({ live: true }), which are in the live list instead.
 */
function meribetsPrematchList(nowMs, sport = null, extra = []) {
    const data = {};
    const count = MERIBETS_FOOTBALL_MATCHES + MERIBETS_OTHER_MATCHES;
    for (let i = 0; i < count; i++) {
        const football = i < MERIBETS_FOOTBALL_MATCHES;
        const id = 31_000_000 + i;
        const league = football ? 564 + (i % 3) : 1421;
        data[id] = {
            AA: id, AB: football ? MERIBETS_FOOTBALL : MERIBETS_VOLLEYBALL, AC: league, AD: football ? 97257 : 9722, AE: 1,
            AF: MERIBETS_TEAM + 2 * i, AG: MERIBETS_TEAM + 2 * i + 1, ...MERIBETS_LEAGUE_COUNTS[league],
            AI: nowMs + (count - i) * 3_600_000, AJ: false, AQ: `Home ${i}`, AR: `Away ${i}`, AT: `League ${league}`,
        };
    }
    data[23387260] = { AA: 23387260, AB: MERIBETS_FOOTBALL, AC: 22109, AE: 1, AI: nowMs + 200 * 86_400_000, AJ: true, AQ: 'World Cup 2027', AT: 'World Cup. Outright' };
    data[31999999] = { AA: 31999999, AB: MERIBETS_FOOTBALL, AC: 564, AD: 97257, AE: 2, AI: nowMs - 1_800_000, AJ: false, AQ: 'Started', AR: 'Already', AT: 'League 564' };
    for (const { inHours, live, ...e } of extra) if (!live) data[e.AA] = { AE: 1, AJ: false, ...e, AI: nowMs + inHours * 3_600_000 };
    const wanted = Object.entries(data).filter(([, e]) => sport === null || (e.AB === MERIBETS_FOOTBALL) === (sport === MERIBETS_FOOTBALL));
    return { Status: 1, Data: Object.fromEntries(wanted) };
}

const hasClearance = (req) => /(^|;\s*)cf_clearance=/.test(req.headers.cookie || '');

// The socket the page opens (its query string carries a token, which the proxy must not pass on), and what it
// sends: the site's menu (sports, countries, leagues), as pissbett1's socket starts; the match list gzip-compressed
// in a binary frame after a flag byte (1 = gzip follows, 0 = UTF-8), as pissbett1 does; a flag-0 binary frame; then
// a small text update every SOCKET_UPDATE_MS. Like pissbett1's, it answers subscribeToSports (proxy.js's sports
// feed, feed.js) with every match in the asked time range - once per socket: asked again, it sends no events.
export const SOCKET_PATH = '/uws-player';
export const SOCKET_QUERY = '?compress=1&token=mock-secret';
export const SOCKET_EVENTS = 120;
const SOCKET_UPDATE_MS = 300;
// The sports feed's matches: FEED_MATCHES football matches in FEED_LEAGUES leagues over the next days, and a few more
// FAR_MATCHES far ahead (40 days) that a 30-day request leaves out.
export const FEED_MATCHES = 300;
export const FEED_LEAGUES = 12;
const FAR_MATCHES = 5;
const FOOTBALL = 50;
const feedLeague = (n) => ({ id: 1001 + n, name: `Mock League ${n + 1}`, country: { id: 1 + (n % 4) }, sport: { id: FOOTBALL } });
const MENU_LEAGUES = Array.from({ length: FEED_LEAGUES }, (_, n) => feedLeague(n));
const MENU_COUNTRIES = ['Mockland', 'Testonia', 'Fakeria', 'Stubistan'].map((name, n) => ({ id: n + 1, name }));

function feedMatch(i, nowSec, far = false) {
    const league = MENU_LEAGUES[i % FEED_LEAGUES];
    const rate = (x) => Math.round(x * 100) / 100;
    return {
        id: 7_000_000 + i, isLive: 0, blocked: 0, startDate: far ? nowSec + 40 * 86_400 + i * 60 : nowSec + 1_800 * (i + 1),
        sport: { id: FOOTBALL }, country: league.country, league: { id: league.id },
        team1: { id: 50_000 + 2 * i }, team2: { id: 50_001 + 2 * i }, meta: { markets: 2 },
        markets: [
            { key: '1x2||', code: '1x2', handicap: '', param: '', blocked: 0, prices: [{ code: '1', rate: rate(1.5 + (i % 7) / 4), blocked: 0 }, { code: 'X', rate: 3.4, blocked: 0 }, { code: '2', rate: rate(5.2 - (i % 7) / 4), blocked: 0 }] },
            { key: 'OU|2.5|', code: 'OU', handicap: '2.5', param: '', blocked: 0, prices: [{ code: 'Over', rate: 1.9, blocked: 0 }, { code: 'Under', rate: 1.9, blocked: 0 }] },
        ],
    };
}

function wsFrame(opcode, payload) {
    const n = payload.length;
    const head = n < 126 ? Buffer.from([0x80 | opcode, n])
        : n < 65_536 ? Buffer.from([0x80 | opcode, 126, n >> 8, n & 0xff])
            : Buffer.concat([Buffer.from([0x80 | opcode, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; })()]);
    return Buffer.concat([head, payload]);
}

/** The complete frames among what a browser sent so far (masked, unfragmented): { frames: [{ opcode, payload }], rest }. */
function readClientFrames(buffer) {
    const frames = [];
    let offset = 0;
    while (buffer.length - offset >= 2) {
        let length = buffer[offset + 1] & 0x7f;
        let pos = offset + 2;
        if (length === 126) {
            if (buffer.length - pos < 2) break;
            length = buffer.readUInt16BE(pos);
            pos += 2;
        } else if (length === 127) {
            if (buffer.length - pos < 8) break;
            length = Number(buffer.readBigUInt64BE(pos));
            pos += 8;
        }
        const masked = (buffer[offset + 1] & 0x80) !== 0;
        if (buffer.length - pos < (masked ? 4 : 0) + length) break;
        const mask = masked ? buffer.subarray(pos, pos + 4) : null;
        if (masked) pos += 4;
        const payload = Buffer.from(buffer.subarray(pos, pos + length));
        if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        frames.push({ opcode: buffer[offset] & 0x0f, payload });
        offset = pos + length;
    }
    return { frames, rest: buffer.subarray(offset) };
}

export async function startMockUpstream({ sitePort, apiPort, proxyPorts = [], proxyAuth = 'user:pass' }) {
    const state = {
        apiMode: 'ok',         // ok | block403 | block429
        hits: {},              // "path?query" -> API calls received (on either port)
        hitTimes: {},          // "path?query" -> [epoch ms]
        withClearance: {},     // "path?query" -> API calls that carried the cf_clearance cookie
        apiPortRequests: 0,    // API calls that came to the cross-origin port
        challengeServes: 0,    // times a page answered with its challenge (no cf_clearance cookie)
        socketConnections: 0,  // WebSockets the pages opened
        pageMode: 'normal',    // normal | busy: the page also keeps 3 requests open, so it never goes network-idle (as pissbett1's)
        challenge: true,       // false: pages never show the challenge (pissbett1 showed none)
        refusePages: false,    // true: every page (not /api/) answers 403 "Access denied", like a site refusing a client
        refuseSockets: false,  // true: the socket's handshake answers 403 instead of switching to WebSocket
        socketMenu: true,      // false: the socket starts with a bare greeting instead of the menu (a changed protocol)
        feedMode: 'ok',        // ok | silent (subscribeToSports goes unanswered) | empty (answered without matches)
        forms: [],             // meribets' price calls: { path, form } - each POST's form, decrypted
        badForms: 0,           // POSTs whose form the mock meribets key did not open, or not in the site's encoding
        meribetsFootball: true, // false: football's pre-match list answers Status 0, as the site might while it offers no football
        meribetsPopular: [],   // what POST /pc/AD032 lists: the site's popular leagues ({ AC league, AD sequence, ... })
        meribetsExtra: { matches: [], sports: {} }, // more pre-match matches, and their sports' names (setMeribetsExtra)
        meribetsLive: null,    // the live list as the site sends it (setMeribetsLive); null: the mock's own two live matches
        down: false,           // true: the site and its API are off the network (setDown)
        feedRequests: 0,       // subscribeToSports requests received
        lastFeedRequest: null, // the latest one, as sent
        proxies: proxyPorts.map((port) => ({ port, mode: 'ok', requests: 0 })), // mode: ok | dead
    };
    const servers = [];
    const upgraded = new Set(); // open WebSocket connections, closed with the servers

    function acceptSocket(req, socket) {
        const key = req.headers['sec-websocket-key'];
        if (!key || new URL(req.url, 'http://x').pathname !== SOCKET_PATH) return socket.destroy();
        if (state.refuseSockets) {
            socket.end('HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: 13\r\nRetry-After: 1\r\nConnection: close\r\n\r\nAccess denied');
            return undefined;
        }
        const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        const id = ++state.socketConnections;
        upgraded.add(socket);
        const send = (opcode, payload) => { if (!socket.destroyed) socket.write(wsFrame(opcode, payload)); };
        const gzipped = (message) => Buffer.concat([Buffer.from([1]), zlib.gzipSync(JSON.stringify(message))]);
        const events = Object.fromEntries(Array.from({ length: SOCKET_EVENTS }, (_, i) => [`event-${i}`, fixture(i, 'SCHEDULED')]));
        send(1, Buffer.from(JSON.stringify(state.socketMenu
            ? { menu: { prematch: FEED_MATCHES }, sports: [{ id: FOOTBALL, name: 'Football' }], countries: MENU_COUNTRIES, leagues: MENU_LEAGUES, wsUuid: `mock-${id}` }
            : { wsUuid: `mock-${id}` })));
        send(2, gzipped({ action: 'subscribeToUpcomingEvents', requestId: 'mock-1', events, total: SOCKET_EVENTS }));
        send(2, Buffer.concat([Buffer.from([0]), Buffer.from(JSON.stringify({ action: 'hello', flag: 0 }))]));
        let n = 0;
        const timer = setInterval(() => send(1, Buffer.from(JSON.stringify({ action: 'update', n: ++n, events: { 'event-0': { minute: n } } }))), SOCKET_UPDATE_MS);
        let answeredSports = false; // like pissbett1: a socket answers a list once, then only what it has not sent yet (nothing)
        const ask = (message) => {
            if (message?.action === 'ping') return send(1, Buffer.from('{"action":"ping"}'));
            if (message?.action !== 'subscribeToSports') return undefined;
            state.feedRequests++;
            state.lastFeedRequest = message;
            if (state.feedMode === 'silent') return undefined;
            const receivedAt = Date.now();
            const nowSec = Math.floor(receivedAt / 1000);
            const { from = 0, to = 0, sports = [] } = message.payload ?? {};
            const wanted = sports.some((s) => s?.id === FOOTBALL) && state.feedMode === 'ok' && !answeredSports;
            const all = [...Array.from({ length: FEED_MATCHES }, (_, i) => feedMatch(i, nowSec)), ...Array.from({ length: FAR_MATCHES }, (_, i) => feedMatch(FEED_MATCHES + i, nowSec, true))];
            const matches = wanted ? all.filter((e) => e.startDate >= from && e.startDate <= to) : [];
            answeredSports ||= wanted;
            const teams = matches.flatMap((e) => [{ id: e.team1.id, name: `Feed Home ${e.id}` }, { id: e.team2.id, name: `Feed Away ${e.id}` }]);
            return send(2, gzipped({ action: 'subscribeToSports', requestId: message.requestId, events: matches, teams, serverReceivedAt: receivedAt, serverSentAt: Date.now() }));
        };
        let pending = Buffer.alloc(0);
        socket.on('data', (chunk) => { // the page's own frames (masked): subscriptions, pings, close
            const { frames, rest } = readClientFrames(Buffer.concat([pending, chunk]));
            pending = rest;
            for (const { opcode, payload } of frames) {
                if (opcode === 8) return socket.end(wsFrame(8, Buffer.alloc(0)));
                if (opcode !== 1) continue;
                try { ask(JSON.parse(payload.toString('utf8'))); } catch { /* not JSON: ignored, as the site would */ }
            }
            return undefined;
        });
        const gone = () => {
            clearInterval(timer);
            upgraded.delete(socket);
        };
        socket.on('close', gone);
        socket.on('error', gone);
        return undefined;
    }

    // The API. CORS for any origin, without credentials (cross-origin calls must not send cookies).
    function serveApi(req, res, url) {
        const cors = req.headers.origin ? { 'access-control-allow-origin': req.headers.origin } : {};
        const send = (status, body, delayMs = 0) => setTimeout(() => {
            if (res.destroyed) return;
            res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...cors });
            res.end(JSON.stringify(body));
        }, delayMs);
        const key = url.pathname + url.search;
        state.hits[key] = (state.hits[key] || 0) + 1;
        (state.hitTimes[key] ??= []).push(Date.now());
        if (hasClearance(req)) state.withClearance[key] = (state.withClearance[key] || 0) + 1;
        if (state.apiMode === 'block403') return send(403, { error: 'Forbidden' });
        if (state.apiMode === 'block429') return send(429, { error: 'Too many requests' });
        if (req.method === 'POST' && url.pathname.startsWith(`${MERIBETS_API_PATH}/`)) {
            const chunks = [];
            req.on('data', (chunk) => chunks.push(chunk));
            req.on('end', () => serveMeribetsPost(req, url.pathname.slice(MERIBETS_API_PATH.length), Buffer.concat(chunks).toString('utf8'), send, res, cors));
            return undefined;
        }
        if (url.pathname.startsWith(`${MERIBETS_API_PATH}/lc/AD029/`)) {
            const id = Number(url.pathname.slice(`${MERIBETS_API_PATH}/lc/AD029/`.length));
            return send(200, { Status: 1, Data: id === MERIBETS_LIVE_MATCH ? meribetsPrices(id, { live: true }) : [] });
        }
        switch (url.pathname) {
            case '/api/mock/matches': {
                const status = url.searchParams.get('status') || 'SCHEDULED';
                const limit = Number(url.searchParams.get('limit')) || 20;
                const fixtures = Array.from({ length: Math.min(limit, TOTAL_FIXTURES) }, (_, i) => fixture(i, status));
                const pagination = { page: 1, limit, total: TOTAL_FIXTURES, totalPages: Math.ceil(TOTAL_FIXTURES / limit) };
                return send(200, { fixtures, pagination }, 150);
            }
            case '/api/mock/live': return send(200, { enabled: true, matches: [fixture(0, 'LIVE')], at: Date.now() });
            case '/api/hold': return undefined; // never answered: a connection the page keeps open
            case '/api/plain/': return send(200, { plain: true, n: state.hits[key] });
            case `${MERIBETS_API_PATH}/pc/AD009/${MERIBETS_FOOTBALL}`:
                return send(200, state.meribetsFootball ? meribetsPrematchList(Date.now(), MERIBETS_FOOTBALL, state.meribetsExtra.matches) : { Status: 0, Data: null });
            case `${MERIBETS_API_PATH}/pc/AD009/0`: return send(200, meribetsPrematchList(Date.now(), 0, state.meribetsExtra.matches));
            case `${MERIBETS_API_PATH}/pc/AD017/1`:
                return send(200, { Status: 1, Data: { [MERIBETS_FOOTBALL]: 'Football', [MERIBETS_VOLLEYBALL]: 'Volleyball', ...state.meribetsExtra.sports } });
            case `${MERIBETS_API_PATH}/pc/AD018/1`: return send(200, { Status: 1, Data: {} });
            case `${MERIBETS_API_PATH}/pc/AD019/1`: return send(200, { Status: 1, Data: MERIBETS_LEAGUE_NAMES });
            case `${MERIBETS_API_PATH}/pc/AD020/1`: return send(200, { Status: 1, Data: MERIBETS_TEAM_NAMES });
            case `${MERIBETS_API_PATH}/pc/AD023`: return send(200, {
                Status: 1,
                Data: Object.fromEntries(Object.entries(MERIBETS_COUNTRIES).map(([id, name]) => [id, { AA: Number(id), AB: name, AC: MERIBETS_COUNTRY_SEQUENCES[id], AD: 'xx' }])),
            });
            case `${MERIBETS_API_PATH}/pc/AD016`: return send(200, {
                Status: 1,
                Data: {
                    [MERIBETS_FOOTBALL]: { AA: MERIBETS_FOOTBALL, AB: 'Football', AC: MERIBETS_SPORT_SEQUENCES[MERIBETS_FOOTBALL], AD: true, AE: true },
                    [MERIBETS_VOLLEYBALL]: { AA: MERIBETS_VOLLEYBALL, AB: 'Volleyball', AC: MERIBETS_SPORT_SEQUENCES[MERIBETS_VOLLEYBALL], AD: true, AE: true },
                    12: { AA: 12, AB: 'Mixed Martial Arts', AC: 80, AD: true, AE: true },
                },
            });
            case `${MERIBETS_API_PATH}/pc/AD024`: return send(200, { Status: 1, Data: MERIBETS_CATALOGUE });
            case `${MERIBETS_API_PATH}/pc/AD021/1`: return send(200, { Status: 1, Data: MERIBETS_MARKET_NAMES });
            case `${MERIBETS_API_PATH}/dc/font/circlesvg`:
                res.writeHead(200, { 'content-type': 'image/svg+xml', ...cors });
                return res.end(MERIBETS_SVG);
            default: return send(404, { error: 'Not found' });
        }
    }

    // meribets' POSTs: the form decrypted with the mock key, then answered as the site answers it.
    function serveMeribetsPost(req, endpoint, body, send, res, cors) {
        const form = /^application\/x-www-form-urlencoded/.test(req.headers['content-type'] || '') ? opened(body.trim()) : null;
        const ids = form ? idsOfForm(form) : null;
        const fits = endpoint === '/lc/AD009' ? form === '' : endpoint === '/pc/AD032' ? form === MERIBETS_POPULAR_FORM : ids && ids.length <= MERIBETS_ODDS_BATCH;
        if (form === null || !fits) {
            state.badForms++;
            return send(400, { Status: 0, Message: 'unreadable form' });
        }
        state.forms.push({ path: endpoint, form });
        const upcoming = meribetsPrematchList(Date.now(), null, state.meribetsExtra.matches).Data;
        const isUpcoming = (id) => upcoming[id] && !upcoming[id].AJ && upcoming[id].AE === 1;
        switch (endpoint) {
            case '/pc/AD028': {
                const data = {};
                for (const id of ids.filter(isUpcoming)) {
                    data[id] = {};
                    for (const price of meribetsPrices(id)) (data[id][price.AQ] ??= []).push(price);
                }
                return send(200, { Status: 1, Data: data });
            }
            case '/pc/AD029': {
                const data = Object.fromEntries(ids.filter(isUpcoming).map((id) => [id, meribetsPrices(id, { all: true })]));
                res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'x-type': 'Encrypted', 'access-control-expose-headers': 'X-Type', ...cors });
                return res.end(sealed(JSON.stringify({ Status: 1, Data: data })));
            }
            case '/pc/AD032': return send(200, { Status: 1, Data: state.meribetsPopular, Updated_Date: new Date().toISOString() });
            case '/lc/AD009': {
                const now = Date.now();
                const live = (id, home, away) => ({ AA: id, AB: MERIBETS_FOOTBALL, AC: 564, AD: 97257, AE: 2, AI: now - 1_800_000, AJ: false, AQ: home, AR: away, AT: 'League 564' });
                // Answered encrypted, as the site may answer its POSTs: only the proxy, with the key, reads it.
                const extra = state.meribetsExtra.matches.filter((m) => m.live).map(({ inHours, live: _, ...e }) => ({ AE: 2, AJ: false, ...e, AI: now + inHours * 3_600_000 }));
                const list = { Status: 1, Data: state.meribetsLive ?? [live(31999999, 'Started', 'Already'), live(MERIBETS_LIVE_MATCH, 'Live Home', 'Live Away'), ...extra] };
                res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'x-type': 'Encrypted', 'access-control-expose-headers': 'X-Type', ...cors });
                return res.end(sealed(JSON.stringify(list)));
            }
            default: return send(404, { Status: 0 });
        }
    }

    // The site. Without cf_clearance every page shows "Just a moment..." which sets the cookie and reloads, like
    // Cloudflare. With it, every page (e.g. /sport/digitain) is Next.js-style and fetches its data from /api/ on the same origin.
    const site = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://x');
        if (url.pathname.startsWith('/api/')) return serveApi(req, res, url);
        if (state.refusePages) {
            res.writeHead(403, { 'content-type': 'text/html' });
            return res.end('<html><head><title>Access denied</title></head><body>Too many requests from your address.</body></html>');
        }
        if (url.pathname === '/favicon.ico') {
            res.writeHead(404);
            return res.end();
        }
        const cleared = hasClearance(req) || !state.challenge;
        if (!cleared) state.challengeServes++;
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(cleared
            ? `<!DOCTYPE html><html><head><title>Meribets (mock)</title></head><body><div id="__next">Sports</div>
               <script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{}},"page":"${url.pathname}","buildId":"mock"}</script>
               <script>${PAGE_CALLS.map((call) => `fetch('${call}').catch(() => {});`).join(' ')}
                 const ws = new WebSocket('ws://' + location.host + '${SOCKET_PATH}${SOCKET_QUERY}');
                 ws.binaryType = 'arraybuffer';
                 ws.onopen = () => ws.send(JSON.stringify({ action: 'subscribeToUpcomingEvents', requestId: 'mock-1' }));
                 ${state.pageMode === 'busy' ? "for (let i = 0; i < 3; i++) fetch('/api/hold?n=' + i).catch(() => {});" : ''}</script></body></html>`
            : `<html><head><title>Just a moment...</title></head><body><script>
                 setTimeout(() => { document.cookie = 'cf_clearance=mock' + Date.now() + '; path=/; max-age=86400'; location.reload(); }, 1000);
               </script></body></html>`);
    });
    site.on('upgrade', acceptSocket);
    servers.push([sitePort, site]);

    // The same API on another port: a different origin from the site.
    servers.push([apiPort, http.createServer((req, res) => {
        state.apiPortRequests++;
        serveApi(req, res, new URL(req.url, 'http://x'));
    })]);

    // Forward proxies for plain http:// targets. Every hostname maps to 127.0.0.1 (e.g. meribets.test).
    const expectedAuth = `Basic ${Buffer.from(proxyAuth).toString('base64')}`;
    for (const proxy of state.proxies) {
        servers.push([proxy.port, http.createServer((req, res) => {
            proxy.requests++;
            if (proxy.mode === 'dead') return req.socket.destroy();
            if (req.headers['proxy-authorization'] !== expectedAuth) {
                res.writeHead(407, { 'proxy-authenticate': 'Basic realm="mock"' });
                return res.end();
            }
            let target;
            try {
                target = new URL(req.url);
            } catch {
                res.writeHead(400);
                return res.end();
            }
            const headers = { ...req.headers };
            delete headers['proxy-authorization'];
            delete headers['proxy-connection'];
            const forward = http.request({ host: '127.0.0.1', port: target.port || 80, path: target.pathname + target.search, method: req.method, headers }, (answer) => {
                res.writeHead(answer.statusCode, answer.headers);
                answer.pipe(res);
            });
            forward.on('error', () => {
                if (!res.headersSent) res.writeHead(502);
                res.end();
            });
            req.pipe(forward);
        })]);
    }

    try {
        await Promise.all(servers.map(([port, server]) => new Promise((resolve, reject) => {
            server.once('error', (err) => reject(Object.assign(err, { message: `mock upstream cannot listen on 127.0.0.1:${port}: ${err.message}` })));
            server.listen(port, '127.0.0.1', resolve);
        })));
    } catch (err) {
        servers.forEach(([, server]) => server.close());
        throw err;
    }

    return {
        state,
        setApiMode: (mode) => { state.apiMode = mode; },
        setPageMode: (mode) => { state.pageMode = mode; },
        setRefusePages: (on) => { state.refusePages = on; },
        setChallenge: (on) => { state.challenge = on; },
        setRefuseSockets: (on) => { state.refuseSockets = on; },
        setSocketMenu: (on) => { state.socketMenu = on; },
        setFeedMode: (mode) => { state.feedMode = mode; },
        setMeribetsFootball: (on) => { state.meribetsFootball = on; },
        setMeribetsPopular: (leagues) => { state.meribetsPopular = leagues; },
        // The live list (/lc/AD009) as an array of events in the site's shape (AA id, AB sport, AE 2, AI kickoff, AO score ...); null: the default
        setMeribetsLive: (events = null) => { state.meribetsLive = events; },
        // More matches ({ inHours, AA id, AB sport, AC league, AD country, AT league name, ...; live: true for the live list }) and sport names ({ id: name })
        setMeribetsExtra: ({ matches = [], sports = {} } = {}) => { state.meribetsExtra = { matches, sports }; },
        dropSockets: () => { for (const socket of upgraded) socket.destroy(); }, // the page doesn't reconnect
        // true: the site and its API off the network, as when this server's network (or the site) goes down - no connection
        // is taken and every open one, sockets included, is cut. false: both listen again on the same ports.
        setDown: async (down) => {
            const own = servers.filter(([port]) => port === sitePort || port === apiPort);
            if (down) {
                for (const socket of upgraded) socket.destroy();
                await Promise.all(own.map(([, server]) => new Promise((resolve) => {
                    if (!server.listening) return resolve();
                    server.close(() => resolve());
                    server.closeAllConnections?.();
                    return undefined;
                })));
            } else {
                await Promise.all(own.map(([port, server]) => new Promise((resolve, reject) => {
                    if (server.listening) return resolve();
                    server.once('error', reject);
                    server.listen(port, '127.0.0.1', () => {
                        server.off('error', reject);
                        resolve();
                    });
                    return undefined;
                })));
            }
            state.down = down;
        },
        // A text frame to every open socket - e.g. a SignalR record, as meribets' socket sends them ({...}\x1e)
        sendSocketText: (text) => { for (const socket of upgraded) if (!socket.destroyed) socket.write(wsFrame(1, Buffer.from(text))); },
        setProxyMode: (index, mode) => { state.proxies[index].mode = mode; },
        hits: (key) => state.hits[key] || 0,
        times: (key) => state.hitTimes[key] || [],
        withClearance: (key) => state.withClearance[key] || 0,
        close: () => {
            for (const socket of upgraded) socket.destroy();
            return Promise.all(servers.map(([, server]) => new Promise((resolve) => {
                server.closeAllConnections?.();
                server.close(() => resolve());
            })));
        },
    };
}
