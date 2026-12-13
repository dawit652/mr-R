import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadConfig, ConfigError, ROOT } from '../config/env.js';

test('defaults match the documented values', () => {
    const c = loadConfig({});
    assert.equal(c.PORT, 8080);
    assert.equal(c.HOST, '127.0.0.1');
    assert.deepEqual(c.REQUEST_JITTER_MS, [500, 2000]);
    assert.equal(c.REQUEST_MIN_INTERVAL_MS, 800);
    assert.equal(c.PROXY_MODE, 'direct');
    assert.equal(c.PROXY_BENCH_MS, 10 * 60_000);
    assert.equal(c.PROXY_FAIL_THRESHOLD, 3);
    assert.deepEqual(c.BLOCK_BACKOFF_STEPS_MS, [60_000, 180_000]);
    assert.equal(c.BLOCK_PAUSE_MS, 10 * 60_000);
    assert.equal(c.BLOCK_RESET_AFTER_OK, 5);
    assert.equal(c.BLOCK_WARN_PCT, 5);
    assert.equal(c.BLOCK_WARN_WINDOW_MS, 5 * 60_000);
    assert.equal(c.COOKIE_SAVE_INTERVAL_MS, 10 * 60_000);
    assert.equal(c.TARGET_ORIGIN, 'https://www.meribets.com');
    assert.equal(c.TARGET_HOME_PATH, '/sport/pregame?view=3');
    assert.equal(c.TARGET_HOME_URL, 'https://www.meribets.com/sport/pregame?view=3');
    assert.deepEqual(c.TARGET_THEN_PATHS, ['/sport/live']);
    assert.equal(c.TARGET_API_BASE, 'https://api.meribets.com');
    assert.equal(c.RESULTS_ENABLED, true);
    assert.equal(c.RESULTS_KEEP_MS, 48 * 3_600_000);
    assert.equal(c.RESULTS_FILE, path.join(ROOT, '.proxy-state', 'results.json'));
    assert.equal(c.RESULTS_REFRESH_MS, 5 * 60_000);
    assert.equal(c.MATCHES_ENABLED, true);
    assert.equal(c.ODDS_ENABLED, true);
    assert.equal(c.TOP_ENABLED, true);
    assert.equal(c.TOP_MATCHES, 1600);
    assert.equal(c.TOP_DAYS_MS, 30 * 86_400_000, 'what the site lists for the next 30 days: Nahubet lists board matches that far ahead');
    assert.deepEqual([c.TOP_LEAGUES, c.TOP_EXCLUDE_LEAGUES, c.TOP_SPORTS, c.TOP_EXCLUDE_SPORTS, c.TOP_EXCLUDE_ESPORTS], [[], [], [], [], true]);
    assert.deepEqual([c.TOP_EXCLUDE_SIMULATED, c.TOP_EXCLUDE_SPECIAL], [true, true], 'no simulated leagues, no copies for special markets: no real matches');
    assert.equal(c.TOP_REFRESH_MS, 2 * 60_000);
    assert.equal(c.TOP_ODDS_CALLS_PER_MIN, 10);
    assert.equal(c.TOP_ODDS_AGE_SCALE, 1);
    assert.equal(c.TOP_FILE, path.join(ROOT, '.proxy-state', 'top.json'));
    assert.equal(c.CACHE_SPORTS_PREFIX, '');
    assert.equal(c.WS_BUFFER_BYTES, 20 * 1024 * 1024);
    assert.equal(c.WS_STALE_MS, 120_000);
    assert.equal(loadConfig({ WS_STALE_SEC: '0' }).WS_STALE_MS, 0);
    assert.equal(c.COOKIES_FILE, path.join(ROOT, '.proxy-state', 'cookies.json'));
    assert.equal(c.PROXY_FILE, path.join(ROOT, 'proxies.txt'));
});

