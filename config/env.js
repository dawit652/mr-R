// All settings in one place: read from proxy.env / environment variables (documented in
// proxy.env.example) and validated once at startup. An invalid value stops the process with exit
// code 78 - start.js and systemd don't restart on it - instead of running with a setting you didn't mean.
import '../load-env.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CONFIG_ERROR_EXIT = 78;
export const PROXY_MODES = ['direct', 'pool', 'round-robin', 'random'];
const LOOPBACK_HOSTS = ['127.0.0.1', '::1', 'localhost'];

export class ConfigError extends Error {
    constructor(message) {
        super(message);
        this.name = 'ConfigError';
    }
}

/** Parses and validates the settings in `env`. Throws ConfigError on the first invalid value. */
export function loadConfig(env = process.env) {
    const warnings = [];
    const raw = (name) => {
        const value = env[name];
        return value === undefined || String(value).trim() === '' ? undefined : String(value).trim();
    };
    const number = (name, fallback, { min = 0, above = false, max = Infinity, integer = false } = {}) => {
        const value = raw(name);
        if (value === undefined) return fallback;
        const n = Number(value);
        if (!Number.isFinite(n) || (above ? n <= min : n < min) || n > max || (integer && !Number.isInteger(n))) {
            const kind = integer ? 'a whole number' : 'a number';
            const bound = above ? `above ${min}` : `of at least ${min}`;
            throw new ConfigError(`${name}=${value} is invalid: expected ${kind} ${bound}${max < Infinity ? ` and at most ${max}` : ''}`);
        }
        return n;
    };
    const range = (name, fallback) => {
        const value = raw(name);
        if (value === undefined) return fallback;
        const pair = value.match(/^(\d+(?:\.\d+)?)\s*(?:-|–|\.\.)\s*(\d+(?:\.\d+)?)$/);
        const single = value.match(/^(\d+(?:\.\d+)?)$/);
        if (!pair && !single) {
            throw new ConfigError(`${name}=${value} is invalid: expected "min-max" in ms (e.g. 500-2000), or one number N meaning 0-N`);
        }
        const [lo, hi] = pair ? [Number(pair[1]), Number(pair[2])] : [0, Number(single[1])];
        if (lo > hi) throw new ConfigError(`${name}=${value} is invalid: min is larger than max`);
        return [lo, hi];
    };
    const list = (name, fallback) => {
        const value = raw(name);
        if (value === undefined) return fallback;
        const items = value.split(',').map((s) => Number(s.trim()));
        if (items.some((n) => !Number.isFinite(n) || n <= 0)) {
            throw new ConfigError(`${name}=${value} is invalid: expected comma-separated positive numbers (ms), e.g. 5000,15000,60000`);
        }
        return items;
    };
    const oneOf = (name, values, fallback) => {
        const value = raw(name);
        if (value === undefined) return fallback;
        if (!values.includes(value.toLowerCase())) throw new ConfigError(`${name}=${value} is invalid: expected one of ${values.join(', ')}`);
        return value.toLowerCase();
    };
    const flag = (name, fallback) => {
        const value = raw(name);
        if (value === undefined) return fallback;
        if (/^(1|true|yes|on)$/i.test(value)) return true;
        if (/^(0|false|no|off)$/i.test(value)) return false;
        throw new ConfigError(`${name}=${value} is invalid: expected 1/0, true/false, yes/no or on/off`);
    };
    const httpUrl = (name, fallback) => {
        const value = raw(name) ?? fallback;
        let url;
        try { url = new URL(value); } catch { throw new ConfigError(`${name}=${value} is not a valid URL`); }
        if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ConfigError(`${name}=${value} must be an http(s) URL`);
        return url;
    };
    const file = (name, fallback) => path.resolve(ROOT, raw(name) ?? fallback);
    /** Ids separated by commas, each once, in the order given; none for nothing, off or none. */
    const ids = (name, what) => {
        const value = raw(name);
        if (value === undefined || /^(off|none)$/i.test(value)) return [];
        const items = value.split(',').map((s) => s.trim()).filter(Boolean);
        if (!items.length || items.some((s) => !/^\d{1,15}$/.test(s) || Number(s) === 0)) {
            throw new ConfigError(`${name}=${value} is invalid: expected ${what} separated by commas, e.g. 566,545 (GET /api/top/leagues lists them)`);
        }
        return [...new Set(items.map(Number))];
    };

    const HOST = raw('HOST') ?? '127.0.0.1';
    const PROXY_TOKEN = raw('PROXY_TOKEN') ?? '';
    if (!LOOPBACK_HOSTS.includes(HOST) && !PROXY_TOKEN) {
        throw new ConfigError(`Refusing to listen on ${HOST} without PROXY_TOKEN: anyone who can reach this port could use the proxy `
            + 'and its session on the target site. Set PROXY_TOKEN (in proxy.env), or keep HOST=127.0.0.1.');
    }
    if (raw('UPSTREAM_RPS') !== undefined || raw('UPSTREAM_BURST') !== undefined) {
        warnings.push('UPSTREAM_RPS / UPSTREAM_BURST are no longer used - upstream pacing is REQUEST_MIN_INTERVAL_MS + REQUEST_JITTER_MS');
    }
    const STATE_DIR = file('STATE_DIR', '.proxy-state');
    const TOP_LEAGUES = ids('TOP_LEAGUES', 'league ids');
    // League ids, and the words "simulated" (leagues played by a computer or on a console) and "special" (the site's copies
    // of real leagues for corners, bookings and the like: same teams, same time, another score) - top.js demotedFor; both
    // by default: no real matches. off or none: no league left out.
    const excludeLeagues = raw('TOP_EXCLUDE_LEAGUES') ?? 'simulated,special';
    const leagueTokens = /^(off|none)$/i.test(excludeLeagues) ? null : excludeLeagues.split(',').map((s) => s.trim()).filter(Boolean);
    if (leagueTokens && (!leagueTokens.length || leagueTokens.some((s) => !/^(\d{1,15}|simulated|special)$/i.test(s) || Number(s) === 0))) {
        throw new ConfigError(`TOP_EXCLUDE_LEAGUES=${excludeLeagues} is invalid: expected simulated, special and/or league ids, separated by commas, `
            + 'e.g. simulated,special,566 (off: leave no league out; GET /api/top/leagues lists the ids)');
    }
    const TOP_EXCLUDE_LEAGUES = [...new Set((leagueTokens ?? []).filter((s) => /^\d+$/.test(s)).map(Number))];
    const TOP_EXCLUDE_SIMULATED = Boolean(leagueTokens?.some((s) => /^simulated$/i.test(s)));
    const TOP_EXCLUDE_SPECIAL = Boolean(leagueTokens?.some((s) => /^special$/i.test(s)));
    const both = TOP_LEAGUES.filter((id) => TOP_EXCLUDE_LEAGUES.includes(id));
    if (both.length) throw new ConfigError(`league ${both.join(', ')} is in both TOP_LEAGUES and TOP_EXCLUDE_LEAGUES - keep it in one of them`);
    // The sports mr-r reads from the site (matches.js matchListPaths): football (6046) by default, so the site's football
    // list alone; sport ids, or all for every sport (both lists). A match of another sport is in no answer.
    const sportsSetting = raw('SPORTS') ?? '6046';
    let SPORTS = null;
    if (!/^all$/i.test(sportsSetting)) {
        const items = sportsSetting.split(',').map((s) => s.trim()).filter(Boolean);
        if (!items.length || items.some((s) => !/^\d{1,15}$/.test(s) || Number(s) === 0)) {
            throw new ConfigError(`SPORTS=${sportsSetting} is invalid: expected sport ids separated by commas (football is 6046), or all`);
        }
        SPORTS = [...new Set(items.map(Number))];
    }
    // A live match that leaves the live list may be a finished one this many minutes after its kickoff (results.js) - not
    // before 105: two halves of 45 and the break of 15 are the least a football match lasts; off: never.
    const RESULTS_INFER_MS = /^(off|none)$/i.test(raw('RESULTS_INFER_MINUTES') ?? '') ? null : number('RESULTS_INFER_MINUTES', 105, { min: 0, max: 600 }) * 60_000;
    const TOP_SPORTS = ids('TOP_SPORTS', 'sport ids');
    const unread = SPORTS ? TOP_SPORTS.filter((id) => !SPORTS.includes(id)) : [];
    if (unread.length) {
        throw new ConfigError(`TOP_SPORTS has sport ${unread.join(', ')}, which mr-r does not read (SPORTS=${SPORTS.join(',')}) - add it to SPORTS, or SPORTS=all`);
    }
    // Sport ids, and the word "esports" for every e-sport the site lists (top.js isEsports) - the default; off or none: no sport.
    const excludeSports = raw('TOP_EXCLUDE_SPORTS') ?? 'esports';
    const sportTokens = /^(off|none)$/i.test(excludeSports) ? null : excludeSports.split(',').map((s) => s.trim()).filter(Boolean);
    if (sportTokens && (!sportTokens.length || sportTokens.some((s) => !/^(\d{1,15}|e-?sports)$/i.test(s) || Number(s) === 0))) {
        throw new ConfigError(`TOP_EXCLUDE_SPORTS=${excludeSports} is invalid: expected esports and/or sport ids, separated by commas, `
            + 'e.g. esports,48242 (off: leave no sport out)');
    }
    const TOP_EXCLUDE_ESPORTS = Boolean(sportTokens?.some((s) => /^e-?sports$/i.test(s)));
    const TOP_EXCLUDE_SPORTS = [...new Set((sportTokens ?? []).filter((s) => /^\d+$/.test(s)).map(Number))];
    const bothSports = TOP_SPORTS.filter((id) => TOP_EXCLUDE_SPORTS.includes(id));
    if (bothSports.length) throw new ConfigError(`sport ${bothSports.join(', ')} is in both TOP_SPORTS and TOP_EXCLUDE_SPORTS - keep it in one of them`);

    // Target (deploy/README.md, "Changing target"): the site, the page every session loads, and the base that
    // /api/fetch endpoints are appended to. The settings they replaced must not linger in proxy.env.
    for (const [old, replacement] of [['WARMUP_URL', 'TARGET_ORIGIN and TARGET_HOME_PATH'], ['API_ORIGIN', 'TARGET_API_BASE']]) {
        if (raw(old) !== undefined) throw new ConfigError(`${old} is no longer used - set ${replacement} instead and remove ${old} (see proxy.env.example)`);
    }
    const origin = httpUrl('TARGET_ORIGIN', 'https://www.meribets.com');
    if (origin.pathname !== '/' || origin.search || origin.hash || origin.username || origin.password) {
        throw new ConfigError(`TARGET_ORIGIN=${raw('TARGET_ORIGIN')} is invalid: expected scheme and host only, e.g. https://www.meribets.com `
            + '(the page path goes in TARGET_HOME_PATH)');
    }
    const TARGET_ORIGIN = origin.origin;
    // meribets' own sportsbook (12 Dec 2026): its pre-match page, then its live page - reached by the page's own link, as
    // loading /sport/live directly shows no sportsbook - and its API on api.meribets.com. Another TARGET_ORIGIN starts
    // from its home page, stays there and calls its own origin unless these are set.
    const MERIBETS = TARGET_ORIGIN === 'https://www.meribets.com';
    const TARGET_HOME_PATH = raw('TARGET_HOME_PATH') ?? (MERIBETS ? '/sport/pregame?view=3' : '/');
    const homeUrl = /^\/(?!\/)[^\s\\]*$/.test(TARGET_HOME_PATH) ? new URL(TARGET_HOME_PATH, TARGET_ORIGIN) : null;
    if (homeUrl?.origin !== TARGET_ORIGIN) {
        throw new ConfigError(`TARGET_HOME_PATH=${TARGET_HOME_PATH} is invalid: expected a path starting with a single "/", e.g. /sport/pregame?view=3`);
    }
    const viewport = (raw('PAGE_VIEWPORT') ?? '').match(/^(\d{3,4})x(\d{3,4})$/);
    if (raw('PAGE_VIEWPORT') && !viewport) {
        throw new ConfigError(`PAGE_VIEWPORT=${raw('PAGE_VIEWPORT')} is invalid: expected WIDTHxHEIGHT, e.g. 1366x768`);
    }
    const thenPaths = raw('TARGET_THEN_PATHS') ?? (MERIBETS ? '/sport/live' : '');
    const TARGET_THEN_PATHS = /^(off|none)$/i.test(thenPaths) ? [] : thenPaths.split(',').map((p) => p.trim()).filter(Boolean);
    for (const p of TARGET_THEN_PATHS) {
        if (!/^\/(?!\/)[^\s\\]*$/.test(p) || new URL(p, TARGET_ORIGIN).origin !== TARGET_ORIGIN) {
            throw new ConfigError(`TARGET_THEN_PATHS has an invalid path "${p}": expected paths starting with a single "/", `
                + 'separated by commas, e.g. /first/page,/second/page');
        }
    }
    const apiBase = httpUrl('TARGET_API_BASE', MERIBETS ? 'https://api.meribets.com' : TARGET_ORIGIN);
    if (apiBase.search || apiBase.hash || apiBase.username || apiBase.password) {
        throw new ConfigError(`TARGET_API_BASE=${raw('TARGET_API_BASE')} is invalid: expected scheme, host and optionally a path `
            + '(e.g. https://api.example.com/v1), without a ?query, #fragment or credentials');
    }
    const CACHE_SPORTS_PREFIX = raw('CACHE_SPORTS_PREFIX') ?? '';
    if (CACHE_SPORTS_PREFIX && !/^\/[^\s?#]*$/.test(CACHE_SPORTS_PREFIX)) {
        throw new ConfigError(`CACHE_SPORTS_PREFIX=${CACHE_SPORTS_PREFIX} is invalid: expected the start of an endpoint path, `
            + 'e.g. /api/sports/ (without the ?query - rules ignore it)');
    }

    // Sports feed (feed.js): every match of these sports in one snapshot, asked in pissbett1's socket protocol - so off
    // unless the target is pissbett1 (its football is 50).
    const feedSports = raw('FEED_SPORTS') ?? 'off';
    const FEED_SPORTS = /^(off|none|0)$/i.test(feedSports) ? [] : [...new Set(feedSports.split(',').map((s) => s.trim()))].map(Number);
    if (FEED_SPORTS.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
        throw new ConfigError(`FEED_SPORTS=${feedSports} is invalid: expected sport ids separated by commas (pissbett1's football is 50), or off`);
    }
    const FEED_MARKETS = (raw('FEED_MARKETS') ?? '1x2,OU,BTS,AH,DC').split(',').map((s) => s.trim());
    if (FEED_MARKETS.some((code) => !/^[A-Za-z0-9_.+-]{1,32}$/.test(code))) {
        throw new ConfigError(`FEED_MARKETS=${raw('FEED_MARKETS')} is invalid: expected market codes separated by commas, e.g. 1x2,OU,BTS,AH,DC`);
    }
    let FEED_SOCKET_URL = null;
    if (raw('FEED_SOCKET_URL') !== undefined) {
        try { FEED_SOCKET_URL = new URL(raw('FEED_SOCKET_URL')); } catch { /* reported below */ }
        if (FEED_SOCKET_URL?.protocol !== 'ws:' && FEED_SOCKET_URL?.protocol !== 'wss:') {
            throw new ConfigError(`FEED_SOCKET_URL=${raw('FEED_SOCKET_URL')} is invalid: expected a ws:// or wss:// address `
                + '(leave it out to use the address of the session page\'s own socket)');
        }
    }

    return Object.freeze({
        // Server
        PORT: number('PORT', 8080, { min: 1, max: 65535, integer: true }),
        HOST,
        PROXY_TOKEN,
        // Target
        TARGET_ORIGIN,
        TARGET_HOME_PATH,
        TARGET_HOME_URL: homeUrl.href, // where every session starts
        // Pages the session page then moves on to inside the site, in order: its socket subscribes to each one's data
        TARGET_THEN_PATHS,
        TARGET_THEN_WAIT_MS: number('TARGET_THEN_WAIT_SEC', 8, { min: 1, max: 60 }) * 1000,
        // The session page's window size; null: Chrome's 800x600, where some sites show their phone layout
        PAGE_VIEWPORT: viewport ? { width: Number(viewport[1]), height: Number(viewport[2]) } : null,
        TARGET_API_BASE: apiBase.origin + apiBase.pathname.replace(/\/+$/, ''), // /api/fetch calls this + ?endpoint=
        CHROME_PATH: raw('CHROME_PATH') ?? 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        // Extra Chrome switches, e.g. "--host-resolver-rules=MAP a.test 127.0.0.1 --lang=en" (split before each --)
        CHROME_EXTRA_ARGS: (raw('CHROME_EXTRA_ARGS') ?? '').split(/\s+(?=--)/).map((s) => s.trim()).filter(Boolean),
        // Requests
        REQUEST_TIMEOUT_MS: number('TIMEOUT_MS', 45_000, { min: 1000 }),
        MAX_CONCURRENT_PAGES: number('MAX_PAGES', 5, { min: 1, integer: true }),
        MAX_QUEUE: number('MAX_QUEUE', 100, { min: 1, integer: true }),
        // Pacing (pacer.js)
        REQUEST_JITTER_MS: range('REQUEST_JITTER_MS', [500, 2000]),
        REQUEST_MIN_INTERVAL_MS: number('REQUEST_MIN_INTERVAL_MS', 800, { min: 0 }),
        // Circuit breaker (network errors, timeouts, 5xx/non-JSON answers)
        BREAKER_THRESHOLD: number('BREAKER_THRESHOLD', 5, { min: 1, integer: true }),
        BREAKER_OPEN_MS: number('BREAKER_OPEN_MS', 30_000, { min: 1 }),
        // Block backoff on 403/429 (session.js): sites refuse in spells of minutes (narobet.bet, 10-11 Dec 2026), so
        // seconds-long steps only spent refused calls and ran the count up to the 10-minute pause.
        BLOCK_BACKOFF_STEPS_MS: list('BLOCK_BACKOFF_STEPS_MS', [60_000, 180_000]),
        BLOCK_PAUSE_MS: number('BLOCK_PAUSE_MS', 10 * 60_000, { min: 1 }),
        BLOCK_RESET_AFTER_OK: number('BLOCK_RESET_AFTER_OK', 5, { min: 1, integer: true }),
        PAUSE_STALE_MAX_MS: number('PAUSE_STALE_MAX_MIN', 60, { min: 0 }) * 60_000,
        // Telemetry (telemetry.js)
        BLOCK_WARN_PCT: number('BLOCK_WARN_PCT', 5, { min: 0 }),
        BLOCK_WARN_WINDOW_MS: number('BLOCK_WARN_WINDOW_MIN', 5, { min: 0, above: true }) * 60_000,
        BLOCK_WARN_MIN_SAMPLES: number('BLOCK_WARN_MIN_SAMPLES', 20, { min: 1, integer: true }),
        // Proxy pool (proxy-pool.js)
        PROXY_MODE: oneOf('PROXY_MODE', PROXY_MODES, 'direct'),
        PROXY_FILE: file('PROXY_FILE', 'proxies.txt'),
        PROXY_BENCH_MS: number('PROXY_BENCH_MINUTES', 10, { min: 0, above: true }) * 60_000,
        PROXY_FAIL_THRESHOLD: number('PROXY_FAIL_THRESHOLD', 3, { min: 1, integer: true }),
        PROXY_WARM_ON_START: flag('PROXY_WARM_ON_START', true),
        // Session and browser lifecycle
        SESSION_MAX_AGE_MS: number('SESSION_MAX_AGE_MIN', 60, { min: 0, above: true }) * 60_000,
        BROWSER_MAX_AGE_MS: number('BROWSER_MAX_AGE_H', 12, { min: 0, above: true }) * 3_600_000,
        WATCHDOG_INTERVAL_MS: number('WATCHDOG_INTERVAL_MS', 20_000, { min: 100 }),
        PROBE_TIMEOUT_MS: number('PROBE_TIMEOUT_MS', 10_000, { min: 100 }),
        // Cache
        CACHE_MAX_BYTES: number('CACHE_MAX_MB', 200, { min: 0, above: true }) * 1024 * 1024,
        CACHE_TTL_SCALE: number('CACHE_TTL_SCALE', 1, { min: 0, above: true }),
        // Cache rule for the sports endpoint (CACHE_RULES in proxy.js) - off while the prefix is empty
        CACHE_SPORTS_PREFIX,
        CACHE_SPORTS_TTL_MS: number('CACHE_SPORTS_TTL_MS', 10_000, { min: 0 }),
        CACHE_SPORTS_STALE_MS: number('CACHE_SPORTS_STALE_MS', 2 * 60_000, { min: 0 }),
        // WebSocket messages each session page keeps for GET /api/ws/messages (websocket.js); the oldest go first
        WS_BUFFER_BYTES: number('WS_BUFFER_MB', 20, { min: 0, above: true }) * 1024 * 1024,
        // A session page whose sockets got data before and then nothing for this long is rebuilt (0 = never)
        WS_STALE_MS: number('WS_STALE_SEC', 120, { min: 0 }) * 1000,
        // A session page whose WebSocket closed and that has none open this long after is rebuilt then (0 = only WS_STALE_SEC)
        WS_REOPEN_MS: number('WS_REOPEN_SEC', 20, { min: 0, max: 3600 }) * 1000,
        // How often the site's API host is checked to be reachable (a TCP connection, no request): while it is not, background
        // calls and session rebuilds wait, and all pick up again once it is (network.js; 0 = no checks)
        NETWORK_CHECK_MS: number('NETWORK_CHECK_SEC', 30, { min: 0, max: 3600 }) * 1000,
        // Sports feed (feed.js): every match of FEED_SPORTS from now to FEED_DAYS ahead, one snapshot every FEED_REFRESH_SEC
        FEED_ENABLED: FEED_SPORTS.length > 0,
        FEED_SPORTS,
        FEED_MARKETS,
        FEED_DAYS: number('FEED_DAYS', 30, { min: 1, max: 90 }),
        FEED_REFRESH_MS: number('FEED_REFRESH_SEC', 120, { min: 5, max: 3600 }) * 1000,
        FEED_TIMEOUT_MS: number('FEED_TIMEOUT_SEC', 30, { min: 1, max: 300 }) * 1000,
        // No snapshot for this long (at least two refresh periods) while the site speaks the protocol: degraded (0 = never)
        FEED_STALE_MS: number('FEED_STALE_MIN', 10, { min: 0 }) * 60_000,
        FEED_SOCKET_URL: FEED_SOCKET_URL?.href ?? null, // null: the address of the session page's own socket
        // Finished matches from the session page's socket (results.js, GET /api/results): meribets' protocol, so on by
        // default only for meribets
        RESULTS_ENABLED: flag('RESULTS_ENABLED', MERIBETS),
        RESULTS_KEEP_MS: number('RESULTS_KEEP_HOURS', 48, { min: 1, max: 24 * 30 }) * 3_600_000,
        RESULTS_FILE: raw('RESULTS_FILE') ? file('RESULTS_FILE') : path.join(STATE_DIR, 'results.json'),
        // How often (jittered) the site's match lists and names are read while results are on, so that every match has
        // its names when it ends - the session page alone loads only the lists of the pages it shows (0 = never)
        RESULTS_REFRESH_MS: number('RESULTS_REFRESH_MINUTES', 5, { min: 0, max: 24 * 60 }) * 60_000,
        // How often (jittered) the live list is read to track which matches are live, so that one that ends while the session
        // page's socket is down is still found (0 = never: only the refresher above reads it). Slower after failures.
        RESULTS_LIVE_MS: number('RESULTS_LIVE_SECONDS', 60, { min: 0, max: 3600 }) * 1000,
        RESULTS_INFER_MS,
        // The sports read from meribets' match lists, for every answer (null: every sport) - football's id by default
        SPORTS,
        // Upcoming matches and leagues from meribets' pre-match lists (matches.js, GET /api/matches, GET /api/leagues): its
        // API, so on by default only for it
        MATCHES_ENABLED: flag('MATCHES_ENABLED', MERIBETS),
        // Odds from meribets' price calls (odds.js, GET /api/odds and /api/matches?odds=1): likewise only for it by default
        ODDS_ENABLED: flag('ODDS_ENABLED', MERIBETS),
        // The top feed (top.js, GET /api/top): the upcoming matches of the site's best leagues, up to TOP_MATCHES, with
        // their main odds kept fresh in the background (while ODDS_ENABLED is on too) - meribets' API, so on by default
        // only for it
        TOP_ENABLED: flag('TOP_ENABLED', MERIBETS),
        TOP_MATCHES: number('TOP_MATCHES', 1600, { min: 1, max: 5000, integer: true }),
        // Matches kicking off within this. 30 days: meribets listed about 560 football matches within 14 days on 12 Dec 2026,
        // and more further out (the Champions League's next round); Nahubet lists board matches up to 30 days ahead
        TOP_DAYS_MS: number('TOP_DAYS', 30, { min: 0, above: true, max: 60 }) * 86_400_000,
        TOP_LEAGUES,         // league ids that come first, in this order (whatever their sport)
        TOP_EXCLUDE_LEAGUES, // league ids never in the feed
        TOP_EXCLUDE_SIMULATED, // no simulated leagues: TOP_EXCLUDE_LEAGUES has "simulated" (the default)
        TOP_EXCLUDE_SPECIAL, // no copies of real leagues for special markets: TOP_EXCLUDE_LEAGUES has "special" (the default)
        TOP_SPORTS,          // only these sports (none: every sport read); an e-sport listed here is taken all the same
        TOP_EXCLUDE_SPORTS,  // sport ids never in the feed
        TOP_EXCLUDE_ESPORTS, // no e-sports in the feed: TOP_EXCLUDE_SPORTS has "esports" (the default)
        // How often (jittered) the leagues are ranked and the matches chosen again, from the site's lists (each read at most
        // once a minute, through the cache)
        TOP_REFRESH_MS: number('TOP_REFRESH_MINUTES', 2, { min: 0, above: true, max: 60 }) * 60_000,
        // Price calls for the feed's matches, ten matches a call, at most this many a minute (0 = the feed without odds)
        TOP_ODDS_CALLS_PER_MIN: number('TOP_ODDS_CALLS_PER_MIN', 10, { min: 0, max: 60 }),
        // How old prices may get (2 minutes within an hour of kickoff ... 60 beyond three days), times this
        TOP_ODDS_AGE_SCALE: number('TOP_ODDS_AGE_SCALE', 1, { min: 0, above: true, max: 100 }),
        TOP_FILE: raw('TOP_FILE') ? file('TOP_FILE') : path.join(STATE_DIR, 'top.json'),
        // Files (persist.js)
        STATE_DIR,
        COOKIES_FILE: raw('COOKIES_FILE') ? file('COOKIES_FILE') : path.join(STATE_DIR, 'cookies.json'),
        COOKIE_SAVE_INTERVAL_MS: number('COOKIE_SAVE_INTERVAL_MIN', 10, { min: 0, above: true }) * 60_000,
        warnings,
    });
}

function loadOrExit() {
    try {
        return loadConfig(process.env);
    } catch (err) {
        if (!(err instanceof ConfigError)) throw err;
        console.error(`Configuration error: ${err.message}`);
        process.exit(CONFIG_ERROR_EXIT);
    }
}

export const config = loadOrExit();