test('jitter accepts min-max (hyphen, en dash, ..), a single max, and 0', () => {
    const jitter = (v) => loadConfig({ REQUEST_JITTER_MS: v }).REQUEST_JITTER_MS;
    assert.deepEqual(jitter('500-2000'), [500, 2000]);
    assert.deepEqual(jitter('500–2000'), [500, 2000]);
    assert.deepEqual(jitter(' 100 .. 300 '), [100, 300]);
    assert.deepEqual(jitter('250'), [0, 250]);
    assert.deepEqual(jitter('0'), [0, 0]);
});

test('invalid values are rejected with the setting name in the message', () => {
    const bad = [
        { REQUEST_JITTER_MS: '2000-500' }, { REQUEST_JITTER_MS: 'lots' }, { REQUEST_MIN_INTERVAL_MS: '-1' },
        { PROXY_MODE: 'sometimes' }, { PORT: '0' }, { PORT: '70000' }, { PORT: '80.5' },
        { BLOCK_BACKOFF_STEPS_MS: '5000,x' }, { PROXY_BENCH_MINUTES: '0' }, { PROXY_WARM_ON_START: 'maybe' },
        { TARGET_ORIGIN: 'ftp://x' }, { HOST: '0.0.0.0' }, { WS_BUFFER_MB: '0' }, { WS_STALE_SEC: '-1' },
    ];
    for (const env of bad) {
        const name = Object.keys(env)[0];
        assert.throws(() => loadConfig(env), (err) => err instanceof ConfigError && err.message.includes(name === 'HOST' ? 'PROXY_TOKEN' : name), JSON.stringify(env));
    }
});

test('an exposed HOST is allowed with a token', () => {
    assert.equal(loadConfig({ HOST: '0.0.0.0', PROXY_TOKEN: 't' }).HOST, '0.0.0.0');
});

test('TARGET_API_BASE keeps its path without the trailing slash; modes are case-insensitive', () => {
    const c = loadConfig({ TARGET_API_BASE: 'https://api.example.com/some/path/', PROXY_MODE: 'Round-Robin' });
    assert.equal(c.TARGET_API_BASE, 'https://api.example.com/some/path');
    assert.equal(c.PROXY_MODE, 'round-robin');
});

test('target settings: the API base follows TARGET_ORIGIN; the home URL joins origin and path', () => {
    const c = loadConfig({ TARGET_ORIGIN: 'http://127.0.0.1:9911/', TARGET_HOME_PATH: '/sports?lang=en' });
    assert.equal(c.TARGET_ORIGIN, 'http://127.0.0.1:9911');
    assert.equal(c.TARGET_HOME_URL, 'http://127.0.0.1:9911/sports?lang=en');
    assert.equal(c.TARGET_API_BASE, 'http://127.0.0.1:9911');
});

test("meribets' pages, API host, results, matches and odds are the defaults only while TARGET_ORIGIN is meribets", () => {
    const other = loadConfig({ TARGET_ORIGIN: 'https://pissbett1.com' });
    assert.equal(other.TARGET_HOME_URL, 'https://pissbett1.com/');
    assert.deepEqual(other.TARGET_THEN_PATHS, []);
    assert.equal(other.TARGET_API_BASE, 'https://pissbett1.com');
    assert.equal(other.RESULTS_ENABLED, false);
    assert.equal(other.MATCHES_ENABLED, false);
    assert.equal(loadConfig({ TARGET_ORIGIN: 'https://pissbett1.com', MATCHES_ENABLED: 'on' }).MATCHES_ENABLED, true);
    assert.equal(loadConfig({ MATCHES_ENABLED: 'off' }).MATCHES_ENABLED, false);
    assert.equal(other.ODDS_ENABLED, false);
    assert.equal(loadConfig({ TARGET_ORIGIN: 'https://pissbett1.com', ODDS_ENABLED: 'on' }).ODDS_ENABLED, true);
    assert.equal(loadConfig({ ODDS_ENABLED: 'off' }).ODDS_ENABLED, false);
    assert.equal(loadConfig({ TARGET_ORIGIN: 'https://pissbett1.com', RESULTS_ENABLED: 'on' }).RESULTS_ENABLED, true);
    const set = loadConfig({ TARGET_THEN_PATHS: '/sport/upcoming', RESULTS_ENABLED: 'off', RESULTS_KEEP_HOURS: '6', RESULTS_FILE: 'x/r.json' });
    assert.deepEqual(set.TARGET_THEN_PATHS, ['/sport/upcoming']);
    assert.deepEqual(loadConfig({ TARGET_THEN_PATHS: 'off' }).TARGET_THEN_PATHS, []);
    assert.equal(set.RESULTS_ENABLED, false);
    assert.equal(set.RESULTS_KEEP_MS, 6 * 3_600_000);
    assert.equal(set.RESULTS_FILE, path.join(ROOT, 'x', 'r.json'));
    assert.throws(() => loadConfig({ RESULTS_KEEP_HOURS: '0' }), /RESULTS_KEEP_HOURS=0 is invalid/);
    assert.equal(loadConfig({ RESULTS_REFRESH_MINUTES: '0.5' }).RESULTS_REFRESH_MS, 30_000);
    assert.equal(loadConfig({ RESULTS_REFRESH_MINUTES: '0' }).RESULTS_REFRESH_MS, 0, '0: never');
    assert.throws(() => loadConfig({ RESULTS_REFRESH_MINUTES: '-1' }), /RESULTS_REFRESH_MINUTES=-1 is invalid/);
});

test('the top feed: on for meribets only; league and sport ids in order, each once; a league never both pinned and excluded', () => {
    assert.equal(loadConfig({ TARGET_ORIGIN: 'https://pissbett1.com' }).TOP_ENABLED, false);
    const set = loadConfig({
        SPORTS: 'all', TOP_MATCHES: '200', TOP_DAYS: '3', TOP_LEAGUES: '566, 545,566', TOP_EXCLUDE_LEAGUES: '13301', TOP_SPORTS: '6046,48242', TOP_REFRESH_MINUTES: '0.5',
        TOP_ODDS_CALLS_PER_MIN: '0', TOP_ODDS_AGE_SCALE: '0.5', TOP_FILE: 'x/t.json', TOP_ENABLED: 'off',
    });
    assert.deepEqual([set.TOP_ENABLED, set.TOP_MATCHES, set.TOP_DAYS_MS, set.TOP_REFRESH_MS, set.TOP_ODDS_CALLS_PER_MIN, set.TOP_ODDS_AGE_SCALE],
        [false, 200, 3 * 86_400_000, 30_000, 0, 0.5]);
    assert.deepEqual([set.TOP_LEAGUES, set.TOP_EXCLUDE_LEAGUES, set.TOP_SPORTS], [[566, 545], [13301], [6046, 48242]]);
    assert.deepEqual([set.TOP_EXCLUDE_SIMULATED, set.TOP_EXCLUDE_SPECIAL], [false, false], 'a list without the words lets them in');
    assert.equal(set.TOP_FILE, path.join(ROOT, 'x', 't.json'));
    assert.deepEqual(loadConfig({ TOP_SPORTS: 'off', TOP_LEAGUES: 'none' }).TOP_SPORTS, []);
    for (const env of [{ TOP_MATCHES: '0' }, { TOP_MATCHES: '5001' }, { TOP_MATCHES: '1.5' }, { TOP_DAYS: '0' }, { TOP_DAYS: '61' }, { TOP_LEAGUES: '1,x' },
        { TOP_LEAGUES: ',' }, { TOP_EXCLUDE_LEAGUES: 'simulated,x' }, { TOP_EXCLUDE_LEAGUES: 'virtual' }, { TOP_EXCLUDE_LEAGUES: ',' }, { TOP_SPORTS: '0' },
        { TOP_REFRESH_MINUTES: '0' }, { TOP_ODDS_CALLS_PER_MIN: '61' }, { TOP_ODDS_AGE_SCALE: '0' }]) {
        const name = Object.keys(env)[0];
        assert.throws(() => loadConfig(env), (err) => err instanceof ConfigError && err.message.includes(name), JSON.stringify(env));
    }
    assert.throws(() => loadConfig({ TOP_LEAGUES: '5,6', TOP_EXCLUDE_LEAGUES: '6' }), /league 6 is in both TOP_LEAGUES and TOP_EXCLUDE_LEAGUES/);
    // TOP_EXCLUDE_LEAGUES: simulated and special by default; league ids, with or without them; off for none.
    const leagues = (value) => {
        const x = loadConfig({ TOP_EXCLUDE_LEAGUES: value });
        return [x.TOP_EXCLUDE_LEAGUES, x.TOP_EXCLUDE_SIMULATED, x.TOP_EXCLUDE_SPECIAL];
    };
    assert.deepEqual(leagues('special, 566,Simulated,566'), [[566], true, true]);
    assert.deepEqual(leagues('simulated'), [[], true, false], 'copies for special markets let in');
    assert.deepEqual(leagues('off'), [[], false, false]);
    assert.deepEqual(leagues('none'), [[], false, false]);
    // TOP_EXCLUDE_SPORTS: e-sports by default; sport ids, with or without esports; off for none.
    const sports = (value) => {
        const x = loadConfig({ TOP_EXCLUDE_SPORTS: value });
        return [x.TOP_EXCLUDE_SPORTS, x.TOP_EXCLUDE_ESPORTS];
    };
    assert.deepEqual(sports(' esports , 48242,48242'), [[48242], true]);
    assert.deepEqual(sports('E-Sports'), [[], true]);
    assert.deepEqual(sports('48242'), [[48242], false], 'a list of your own replaces the default: add esports to keep them out');
    assert.deepEqual(sports('off'), [[], false]);
    assert.deepEqual(sports(''), [[], true], 'empty: the default');
    for (const value of ['x', ',', '0', 'esports,1.5', 'sports']) {
        assert.throws(() => loadConfig({ TOP_EXCLUDE_SPORTS: value }), /TOP_EXCLUDE_SPORTS=.* is invalid: expected esports and\/or sport ids/, value);
    }
    assert.throws(() => loadConfig({ SPORTS: '6046,250', TOP_SPORTS: '6046,250', TOP_EXCLUDE_SPORTS: 'esports,250' }),
        /sport 250 is in both TOP_SPORTS and TOP_EXCLUDE_SPORTS/);
});

test('SPORTS: football by default; sport ids, each once, or all; TOP_SPORTS only of the sports read', () => {
    assert.deepEqual(loadConfig({}).SPORTS, [6046]);
    assert.deepEqual(loadConfig({ SPORTS: '' }).SPORTS, [6046], 'empty: the default');
    assert.deepEqual(loadConfig({ SPORTS: ' 6046, 48242,6046 ' }).SPORTS, [6046, 48242]);
    assert.deepEqual(loadConfig({ SPORTS: '48242' }).SPORTS, [48242]);
    assert.equal(loadConfig({ SPORTS: 'All' }).SPORTS, null, 'all: every sport');
    for (const value of ['x', ',', '0', '6046,1.5', 'off', 'football']) {
        assert.throws(() => loadConfig({ SPORTS: value }), /SPORTS=.* is invalid: expected sport ids separated by commas \(football is 6046\), or all/, value);
    }
    assert.deepEqual(loadConfig({ TOP_SPORTS: '6046' }).TOP_SPORTS, [6046]);
    assert.throws(() => loadConfig({ TOP_SPORTS: '6046,48242' }), /TOP_SPORTS has sport 48242, which mr-r does not read \(SPORTS=6046\)/);
    assert.deepEqual(loadConfig({ SPORTS: 'all', TOP_SPORTS: '48242' }).TOP_SPORTS, [48242]);
});

test('target settings that would point somewhere unintended are rejected', () => {
    const bad = [
        { TARGET_ORIGIN: 'https://pissbett1.com/en/home' }, { TARGET_ORIGIN: 'https://pissbett1.com/?x=1' }, { TARGET_ORIGIN: 'not a url' },
        { TARGET_HOME_PATH: 'en/home' }, { TARGET_HOME_PATH: '//evil.example/x' }, { TARGET_HOME_PATH: '/\\evil.example' },
        { TARGET_API_BASE: 'https://pissbett1.com/api?x=1' }, { TARGET_API_BASE: 'ftp://pissbett1.com' },
        { CACHE_SPORTS_PREFIX: 'api/sports' }, { CACHE_SPORTS_PREFIX: '/api/sports?locale=en' }, { CACHE_SPORTS_TTL_MS: '-1' },
    ];
    for (const env of bad) {
        const name = Object.keys(env)[0];
        assert.throws(() => loadConfig(env), (err) => err instanceof ConfigError && err.message.includes(name), JSON.stringify(env));
    }
});

test('the replaced WARMUP_URL / API_ORIGIN settings stop startup and name their replacement', () => {
    assert.throws(() => loadConfig({ WARMUP_URL: 'https://hulusport.com/' }), (err) => err instanceof ConfigError && /WARMUP_URL.*TARGET_ORIGIN/.test(err.message));
    assert.throws(() => loadConfig({ API_ORIGIN: 'https://api.hulusport.com' }), (err) => err instanceof ConfigError && /API_ORIGIN.*TARGET_API_BASE/.test(err.message));
});

test('the sports cache rule takes a path prefix and TTLs', () => {
    const c = loadConfig({ CACHE_SPORTS_PREFIX: '/api/sports/', CACHE_SPORTS_TTL_MS: '5000', CACHE_SPORTS_STALE_MS: '0' });
    assert.equal(c.CACHE_SPORTS_PREFIX, '/api/sports/');
    assert.equal(c.CACHE_SPORTS_TTL_MS, 5000);
    assert.equal(c.CACHE_SPORTS_STALE_MS, 0);
});

test('the old UPSTREAM_RPS setting produces a warning, not an error', () => {
    assert.equal(loadConfig({ UPSTREAM_RPS: '5' }).warnings.length, 1);
});

test("the sports feed: off by default (pissbett1's protocol); FEED_SPORTS=50 asks for football every 2 min for 30 days", () => {
    const c = loadConfig({});
    assert.deepEqual([c.FEED_ENABLED, c.FEED_SPORTS], [false, []]);
    const on = loadConfig({ FEED_SPORTS: '50' });
    assert.deepEqual([on.FEED_ENABLED, on.FEED_SPORTS, on.FEED_MARKETS], [true, [50], ['1x2', 'OU', 'BTS', 'AH', 'DC']]);
    assert.deepEqual([on.FEED_DAYS, on.FEED_REFRESH_MS, on.FEED_TIMEOUT_MS, on.FEED_STALE_MS, on.FEED_SOCKET_URL], [30, 120_000, 30_000, 600_000, null]);
    for (const off of ['off', 'OFF', 'none', '0']) {
        const o = loadConfig({ FEED_SPORTS: off });
        assert.deepEqual([o.FEED_ENABLED, o.FEED_SPORTS], [false, []], off);
    }
    const custom = loadConfig({ FEED_SPORTS: ' 50, 62,50 ', FEED_MARKETS: '1x2, OU', FEED_DAYS: '7', FEED_REFRESH_SEC: '300', FEED_STALE_MIN: '0',
        FEED_SOCKET_URL: 'wss://sp.example.com/uws-player?compress=1' });
    assert.deepEqual([custom.FEED_SPORTS, custom.FEED_MARKETS, custom.FEED_DAYS, custom.FEED_REFRESH_MS, custom.FEED_STALE_MS],
        [[50, 62], ['1x2', 'OU'], 7, 300_000, 0]);
    assert.equal(custom.FEED_SOCKET_URL, 'wss://sp.example.com/uws-player?compress=1');
});

test('invalid feed settings are rejected with the setting name in the message', () => {
    const bad = [
        { FEED_SPORTS: 'football' }, { FEED_SPORTS: '50,' }, { FEED_SPORTS: '-1' }, { FEED_SPORTS: '50.5' },
        { FEED_MARKETS: '1x2,,OU' }, { FEED_MARKETS: '1x2;drop' }, { FEED_DAYS: '0' }, { FEED_DAYS: '91' },
        { FEED_REFRESH_SEC: '4' }, { FEED_REFRESH_SEC: '3601' }, { FEED_TIMEOUT_SEC: '0' }, { FEED_STALE_MIN: '-1' },
        { FEED_SOCKET_URL: 'https://sp.example.com/uws-player' }, { FEED_SOCKET_URL: 'not a url' },
    ];
    for (const env of bad) {
        const name = Object.keys(env)[0];
        assert.throws(() => loadConfig(env), (err) => err instanceof ConfigError && err.message.includes(name), JSON.stringify(env));
    }
});

test('CHROME_EXTRA_ARGS splits before each --, keeping values with spaces', () => {
    const c = loadConfig({ CHROME_EXTRA_ARGS: '--host-resolver-rules=MAP a.test 127.0.0.1,MAP b.test 127.0.0.1 --lang=en' });
    assert.deepEqual(c.CHROME_EXTRA_ARGS, ['--host-resolver-rules=MAP a.test 127.0.0.1,MAP b.test 127.0.0.1', '--lang=en']);
});

test('RESULTS_LIVE_SECONDS and RESULTS_INFER_MINUTES: the live list read every minute, a match that leaves it finished after 105 minutes', () => {
    const d = loadConfig({});
    assert.deepEqual([d.RESULTS_LIVE_MS, d.RESULTS_INFER_MS], [60_000, 105 * 60_000], 'two halves of 45 and the break: the least a match lasts');
    const set = loadConfig({ RESULTS_LIVE_SECONDS: '15', RESULTS_INFER_MINUTES: '95' });
    assert.deepEqual([set.RESULTS_LIVE_MS, set.RESULTS_INFER_MS], [15_000, 95 * 60_000]);
    assert.equal(loadConfig({ RESULTS_LIVE_SECONDS: '0' }).RESULTS_LIVE_MS, 0, '0: the live list is read with the refresher only');
    for (const off of ['off', 'OFF', 'none']) assert.equal(loadConfig({ RESULTS_INFER_MINUTES: off }).RESULTS_INFER_MS, null, off);
    assert.equal(loadConfig({ RESULTS_INFER_MINUTES: '0' }).RESULTS_INFER_MS, 0);
    for (const env of [{ RESULTS_LIVE_SECONDS: '-1' }, { RESULTS_LIVE_SECONDS: '3601' }, { RESULTS_LIVE_SECONDS: 'x' }, { RESULTS_INFER_MINUTES: '-5' },
        { RESULTS_INFER_MINUTES: '601' }, { RESULTS_INFER_MINUTES: 'soon' }]) {
        const name = Object.keys(env)[0];
        assert.throws(() => loadConfig(env), (err) => err instanceof ConfigError && err.message.includes(name), JSON.stringify(env));
    }
});

test('WS_REOPEN_SEC and NETWORK_CHECK_SEC: a page without an open socket rebuilt after 20 s, the site checked every 30 s', () => {
    const d = loadConfig({});
    assert.deepEqual([d.WS_REOPEN_MS, d.NETWORK_CHECK_MS], [20_000, 30_000]);
    const set = loadConfig({ WS_REOPEN_SEC: '5', NETWORK_CHECK_SEC: '0.5' });
    assert.deepEqual([set.WS_REOPEN_MS, set.NETWORK_CHECK_MS], [5_000, 500]);
    const off = loadConfig({ WS_REOPEN_SEC: '0', NETWORK_CHECK_SEC: '0' });
    assert.deepEqual([off.WS_REOPEN_MS, off.NETWORK_CHECK_MS], [0, 0], '0: off');
    for (const env of [{ WS_REOPEN_SEC: '-1' }, { WS_REOPEN_SEC: '3601' }, { WS_REOPEN_SEC: 'soon' }, { NETWORK_CHECK_SEC: '-1' },
        { NETWORK_CHECK_SEC: '3601' }, { NETWORK_CHECK_SEC: 'often' }]) {
        const name = Object.keys(env)[0];
        assert.throws(() => loadConfig(env), (err) => err instanceof ConfigError && err.message.includes(name), JSON.stringify(env));
    }
});
