// Checks the proxy end to end.
//
//   node test.js                against the proxy that is running now (the live target). PROXY=http://host:port
//                               overrides the address; PORT and PROXY_TOKEN are read from proxy.env like the proxy does.
//   node test.js /api/...       live: check these endpoints (default: the JSON calls under TARGET_API_BASE that the
//                               site made during warmup, from /api/observed)
//   node test.js --quick        live: skip the pacing checks (they make about 30 extra upstream calls)
//   node test.js --mock         (or TARGET_MODE=mock) no live network calls: starts a fake meribets.com on 127.0.0.1:9911
//                               (MOCK_SITE_PORT) with its WebSocket match feed, a cross-origin API and forward proxies, plus its own proxy.js instances on
//                               spare ports (from MOCK_PORT_BASE, 18300), and runs every check - including the ones that need
//                               control over upstream: proxy benching, the 403 backoff sequence, cookies across restarts.
//                               Its proxies end with it, their Chrome and its profile folders too - also when the run is cut
//                               short (Ctrl+C, SIGTERM): test/support/proxy-process.js.
//   node test.js --mock --only feed   only the mock scenarios whose name contains "feed" (e.g. backoff, pool, persistence)
//   node test.js --discover     runs scripts/discover.js against the live target and prints the candidate endpoints;
//                               never fails. Other options go to the script (--min-kb 5, --wait-ms 15000).
//                               With --mock: checks scripts/discover.js against the fake site instead.
import './load-env.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    FEED_LEAGUES, FEED_MATCHES, MERIBETS_API_PATH, MERIBETS_FOOTBALL, MERIBETS_FOOTBALL_MATCHES, MERIBETS_LIVE_MATCH, MERIBETS_ODDS_BATCH,
    MERIBETS_OTHER_MATCHES, MERIBETS_POPULAR_FORM, MERIBETS_TEAM, PAGE_CALLS, SOCKET_EVENTS, SOCKET_PATH, startMockUpstream,
} from './test/support/mock-upstream.js';
import {
    chromeOf, chromeProfiles, cleanEnv, crashHandlers, killAll, killChrome, profilesLeft, startProcess,
} from './test/support/proxy-process.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const ARGS = process.argv.slice(2);
const MODE = ARGS.includes('--mock') ? 'mock' : (process.env.TARGET_MODE || 'live').toLowerCase();
const DISCOVER = ARGS.includes('--discover');
const QUICK = ARGS.includes('--quick');
const ONLY = ARGS.includes('--only') ? String(ARGS[ARGS.indexOf('--only') + 1] ?? '').toLowerCase() : '';
const CLIENT_TIMEOUT_MS = 60_000; // longer than the proxy's own 45s so we see its 504, not ours

// The fake site (test/support/mock-upstream.js) loads its page at the default TARGET_HOME_PATH, and its API has a
// sample match list on a fake path (meribets' real endpoint isn't known yet): scheduled matches, and results with
// status=FINISHED. Mock instances give it a cache rule (CACHE_SPORTS_PREFIX), as proxy.env will once the real endpoint is known.
const MOCK_HOME_PATH = '/sport/digitain';
const MOCK_FIXTURES = '/api/mock/matches?status=SCHEDULED&limit=20&date=2026-12-10&sportSlug=football';
const MOCK_RESULTS = '/api/mock/matches?status=FINISHED&limit=20&date=2026-12-09&sportSlug=football';
const MOCK_CASES = [MOCK_FIXTURES, MOCK_RESULTS, '/api/mock/live'];
const MOCK_SPORTS_PREFIX = '/api/mock/matches';
const MOCK_CACHE_ENDPOINT = MOCK_FIXTURES;

let failures = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function check(pass, label) {
    if (!pass) failures++;
    console.log(`${pass ? '✅' : '❌'} ${label}`);
    return pass;
}
const note = (text) => console.log(`   ${text}`);
const skip = (text) => console.log(`⏭  ${text}`);
const section = (title) => console.log(`\n▶ ${title}`);

function client(base, headers = {}) {
    const request = async (pathname, { method = 'GET', extraHeaders = {} } = {}) => {
        const t0 = Date.now();
        const res = await fetch(base + pathname, { method, headers: { ...headers, ...extraHeaders }, signal: AbortSignal.timeout(CLIENT_TIMEOUT_MS) });
        const text = await res.text();
        let body;
        try { body = JSON.parse(text); } catch { body = text; }
        return {
            status: res.status, body, ms: Date.now() - t0,
            cache: res.headers.get('x-cache'), age: res.headers.get('age'), proxy: res.headers.get('x-proxy'),
            retryAfter: res.headers.get('retry-after'), staleReason: res.headers.get('x-stale-reason'), oddsCache: res.headers.get('x-odds-cache'),
            etag: res.headers.get('etag'), encoding: res.headers.get('content-encoding'), vary: res.headers.get('vary'),
        };
    };
    return {
        base,
        get: (pathname, extraHeaders = {}) => request(pathname, { extraHeaders }),
        post: (pathname, { admin = true } = {}) => request(pathname, { method: 'POST', extraHeaders: admin ? { 'X-Proxy-Admin': '1' } : {} }),
        api: (endpoint, query = '') => request(`/api/fetch?endpoint=${encodeURIComponent(endpoint)}${query}`),
        json: async (pathname) => (await request(pathname)).body,
    };
}

async function waitForReady(c, maxMs = 90_000) {
    const deadline = Date.now() + maxMs;
    let last;
    while (Date.now() < deadline) {
        try {
            last = await c.json('/health');
            if (last.session?.warmedAt || (MODE === 'live' && last.session?.warmupError)) return last;
        } catch { /* not listening yet */ }
        await sleep(1000);
    }
    return last;
}

function describe(value) {
    if (Array.isArray(value)) return `array(${value.length})`;
    if (value === null) return 'null';
    if (typeof value === 'object') return `object(${Object.keys(value).length} keys)`;
    return typeof value;
}

function printStructure(json) {
    if (Array.isArray(json)) {
        note(`top level: array, length ${json.length}`);
        if (json.length && typeof json[0] === 'object' && json[0] !== null) note(`item[0] keys: ${Object.keys(json[0]).join(', ')}`);
    } else if (json && typeof json === 'object') {
        note(`top level: object, ${Object.keys(json).length} keys`);
        for (const [k, v] of Object.entries(json)) note(`  ${k.padEnd(28)} ${describe(v)}`);
    } else {
        note(`top level: ${typeof json}`);
    }
}

function printFailure(r) {
    note(`${r.status}: ${r.body?.error ?? String(r.body).slice(0, 200)}`);
    if (r.body?.upstreamStatus) note(`upstream status: ${r.body.upstreamStatus}`);
    if (r.body?.contentType) note(`upstream content-type: ${r.body.contentType}`);
    if (r.body?.bodySnippet) note(`upstream body: ${r.body.bodySnippet.slice(0, 200).replace(/\s+/g, ' ')}`);
}

/** The ?endpoint= values of the GET JSON calls under TARGET_API_BASE that the site made while loading (/api/observed). */
async function observedEndpoints(c) {
    const observed = await c.json('/api/observed');
    return [...new Set((observed.calls ?? [])
        .filter((call) => call.endpoint && call.method === 'GET' && call.status === 200 && /json/.test(call.contentType))
        .map((call) => call.endpoint))];
}

/** Whether a cache rule (GET /health -> cache.rules) covers `endpoint`: its path starts with the rule's prefix. */
const hasCacheRule = (health, endpoint) => (health.cache?.rules ?? []).some((r) => endpoint.split('?')[0].startsWith(r.prefix));

/**
 * Runs scripts/discover.js. With `env`: those settings instead of this shell's and proxy.env, and stdout
 * (its --json result) captured; without: everything passes through to this console.
 */
const discoverRuns = new Set(); // scripts/discover.js runs going on: told to close their Chrome if the test run is cut short
function runDiscover(args, env = null) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'discover.js'), ...args], {
            cwd: ROOT,
            env: env ? cleanEnv(env) : process.env,
            stdio: ['ignore', env ? 'pipe' : 'inherit', 'inherit'],
        });
        discoverRuns.add(child);
        let out = '';
        child.stdout?.on('data', (chunk) => { out += chunk; });
        child.on('error', (err) => { discoverRuns.delete(child); resolve({ code: null, out, error: err.message }); });
        child.on('close', (code) => { discoverRuns.delete(child); resolve({ code, out }); });
    });
}

// ---------------------------------------------------------------------------
// Checks shared by live and mock runs
// ---------------------------------------------------------------------------

async function checkEndpoints(c, endpoints) {
    for (const endpoint of endpoints) {
        section(endpoint);
        const r = await c.api(endpoint);
        if (check(r.status === 200, `${r.status} in ${r.ms}ms${r.cache ? ` (${r.cache}${r.proxy ? `, via ${r.proxy}` : ''})` : ''}`)) printStructure(r.body);
        else printFailure(r);
    }
}

async function printObserved(c) {
    try {
        const body = await c.json('/api/observed');
        console.log(`ℹ API calls the site made during warmup (${body.count}), hosts: ${body.hosts.join(', ') || 'none'}`);
        for (const call of body.calls.slice(-25)) note(`${call.status} ${call.method.padEnd(4)} ${call.url}  [${call.contentType.split(';')[0]}]`);
        note(`full details incl. request headers: ${c.base}/api/observed`);
    } catch (err) {
        console.log(`ℹ could not read /api/observed: ${err.message}`);
    }
}

async function checkCache(c, endpoint) {
    section(`cache (${endpoint})`);
    await c.api(endpoint); // make sure it is stored
    const repeat = await c.api(endpoint);
    check(repeat.status === 200 && repeat.cache === 'HIT', `repeat request -> ${repeat.cache}, age ${repeat.age}s, ${repeat.ms}ms (expected HIT)`);
    const fresh = await c.api(endpoint, '&fresh=1');
    check(fresh.status === 200 && fresh.cache === 'MISS', `&fresh=1 -> ${fresh.cache}, ${fresh.ms}ms (expected MISS)`);
    const burst = await Promise.all(Array.from({ length: 5 }, () => c.api(endpoint, '&fresh=1')));
    const states = burst.map((r) => r.cache);
    check(burst.every((r) => r.status === 200) && states.filter((s) => s === 'MISS').length === 1,
        `5 simultaneous requests -> ${states.join(', ')} (expected one upstream call)`);
}

async function checkErrors(c) {
    section('error handling');
    const missing = await c.get('/api/fetch');
    check(missing.status === 400, `missing endpoint -> ${missing.status} (expected 400)`);
    const offsite = await c.api('//example.com/x');
    check(offsite.status === 400, `off-site endpoint -> ${offsite.status} (expected 400)`);
}

async function checkLegacy(c, url) {
    const legacy = await c.get(`/fetch?url=${encodeURIComponent(url)}`);
    check(legacy.status === 200 && typeof legacy.body?.bodySnippet === 'string',
        `legacy /fetch -> ${legacy.status}, upstream status ${legacy.body?.status ?? '-'}, ${legacy.ms}ms`);
    const offTarget = await c.get(`/fetch?url=${encodeURIComponent('https://example.com/')}`);
    check(offTarget.status === 400, `legacy /fetch of a URL not on TARGET_ORIGIN -> ${offTarget.status} (expected 400)`);
}

async function checkOperationalEndpoints(c) {
    section('operational endpoints');
    const m = await c.get('/metrics');
    check(m.status === 200 && m.body.totals && m.body.endpoints && m.body.blockRate && m.body.pacing && m.body.backoff,
        '/metrics: totals, per-endpoint counters, 403/429 rate, pacing and backoff');
    for (const [endpoint, e] of Object.entries(m.body.endpoints ?? {}).slice(0, 6)) {
        note(`${endpoint}: ${e.requests} requests, ${e.cacheHits} hits / ${e.cacheMisses} misses, upstream 200 x${e.upstream200}`
            + `${Object.keys(e.upstream4xx).length ? `, 4xx ${JSON.stringify(e.upstream4xx)}` : ''}, p50 ${e.latencyMs.p50 ?? '-'}ms / p95 ${e.latencyMs.p95 ?? '-'}ms`);
    }
    note(`403/429 rate: ${m.body.blockRate?.ratePct}% over ${m.body.blockRate?.windowMinutes} min (${m.body.blockRate?.calls} calls); backoff ${m.body.backoff?.state}`);
    const s = await c.get('/session/status');
    check(s.status === 200 && typeof s.body.cfClearancePresent === 'boolean' && 'cfClearanceExpiresAt' in s.body
        && 'lastVerifiedAt' in s.body && 'sessionAgeSec' in s.body,
    `/session/status: cf_clearance ${s.body.cfClearancePresent ? 'present' : 'missing'}, expires ${s.body.cfClearanceExpiresAt ?? '-'}, `
        + `last verified ${s.body.lastVerifiedAt ?? '-'}, session age ${s.body.sessionAgeSec ?? '-'}s`);
    const p = await c.get('/health/proxies');
    check(p.status === 200 && typeof p.body.mode === 'string' && Array.isArray(p.body.proxies),
        `/health/proxies: mode ${p.body.mode}, ${p.body.available}/${p.body.total} proxies available`);
    const denied = await c.post('/session/refresh', { admin: false });
    check(denied.status === 403, `admin action without the X-Proxy-Admin header -> ${denied.status} (expected 403)`);
}

async function checkSocketMessages(c) {
    section("WebSocket messages the session page received (/api/ws/messages)");
    const r = await c.get('/api/ws/messages?limit=500');
    if (!check(r.status === 200 && Array.isArray(r.body?.messages),
        `/api/ws/messages -> ${r.status}: ${r.body?.messages?.length ?? 0} entries of session #${r.body?.sessionId ?? '-'}`)) return printFailure(r);
    const sockets = [...new Set(r.body.messages.map((m) => m.socket))];
    note(sockets.length ? `sockets: ${sockets.join(', ')}` : 'nothing received over a WebSocket (the site may not use one)');
    const largest = r.body.messages.filter((m) => m.data !== undefined)
        .reduce((max, m) => { const size = JSON.stringify(m.data).length; return !max || size > max.size ? { m, size } : max; }, null);
    if (largest) {
        note(`largest message: #${largest.m.seq}, ${(largest.size / 1024).toFixed(1)} KB`);
        printStructure(largest.m.data);
    }
}

const stdDev = (values) => {
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    return Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length);
};

async function checkJitter(c, endpoint, count = 10) {
    section(`pacing: jitter over ${count} sequential upstream calls (${endpoint}, &fresh=1)`);
    const before = (await c.json('/metrics')).pacing;
    const results = [];
    for (let i = 0; i < count; i++) results.push(await c.api(endpoint, '&fresh=1'));
    const after = (await c.json('/metrics')).pacing;
    const jitters = after.recent.filter((e) => e.n > before.calls).map((e) => e.jitterMs);
    const [lo, hi] = after.jitterMs;
    check(results.every((r) => r.status === 200), `${count} calls answered 200`);
    check(jitters.length >= count, `${jitters.length} paced upstream calls recorded`);
    if (!jitters.length) return;
    check(jitters.every((j) => j >= lo && j <= hi), `every jitter within ${lo}-${hi}ms (got ${Math.min(...jitters)}-${Math.max(...jitters)}ms)`);
    if (hi > lo) {
        const spread = Math.max(...jitters) - Math.min(...jitters);
        check(spread >= (hi - lo) * 0.1, `jitter varies: std dev ${Math.round(stdDev(jitters))}ms, spread ${spread}ms over ${jitters.length} calls`);
    }
    note(`jitter: ${jitters.join(', ')} ms`);
    note(`end-to-end: ${results.map((r) => r.ms).join(', ')} ms (std dev ${Math.round(stdDev(results.map((r) => r.ms)))}ms)`);
}

async function checkTokenBucket(c, endpoints) {
    section(`pacing: token bucket under ${endpoints.length} concurrent upstream calls`);
    const before = (await c.json('/metrics')).pacing;
    const t0 = Date.now();
    const results = await Promise.all(endpoints.map((e) => c.api(e, '&fresh=1')));
    const tookMs = Date.now() - t0;
    const after = (await c.json('/metrics')).pacing;
    const starts = after.recent.filter((e) => e.n > before.calls).map((e) => e.t).sort((a, b) => a - b);
    const gaps = starts.slice(1).map((t, i) => t - starts[i]);
    const floor = after.minIntervalMs;
    const statuses = results.map((r) => r.status);
    check(statuses.every((s) => s === 200), `all ${endpoints.length} calls answered 200 in ${tookMs}ms${statuses.every((s) => s === 200) ? '' : ` (${statuses.join(',')})`}`);
    check(starts.length >= endpoints.length, `${starts.length} upstream starts recorded`);
    if (gaps.length) check(gaps.every((g) => g >= floor - 0.01), `every gap between upstream starts >= ${floor}ms (smallest ${Math.min(...gaps).toFixed(1)}ms)`);
}

// ---------------------------------------------------------------------------
// Live: against the running proxy
// ---------------------------------------------------------------------------

async function runLive() {
    const base = process.env.PROXY || `http://127.0.0.1:${process.env.PORT || 8080}`;
    const c = client(base, process.env.PROXY_TOKEN ? { 'X-Proxy-Token': process.env.PROXY_TOKEN } : {});
    console.log(`Waiting for ${base} to finish warmup...`);
    const health = await waitForReady(c);
    if (!health) {
        console.error(`❌ proxy not reachable at ${base}. Start it with: node start.js`);
        process.exit(1);
    }
    if (!health.session || !health.target) {
        console.error(`❌ ${base}/health didn't return the expected JSON - is an older proxy.js still running on that port?`);
        process.exit(1);
    }
    console.log(`Target: sessions load ${health.target.homeUrl}, /api/fetch calls ${health.target.apiBase} + endpoint`);
    console.log(`Health: status=${health.status}, cookies=${health.session.cookiesLoaded}, cf_clearance=${health.session.cfClearance}, `
        + `circuit=${health.upstream?.circuit ?? '-'}, backoff=${health.upstream?.backoff?.state ?? '-'}, proxies=${health.proxies?.mode ?? '-'}, `
        + `warmupError=${health.session.warmupError ?? 'none'}`);

    const observed = await observedEndpoints(c);
    const cliCases = ARGS.filter((a) => a.startsWith('/'));
    const cases = cliCases.length ? cliCases : observed.slice(0, 3);
    if (!cliCases.length && cases.length) {
        console.log(`No endpoints given: checking ${cases.length} of the ${observed.length} JSON calls under ${health.target.apiBase} the site made during warmup`);
    }
    if (cases.length) {
        const before = failures;
        await checkEndpoints(c, cases);
        if (failures > before) await printObserved(c);
        const cached = cases.find((endpoint) => hasCacheRule(health, endpoint));
        if (cached) await checkCache(c, cached);
        else skip('cache check skipped: no cache rule covers these endpoints - set CACHE_SPORTS_PREFIX (deploy/README.md, "Changing target")');
    } else {
        check(false, `no endpoint to check: none given, and the site made no JSON calls under ${health.target.apiBase} during warmup - `
            + 'run node test.js --discover, then node test.js /api/<endpoint>');
        await printObserved(c);
    }
    await checkErrors(c);
    await checkLegacy(c, process.env.LEGACY_URL || health.target.homeUrl);
    await checkOperationalEndpoints(c);
    await checkSocketMessages(c);

    if (QUICK) {
        skip('pacing checks skipped (--quick)');
    } else if (!cases.length) {
        skip('pacing checks skipped: no endpoint to call');
    } else {
        await checkJitter(c, cases[0], 10);
        if (observed.length >= 5) await checkTokenBucket(c, observed.slice(0, 20));
        else skip(`token bucket check skipped: only ${observed.length} distinct API calls observed (need 5)`);
    }
    skip('not run against the live site (they need control over upstream): proxy benching and fallback, '
        + 'the 403/429 backoff sequence, cookies across a restart - run: node test.js --mock');
}

// ---------------------------------------------------------------------------
// Discover: candidate endpoints on the live target (prints, never fails)
// ---------------------------------------------------------------------------

async function runDiscoverLive() {
    console.log('Running scripts/discover.js against the live target (one page load, like a session warmup)...\n');
    const run = await runDiscover(ARGS.filter((a) => !['--discover', '--mock', '--quick'].includes(a)));
    if (run.code !== 0) console.log(`\nℹ scripts/discover.js stopped early (${run.error ?? `exit ${run.code}`}) - see its messages above`);
}

// ---------------------------------------------------------------------------
// Mock: a fake meribets.com, own proxy instances - no live network calls
// ---------------------------------------------------------------------------

async function mockBasicsAndPacing({ upstream, launch, direct, ports, homeUrl }) {
    console.log('\n===== mock: basics, operational endpoints, pacing =====');
    const proxy = launch('pacing', ports.instances[0], { ...direct, REQUEST_JITTER_MS: '100-600', REQUEST_MIN_INTERVAL_MS: '300' });
    const c = client(proxy.url);
    const health = await waitForReady(c);
    if (!check(Boolean(health), 'proxy warmed up against the fake meribets.com')) return proxy.kill();
    // How the run ends each proxy's Chrome with it (test/support/proxy-process.js): by the mark on its command line
    const browsers = process.platform === 'win32' ? null : chromeOf(ports.instances[0]);
    if (browsers) check(browsers.length === 1, `the test run finds the proxy's Chrome by its mark (${browsers.length} browser process)`);
    check(health.target?.homeUrl === homeUrl && health.target?.apiBase === direct.TARGET_ORIGIN,
        `/health target: sessions load ${health.target?.homeUrl}, API base ${health.target?.apiBase}`);
    check(health.feed?.state === 'off',
        `with the default settings the sports feed is off - it speaks pissbett1's socket protocol (FEED_SPORTS=50 turns it on): ${health.feed?.state}`);
    await checkEndpoints(c, MOCK_CASES);
    const seen = await observedEndpoints(c);
    check(PAGE_CALLS.every((e) => seen.includes(e)), `/api/observed lists the page's own API calls with their ?endpoint= (${seen.join(', ')})`);
    const results = await c.api(MOCK_RESULTS);
    const finished = results.body?.fixtures ?? [];
    check(results.status === 200 && finished.length === 20 && finished.every((f) => f.status === 'FINISHED' && Number.isInteger(f.homeScore) && Number.isInteger(f.awayScore)),
        `match results (status=FINISHED) come through as the API sent them: ${finished.length} fixtures with scores`);
    await checkCache(c, MOCK_CACHE_ENDPOINT);
    const otherQuery = MOCK_CACHE_ENDPOINT.replace('status=SCHEDULED', 'status=FINISHED');
    const first = await c.api(otherQuery);
    const again = await c.api(otherQuery);
    check(first.cache === 'MISS' && again.cache === 'HIT',
        `another query string (${otherQuery}) -> ${first.cache}, then ${again.cache}: the rule matches the path prefix, each query is cached on its own`);
    await checkErrors(c);
    await checkLegacy(c, homeUrl);
    await checkOperationalEndpoints(c);
    const cookie = await c.api('/api/plain/?cookie=1');
    check(cookie.status === 200 && upstream.withClearance('/api/plain/?cookie=1') === 1,
        "same-origin API calls carry the session's cookies (cf_clearance), like the site's own");
    await checkJitter(c, '/api/plain/?jitter=1', 10);
    await checkTokenBucket(c, Array.from({ length: 20 }, (_, i) => `/api/plain/?n=${i}`));
    const hits = Array.from({ length: 20 }, (_, i) => upstream.hits(`/api/plain/?n=${i}`));
    check(hits.every((n) => n === 1), 'each of the 20 calls reached the mock API exactly once');
    proxy.kill();
}

async function mockSocketMessages({ upstream, launch, direct, ports, homeUrl }) {
    console.log("\n===== mock: the session page's WebSocket messages (/api/ws/messages), on a page that never goes network-idle =====");
    upstream.setPageMode('busy'); // like pissbett1's page: it keeps connections open...
    upstream.setChallenge(false); // ...and shows no challenge, so nothing else lets the page load finish early
    const staleSec = 3;
    const feedRequestsBefore = upstream.state.feedRequests;
    const proxy = launch('websocket', ports.instances[5], {
        // The page's own socket alone: the sports feed (mockSportsFeed) would bring data of its own every refresh.
        ...direct, REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0', WS_STALE_SEC: String(staleSec), WATCHDOG_INTERVAL_MS: '1000', FEED_SPORTS: 'off',
    });
    const c = client(proxy.url);
    if (!check(Boolean(await waitForReady(c)) && upstream.hits('/api/hold?n=0') > 0,
        'proxy warmed up although the page keeps 3 requests open (it never goes network-idle)')) return proxy.kill();
    const socketUrl = `${direct.TARGET_ORIGIN.replace(/^http/, 'ws')}${SOCKET_PATH}`;
    let first = null;
    for (const until = Date.now() + 15_000; Date.now() < until;) { // the socket opens once the page has loaded
        first = await c.get('/api/ws/messages');
        if (first.body?.messages?.some((m) => m.data?.events)) break;
        await sleep(300);
    }
    const msgs = first.body?.messages ?? [];
    check(first.status === 200 && msgs[0]?.seq === 1 && msgs[0]?.event === 'opened' && msgs[0]?.socket === socketUrl,
        `#1: ${msgs[0]?.socket} ${msgs[0]?.event}`);
    check(!JSON.stringify(first.body).includes('mock-secret'), "the socket's query string (with its token) is not passed on");
    const events = Object.keys(msgs.find((m) => m.data?.events)?.data?.events ?? {}).length;
    check(events === SOCKET_EVENTS, `the gzip-compressed match list (binary frame after flag byte 1) comes through as JSON: ${events} events`);
    check(msgs.some((m) => m.data?.action === 'hello') && msgs.some((m) => m.data?.wsUuid),
        'a binary frame with flag byte 0 and plain text frames come through as JSON too');

    const { sessionId, next } = first.body;
    await sleep(1000);
    const later = await c.get(`/api/ws/messages?since=${next}&session=${sessionId}`);
    const updates = later.body?.messages ?? [];
    check(later.status === 200 && !later.body.reset && !later.body.gap && updates.length >= 2 && updates[0].seq === next + 1
        && updates.every((m) => m.data?.action === 'update'), `since=${next}: ${updates.length} newer updates (#${updates[0]?.seq}-#${updates.at(-1)?.seq}), next ${later.body?.next}`);
    const reset = await c.get(`/api/ws/messages?since=${later.body?.next}&session=${sessionId + 1000}`);
    check(reset.body?.reset === true && reset.body.messages?.[0]?.seq === 1,
        `another session= -> reset: ${reset.body?.reset}, messages from #${reset.body?.messages?.[0]?.seq} again`);
    const one = await c.get('/api/ws/messages?limit=1');
    check(one.body?.messages?.length === 1 && one.body.next === 1 && one.body.more === true, `limit=1 -> 1 entry, next ${one.body?.next}, more: ${one.body?.more}`);
    const filtered = await c.get('/api/ws/messages?socket=no-such-socket');
    check(filtered.status === 200 && filtered.body.messages.length === 0 && filtered.body.next > 0,
        `socket=no-such-socket -> no entries, cursor moved on to ${filtered.body?.next}`);
    const bad = await Promise.all(['since=-1', 'limit=0', 'session=x'].map((q) => c.get(`/api/ws/messages?${q}`)));
    check(bad.every((r) => r.status === 400), `invalid since / limit / session -> ${bad.map((r) => r.status).join(', ')} (expected 400)`);
    const ws = (await c.json('/health')).session?.websocket;
    check(Boolean(ws?.open?.includes(socketUrl)) && ws.messages > 3 && upstream.state.socketConnections >= 1,
        `/health: socket open, ${ws?.messages} messages recorded, ${ws?.bufferMb} MB kept`);
    const legacy = await c.get(`/fetch?url=${encodeURIComponent(homeUrl)}`);
    check(legacy.status === 200 && legacy.ms < 30_000, `legacy /fetch of that page -> ${legacy.status} in ${legacy.ms}ms (no wait for network idle)`);

    section('the socket drops and the page does not reconnect');
    const oldId = (await c.json('/health')).session?.id;
    upstream.dropSockets();
    let rebuilt = null;
    let sawStale = false;
    for (const until = Date.now() + 45_000; Date.now() < until && !rebuilt;) {
        const h = await c.json('/health');
        sawStale ||= h.session?.websocket?.stale === true && h.status === 'degraded';
        if (h.session?.id && h.session.id !== oldId && h.session.websocket?.open?.length) rebuilt = h;
        else await sleep(500);
    }
    check(sawStale, `/health while no data comes: websocket.stale and status degraded`);
    check(Boolean(rebuilt) && new RegExp(`watchdog: no WebSocket data for \\d+s`).test(proxy.log()),
        `no socket data for ${staleSec}s -> session #${oldId} rebuilt as #${rebuilt?.session.id}, its socket open again`);
    const resumed = await c.get(`/api/ws/messages?session=${oldId}&since=${next}`);
    check(resumed.body?.reset === true && resumed.body.messages?.some((m) => m.data?.events),
        "readers asking with the old session get reset: true and the new session's full data");
    check(upstream.state.feedRequests === feedRequestsBefore && /\[feed\] off/.test(proxy.log()),
        'FEED_SPORTS=off: the proxy asked the site nothing on its own, and says so at startup');
    proxy.kill();
}

/** Folds messages the way Nahubet's reader does (adapters/pissbett.ts): the menu's names, and each list's latest snapshot by its action. */
function foldLikeNahubet(messages) {
    const lists = new Map();
    const teams = new Map();
    let leagues = new Map();
    for (const { data } of messages) {
        if (!data || typeof data !== 'object') continue;
        if (data.menu !== undefined && data.action === undefined) leagues = new Map((data.leagues ?? []).map((l) => [l.id, l.name]));
        if (!['subscribeToTopEvents', 'subscribeToSports', 'subscribeToUpcomingEvents'].includes(data.action)) continue;
        for (const t of data.teams ?? []) teams.set(t.id, t.name);
        const events = Array.isArray(data.events) ? data.events : [];
        if (events.some((e) => Array.isArray(e.markets))) lists.set(data.action, events); // else: leaving a page, not a snapshot
    }
    return { lists, teams, leagues };
}

async function mockSportsFeed({ upstream, launch, direct, ports }) {
    console.log('\n===== mock: the sports feed - every match in one snapshot, renewed on a socket of its own =====');
    upstream.setChallenge(false);
    const refreshSec = 5;
    // The feed is off by default (it speaks pissbett1's socket protocol); the fake site's socket speaks it, so turn it on.
    const proxy = launch('feed', ports.instances[6], {
        ...direct, FEED_SPORTS: '50', REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0', FEED_REFRESH_SEC: String(refreshSec), FEED_TIMEOUT_SEC: '3',
        FEED_STALE_MIN: '0.1', BLOCK_BACKOFF_STEPS_MS: '1500,3000', BLOCK_PAUSE_MS: '4000',
    });
    const c = client(proxy.url);
    if (!check(Boolean(await waitForReady(c)), 'proxy warmed up')) return proxy.kill();
    note(`refresh every ${refreshSec}s for the test (default 120s); stale after 2 refreshes + the timeout (default: 10 min)`);

    section('the first snapshot comes with the session');
    const first = await c.get('/api/ws/messages?limit=10000');
    const messages = first.body?.messages ?? [];
    const answers = messages.filter((m) => m.data?.action === 'subscribeToSports');
    const snapshot = answers.at(-1)?.data;
    check(first.status === 200 && snapshot?.events?.length === FEED_MATCHES,
        `the session's first read already holds the snapshot: ${snapshot?.events?.length} matches (the mock lists ${FEED_MATCHES} in 30 days, 5 more beyond)`);
    const asked = upstream.state.lastFeedRequest;
    const span = (asked?.payload?.to ?? 0) - (asked?.payload?.from ?? 0);
    check(asked?.action === 'subscribeToSports' && JSON.stringify(asked.payload.sports) === JSON.stringify([{ id: 50, type: 1, codes: ['1x2', 'OU', 'BTS', 'AH', 'DC'] }])
        && span === 30 * 86_400 && Math.abs(asked.payload.from - Date.now() / 1000) < 120 && asked.requestId === snapshot?.requestId,
    `asked as the site's today page does, from now to 30 days ahead: ${JSON.stringify(asked?.payload?.sports)}, ${span / 86_400} days`);
    const folded = foldLikeNahubet(messages);
    const list = folded.lists.get('subscribeToSports') ?? [];
    check(list.length === FEED_MATCHES && list.every((e) => folded.leagues.has(e.league.id) && folded.teams.has(e.team1.id) && folded.teams.has(e.team2.id)),
        `folded as Nahubet's reader does: ${list.length} matches, every league and team named (${new Set(list.map((e) => e.league.id)).size} leagues)`);
    let feedSocket = '';
    for (const until = Date.now() + 5_000; Date.now() < until && !/opened.*opened.*closed/.test(feedSocket);) {
        feedSocket = ((await c.get('/api/ws/messages?limit=10000')).body?.messages ?? []).filter((m) => m.event).map((m) => m.event).join(',');
        if (!/opened.*opened.*closed/.test(feedSocket)) await sleep(250);
    }
    check(/opened.*opened.*closed/.test(feedSocket) && !JSON.stringify(first.body).includes('mock-secret'),
        `the feed's socket opened next to the page's and closed once answered (${feedSocket}); its token is not passed on`);
    let health = await c.json('/health');
    check(health.status === 'ready' && health.feed?.state === 'ok' && health.feed.last?.matches === FEED_MATCHES && health.feed.last?.leagues === FEED_LEAGUES
        && health.feed.pageSpeaksIt === true, `/health feed: ${health.feed?.state}, ${health.feed?.last?.matches} matches in ${health.feed?.last?.leagues} leagues, status ${health.status}`);

    section('renewed on a new socket every refresh');
    const connectionsBefore = upstream.state.socketConnections;
    const requestsBefore = upstream.state.feedRequests;
    await sleep((refreshSec + 2) * 1000);
    const later = await c.get(`/api/ws/messages?since=${first.body.next}&session=${first.body.sessionId}&limit=10000`);
    const renewed = (later.body?.messages ?? []).filter((m) => m.data?.action === 'subscribeToSports').at(-1)?.data;
    check(!later.body?.reset && renewed?.events?.length === FEED_MATCHES && renewed.serverSentAt > snapshot.serverSentAt,
        `a newer snapshot came: ${renewed?.events?.length} matches, sent ${renewed ? renewed.serverSentAt - snapshot.serverSentAt : '-'}ms after the first`);
    check(upstream.state.feedRequests > requestsBefore && upstream.state.socketConnections - connectionsBefore === upstream.state.feedRequests - requestsBefore,
        `each request on a socket of its own (${upstream.state.feedRequests - requestsBefore} requests, ${upstream.state.socketConnections - connectionsBefore} new sockets)`);

    section('the site stops answering: retried, then degraded; answering again: ready');
    upstream.setFeedMode('silent');
    let failing = null;
    for (const until = Date.now() + 15_000; Date.now() < until && !failing;) {
        const h = await c.json('/health');
        if (h.feed?.state === 'retrying' && /no answer within 3s/.test(h.feed.lastError?.message ?? '')) failing = h;
        else await sleep(500);
    }
    check(Boolean(failing) && failing.status === 'ready' && /\[feed\] #\d+ refresh: no snapshot \(no answer within 3s\)/.test(proxy.log()),
        `a missed answer is retried, and status stays ready for now (${failing?.status}, last error "${failing?.feed?.lastError?.message}")`);
    let stale = null;
    for (const until = Date.now() + 30_000; Date.now() < until && !stale;) {
        const h = await c.json('/health');
        if (h.status === 'degraded' && h.feed?.state === 'stale') stale = h;
        else await sleep(500);
    }
    check(Boolean(stale), `no snapshot for ${stale?.feed?.staleAfterSec ?? '?'}s -> status ${stale?.status}, feed ${stale?.feed?.state}`);
    upstream.setFeedMode('ok');
    let back = null;
    for (const until = Date.now() + 20_000; Date.now() < until && !back;) {
        const h = await c.json('/health');
        if (h.status === 'ready' && h.feed?.state === 'ok') back = h;
        else await sleep(500);
    }
    check(Boolean(back), `answering again -> status ${back?.status}, feed ${back?.feed?.state} (${back?.feed?.last?.matches} matches)`);

    section('an answer without matches is not a snapshot');
    upstream.setFeedMode('empty');
    let empty = null;
    for (const until = Date.now() + 15_000; Date.now() < until && !empty;) {
        const h = await c.json('/health');
        if (/no matches/.test(h.feed?.lastError?.message ?? '') && h.feed.failuresInARow > 0) empty = h;
        else await sleep(500);
    }
    check(Boolean(empty), `an empty answer counts as a failed refresh (${empty?.feed?.lastError?.message})`);
    upstream.setFeedMode('ok');

    section("the site refuses the socket's handshake (403): every upstream call backs off");
    for (const until = Date.now() + 15_000; Date.now() < until && (await c.json('/health')).feed?.state !== 'ok';) await sleep(500);
    upstream.setRefuseSockets(true);
    let refused = null;
    for (const until = Date.now() + 15_000; Date.now() < until && !refused;) {
        const h = await c.json('/health');
        if (/WebSocket/.test(h.upstream?.backoff?.lastBlock?.detail ?? '')) refused = h;
        else await sleep(300);
    }
    check(Boolean(refused) && refused.upstream.backoff.lastBlock.status === 403,
        `the refused handshake closed the 403/429 gate (${refused?.upstream?.backoff?.lastBlock?.status}, "${refused?.upstream?.backoff?.lastBlock?.detail}")`);
    upstream.setRefuseSockets(false);
    let recovered = null;
    for (const until = Date.now() + 25_000; Date.now() < until && !recovered;) {
        const h = await c.json('/health');
        if (h.upstream?.backoff?.state === 'open' && h.feed?.state === 'ok' && h.feed.lastOkSecAgo < refreshSec) recovered = h;
        else await sleep(500);
    }
    check(Boolean(recovered), `after the backoff the feed answers again (${recovered?.feed?.state}, backoff ${recovered?.upstream?.backoff?.state})`);

    section("a page whose socket sends no menu (the site's protocol changed): said in /health, then degraded - never silent");
    upstream.setSocketMenu(false);
    const rebuilt = await c.post('/session/refresh');
    health = await c.json('/health');
    // (The old session may still take a snapshot during the new page's wait for its menu, so the log is the witness.)
    check(rebuilt.status === 200 && health.feed?.pageSpeaksIt === false && /\[feed\] #\d+: the page's socket sent no menu within 10s/.test(proxy.log()),
        `the session is rebuilt all the same; the log and feed.pageSpeaksIt (${health.feed?.pageSpeaksIt}) say why the feed cannot ask`);
    let silent = null;
    for (const until = Date.now() + 30_000; Date.now() < until && !silent;) {
        const h = await c.json('/health');
        if (h.status === 'degraded' && h.feed?.state === 'stale') silent = h;
        else await sleep(500);
    }
    check(Boolean(silent), `no menu and so no snapshot -> status ${silent?.status}, feed ${silent?.feed?.state}`);
    upstream.setSocketMenu(true);
    await c.post('/session/refresh');
    health = await c.json('/health');
    check(health.status === 'ready' && health.feed?.state === 'ok' && health.feed.pageSpeaksIt === true,
        `the menu back: the next session takes its snapshot before it goes live (status ${health.status}, feed ${health.feed?.state})`);
    health = await c.json('/metrics');
    check(health.feed?.snapshots >= 3 && health.feed.failed >= 2, `/metrics feed: ${health.feed?.snapshots} snapshots, ${health.feed?.failed} failed refreshes`);
    proxy.kill();
}

async function mockCrossOriginApi({ upstream, launch, direct, ports }) {
    console.log('\n===== mock: API on another origin, TARGET_API_BASE with a path =====');
    const apiBase = `http://127.0.0.1:${ports.api}/api`;
    const proxy = launch('cross-origin', ports.instances[4], {
        ...direct, TARGET_API_BASE: apiBase, CACHE_SPORTS_PREFIX: '/mock/matches', REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0',
    });
    const c = client(proxy.url);
    if (!check(Boolean(await waitForReady(c)), 'proxy warmed up (site and API on different origins)')) return proxy.kill();
    const endpoint = '/mock/matches?status=FINISHED&limit=5&date=2026-12-09&sportSlug=football';
    const before = upstream.state.apiPortRequests;
    const r = await c.api(endpoint);
    check(r.status === 200 && r.body?.fixtures?.length === 5 && upstream.hits(`/api${endpoint}`) === 1
        && upstream.state.apiPortRequests === before + 1, `?endpoint=${endpoint} -> ${r.status}, answered by ${apiBase}/mock/matches`);
    check(proxy.log().includes(`[api] /api${endpoint} -> 200 (MISS, credentials: omit)`), 'the cross-origin call went without cookies (credentials: omit)');
    const again = await c.api(endpoint);
    check(again.status === 200 && again.cache === 'HIT', `CACHE_SPORTS_PREFIX=/mock/matches is matched below TARGET_API_BASE -> ${again.cache}`);
    const escape = await c.api('/../plain/');
    check(escape.status === 400, `?endpoint=/../plain/ (out of ${apiBase}) -> ${escape.status} (expected 400)`);
    proxy.kill();
}

async function mockUpcomingMatches({ upstream, launch, direct, ports }) {
    console.log("\n===== mock: upcoming matches from meribets' pre-match lists, football's and the rest (GET /api/matches) =====");
    const apiBase = `http://127.0.0.1:${ports.site}${MERIBETS_API_PATH}`;
    const proxy = launch('matches', ports.instances[7], {
        // The results refresher off: these checks see the lists asked for by /api/matches first, and results.js reading them
        // from the page's own answers (mockResultsRefresher checks the refresher). Every sport (football only:
        // mockFootballOnly).
        ...direct, TARGET_API_BASE: apiBase, SPORTS: 'all', MATCHES_ENABLED: 'on', RESULTS_ENABLED: 'on', RESULTS_REFRESH_MINUTES: '0',
        REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0',
    });
    const c = client(proxy.url);
    if (!check(Boolean(await waitForReady(c)), 'proxy warmed up (MATCHES_ENABLED=on, TARGET_API_BASE at the mock meribets API)')) return proxy.kill();
    const footballKey = `${MERIBETS_API_PATH}/pc/AD009/${MERIBETS_FOOTBALL}`;
    const restKey = `${MERIBETS_API_PATH}/pc/AD009/0`;
    const namesKey = `${MERIBETS_API_PATH}/pc/AD017/1`;
    const total = MERIBETS_FOOTBALL_MATCHES + MERIBETS_OTHER_MATCHES;

    section("every upcoming match, by kickoff, with sport names - football from its own list, as the site's pages ask");
    const all = await c.get('/api/matches');
    const kickoffs = (all.body?.matches ?? []).map((m) => Date.parse(m.kickoff));
    check(all.status === 200 && all.body?.total === total && all.body.matches.length === total && all.cache === 'MISS',
        `/api/matches -> ${all.status}, ${all.body?.total} matches (expected ${total}: no outright, no started match), X-Cache ${all.cache}`);
    check(kickoffs.every((k, i) => i === 0 || k >= kickoffs[i - 1]), 'sorted by kickoff');
    const first = all.body?.matches?.[0];
    check(first?.home === `Home ${total - 1}` && first.sport === 'Volleyball' && first.league === 'League 1421' && typeof first.id === 'number',
        `first match: ${JSON.stringify(first)}`);
    check(JSON.stringify(all.body?.sports) === JSON.stringify([
        { id: MERIBETS_FOOTBALL, name: 'Football', matches: MERIBETS_FOOTBALL_MATCHES }, { id: 154830, name: 'Volleyball', matches: MERIBETS_OTHER_MATCHES },
    ]), `sports: ${JSON.stringify(all.body?.sports)}`);
    check(upstream.hits(footballKey) === 1 && upstream.hits(restKey) === 1 && upstream.hits(namesKey) === 1,
        `the site was asked once for each list and once for sport names (football ${upstream.hits(footballKey)}, `
        + `the rest ${upstream.hits(restKey)}, names ${upstream.hits(namesKey)})`);
    check(typeof all.body?.updatedAt === 'string' && Math.abs(Date.now() - Date.parse(all.body.updatedAt)) < 60_000, `updatedAt ${all.body?.updatedAt}`);
    let known = 0;
    for (const giveUpAt = Date.now() + 10_000; Date.now() < giveUpAt; await sleep(250)) {
        known = (await c.json('/health')).results?.knownEvents ?? 0;
        if (known >= total + 1) break;
    }
    check(known === total + 1, `results.js learned the names from the same lists: ${known} events known (expected ${total + 1}: the started match too, no outright)`);

    section('filters and paging come from the cached lists');
    const football = await c.get(`/api/matches?sport=${MERIBETS_FOOTBALL}&limit=5`);
    check(football.status === 200 && football.cache === 'HIT' && football.body?.total === MERIBETS_FOOTBALL_MATCHES && football.body.more === true
        && football.body.matches.length === 5 && football.body.matches.every((m) => m.sportId === MERIBETS_FOOTBALL),
    `?sport=${MERIBETS_FOOTBALL}&limit=5 -> ${football.status}, ${football.body?.matches?.length} of ${football.body?.total}, more=${football.body?.more}, X-Cache ${football.cache}`);
    const from = new Date(Date.now() + 9.5 * 3_600_000).toISOString();
    const to = new Date(Date.now() + 20.5 * 3_600_000).toISOString();
    const windowed = await c.get(`/api/matches?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
    check(windowed.status === 200 && windowed.body?.total === 11, `?from=+9.5h&to=+20.5h -> ${windowed.body?.total} matches (expected 11, kicking off 10-20 h ahead)`);
    const viaFetch = await c.api('/pc/AD009/0');
    check(viaFetch.status === 200 && viaFetch.cache === 'HIT' && upstream.hits(restKey) === 1,
        `/api/fetch?endpoint=/pc/AD009/0 shares the cache rule -> X-Cache ${viaFetch.cache}, list asked for ${upstream.hits(restKey)} time(s)`);
    for (const bad of ['?sport=football', '?limit=0', '?from=yesterday', '?from=1797091200']) {
        const r = await c.get(`/api/matches${bad}`);
        check(r.status === 400, `/api/matches${bad} -> ${r.status} (expected 400)`);
    }

    section('football\'s list answered with no list (as while the site offers no football): the other sports still come');
    upstream.setMeribetsFootball(false);
    const without = await c.get('/api/matches?fresh=1');
    check(without.status === 200 && without.body?.total === MERIBETS_OTHER_MATCHES
        && JSON.stringify(without.body.sports?.map((s) => s.id)) === JSON.stringify([154830]),
    `/api/matches?fresh=1 -> ${without.status}, ${without.body?.total} matches (expected ${MERIBETS_OTHER_MATCHES}), sports ${JSON.stringify(without.body?.sports?.map((s) => s.id))}`);
    upstream.setMeribetsFootball(true);
    const back = await c.get('/api/matches?fresh=1');
    check(back.status === 200 && back.body?.total === total, `football offered again -> ${back.body?.total} matches (expected ${total})`);
    proxy.kill();
}

async function mockLeagues({ upstream, launch, direct, ports }) {
    console.log("\n===== mock: leagues and every upcoming match with country, league and team names (GET /api/leagues, /api/matches) =====");
    const apiBase = `http://127.0.0.1:${ports.site}${MERIBETS_API_PATH}`;
    const proxy = launch('leagues', ports.instances[9], {
        ...direct, TARGET_API_BASE: apiBase, SPORTS: 'all', MATCHES_ENABLED: 'on', RESULTS_ENABLED: 'off', REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0',
    });
    const c = client(proxy.url);
    if (!check(Boolean(await waitForReady(c)), 'proxy warmed up (MATCHES_ENABLED=on, TARGET_API_BASE at the mock meribets API)')) return proxy.kill();
    const nameLists = ['/pc/AD017/1', '/pc/AD018/1', '/pc/AD019/1', '/pc/AD020/1', '/pc/AD023', '/pc/AD024'];
    // Counted from now: the mock's counters are shared by every scenario of a run.
    const before = Object.fromEntries(nameLists.map((p) => [p, upstream.hits(`${MERIBETS_API_PATH}${p}`)]));
    const hits = (endpoint) => upstream.hits(`${MERIBETS_API_PATH}${endpoint}`) - before[endpoint];
    const total = MERIBETS_FOOTBALL_MATCHES + MERIBETS_OTHER_MATCHES;
    const row = (l) => `${l.id} ${l.name} (${l.sport ?? '-'}, ${l.country ?? '-'}) ${l.matches}`;

    section('leagues with upcoming matches: counts, by sport, then country, then name; the site\'s league and country names');
    const leagues = await c.get('/api/leagues');
    const expected = [
        '564 EFL Cup (Football, England) 7', '565 League 565 (Football, England) 7', '566 League 566 (Football, England) 6',
        '1421 League 1421 (Volleyball, Austria) 10',
    ];
    check(leagues.status === 200 && leagues.body?.total === 4 && JSON.stringify(leagues.body.leagues.map(row)) === JSON.stringify(expected),
        `/api/leagues -> ${leagues.status}, ${leagues.body?.total} leagues: ${JSON.stringify(leagues.body?.leagues?.map(row))}`);
    const efl = leagues.body?.leagues?.[0];
    check(efl?.sportId === MERIBETS_FOOTBALL && efl.countryId === 97257 && typeof efl.nextKickoff === 'string'
        && leagues.body.leagues.reduce((n, l) => n + l.matches, 0) === total,
    `counts add up to every upcoming match (${leagues.body?.leagues?.reduce((n, l) => n + l.matches, 0)} of ${total}: no outright, no started match); next kickoff ${efl?.nextKickoff}`);
    check(Boolean(leagues.cache) && typeof leagues.body?.updatedAt === 'string', `X-Cache ${leagues.cache}, updatedAt ${leagues.body?.updatedAt}`);
    check(nameLists.every((p) => hits(p) === 1), `each name list asked for once: ${nameLists.map((p) => `${p} ${hits(p)}`).join(', ')}`);

    section('filters, and all=1: every league of the site\'s catalogue');
    const ids = async (query) => (await c.json(`/api/leagues${query}`)).leagues?.map((l) => l.id);
    check(JSON.stringify(await ids('?sport=154830')) === '[1421]', '?sport=154830 -> volleyball\'s league only');
    check(JSON.stringify(await ids('?country=97257')) === '[564,565,566]', '?country=97257 -> England\'s three');
    check(JSON.stringify(await ids(`?sport=${MERIBETS_FOOTBALL}&country=9722`)) === '[]', `?sport=${MERIBETS_FOOTBALL}&country=9722 -> none`);
    const all = await c.get('/api/leagues?all=1');
    const laLiga = all.body?.leagues?.at(-1);
    check(all.status === 200 && all.body?.total === 5 && JSON.stringify(all.body.leagues.map((l) => l.id)) === '[564,565,566,1421,545]'
        && laLiga?.name === 'La Liga' && laLiga.matches === 0 && laLiga.sport === null && laLiga.country === null && laLiga.nextKickoff === null,
    `?all=1 -> ${all.body?.total} leagues (a catalogue league listed twice comes once), the one without matches last: ${laLiga && row(laLiga)}`);
    check(JSON.stringify(await ids(`?all=1&sport=${MERIBETS_FOOTBALL}`)) === '[564,565,566]', '?all=1 with a sport: no league of unknown sport');
    check(nameLists.every((p) => hits(p) === 1), 'the name lists came from the cache since');
    for (const bad of ['?sport=football', '?country=0', '?all=yes']) {
        const r = await c.get(`/api/leagues${bad}`);
        check(r.status === 400, `/api/leagues${bad} -> ${r.status} (expected 400)`);
    }

    section('every upcoming match by default, with its country and the site\'s league and team names');
    const matches = await c.get('/api/matches');
    const m0 = matches.body?.matches?.find((m) => m.id === 31_000_000);
    check(matches.status === 200 && matches.body?.total === total && matches.body.matches.length === total && matches.body.more === false,
        `/api/matches -> ${matches.status}, ${matches.body?.matches?.length} of ${matches.body?.total} matches, no limit asked`);
    check(matches.body?.matches?.every((m) => m.country === (m.sportId === MERIBETS_FOOTBALL ? 'England' : 'Austria')),
        `every match has its country (${[...new Set(matches.body?.matches?.map((m) => m.country))].join(', ')})`);
    check(m0?.league === 'EFL Cup' && m0.home === 'Arsenal' && m0.away === 'Chelsea' && m0.homeId === MERIBETS_TEAM && m0.awayId === MERIBETS_TEAM + 1
        && m0.country === 'England' && m0.sport === 'Football',
    `display names: ${m0?.home} (${m0?.homeId}) v ${m0?.away} (${m0?.awayId}), ${m0?.league}, ${m0?.country}`);
    const m5 = matches.body?.matches?.find((m) => m.id === 31_000_005);
    check(m5?.home === 'Home 5' && m5.league === 'League 566', `teams and leagues without a display name keep the list's own: ${m5?.home}, ${m5?.league}`);
    const capped = await c.get('/api/matches?limit=10000');
    const over = await c.get('/api/matches?limit=10001');
    check(capped.status === 200 && capped.body?.matches?.length === total && over.status === 400,
        `?limit=10000 -> ${capped.status}, ?limit=10001 -> ${over.status} (expected 400)`);
    const off = launch('leagues-off', ports.instances[10], { ...direct, TARGET_API_BASE: apiBase, MATCHES_ENABLED: 'off', RESULTS_ENABLED: 'off' });
    const offClient = client(off.url);
    let offAnswer = null;
    for (const giveUpAt = Date.now() + 15_000; Date.now() < giveUpAt && !offAnswer; await sleep(250)) offAnswer = await offClient.get('/api/leagues').catch(() => null);
    check(offAnswer?.status === 404, `MATCHES_ENABLED=off -> /api/leagues ${offAnswer?.status} (expected 404)`);
    off.kill();
    await off.exited;
    proxy.kill();
}

async function mockResultsRefresher({ upstream, launch, direct, ports }) {
    console.log('\n===== mock: the results refresher reads every match list, so results get their names (GET /api/results) =====');
    const apiBase = `http://127.0.0.1:${ports.site}${MERIBETS_API_PATH}`;
    // Counted from before the start: the mock's counters are shared by every scenario of a run.
    const counted = [`/pc/AD009/${MERIBETS_FOOTBALL}`, '/pc/AD009/0', '/pc/AD020/1', '/pc/AD023'];
    const before = Object.fromEntries(counted.map((p) => [p, upstream.hits(`${MERIBETS_API_PATH}${p}`)]));
    const formsBefore = upstream.state.forms.length;
    // Matches and odds off: nothing but the refresher asks for the lists. Every 3 s (±20%) instead of every 5 minutes.
    const proxy = launch('results-refresher', ports.instances[10], {
        ...direct, TARGET_API_BASE: apiBase, SPORTS: 'all', MATCHES_ENABLED: 'off', ODDS_ENABLED: 'off', RESULTS_ENABLED: 'on', RESULTS_REFRESH_MINUTES: '0.05',
        RESULTS_LIVE_SECONDS: '0', // the live poller (mockResultsSafetyNet) off: the refresher reads the live list
        REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0',
    });
    const c = client(proxy.url);
    if (!check(Boolean(await waitForReady(c)), 'proxy warmed up (RESULTS_ENABLED=on, RESULTS_REFRESH_MINUTES=0.05)')) return proxy.kill();
    const hits = (endpoint) => upstream.hits(`${MERIBETS_API_PATH}${endpoint}`) - before[endpoint];
    const total = MERIBETS_FOOTBALL_MATCHES + MERIBETS_OTHER_MATCHES;
    const waitFor = async (what, ms = 20_000) => {
        let last;
        for (const giveUpAt = Date.now() + ms; Date.now() < giveUpAt; await sleep(250)) {
            last = await c.json('/health');
            if (what(last)) break;
        }
        return last;
    };

    section('its first run, once the session page is up: the pre-match lists, the live list (POSTed) and the names');
    let health = await waitFor((h) => h.results?.refresher?.runs >= 1);
    const first = health.results?.refresher;
    check(first?.runs >= 1 && first.lists === 3 && first.lastError === null && first.everyMin === 0.05,
        `/health results.refresher: ${first?.runs} run(s), ${first?.lists} lists read, every ${first?.everyMin} min, last error ${JSON.stringify(first?.lastError)}`);
    check(health.results?.knownEvents === total + 2,
        `results.js knows ${health.results?.knownEvents} events (expected ${total + 2}: every upcoming match, the started one and the live one)`);
    check(hits(`/pc/AD009/${MERIBETS_FOOTBALL}`) >= 1 && hits('/pc/AD009/0') >= 1 && upstream.state.forms.slice(formsBefore).some((f) => f.path === '/lc/AD009' && f.form === '')
        && hits('/pc/AD020/1') === 1 && hits('/pc/AD023') === 1, 'asked for both pre-match lists, the live list (empty form, answered encrypted) and the name lists');
    const matchesOff = await c.get('/api/matches');
    check(matchesOff.status === 404, `with MATCHES_ENABLED=off too (/api/matches -> ${matchesOff.status})`);

    section('a match that ends gets its country, league and team names as the site shows them');
    const finished = (id, score, detail) => ({ AA: id, AB: score, AD: detail, AE: '90', AF: 'FT', AH: false, AI: 3 });
    upstream.sendSocketText(`${JSON.stringify({
        type: 1, target: 'ReceiveEventUpdates', arguments: [[finished(31_000_000, '2:1', '2:1 (1H 1:0, 2H 1:1)'), finished(MERIBETS_LIVE_MATCH, '0:0', '0:0')], false],
    })}\x1e`);
    let page;
    for (const giveUpAt = Date.now() + 10_000; Date.now() < giveUpAt; await sleep(250)) {
        page = await c.json('/api/results');
        if (page.results?.length >= 2) break;
    }
    const r0 = page?.results?.find((r) => r.id === 31_000_000);
    const live = page?.results?.find((r) => r.id === MERIBETS_LIVE_MATCH);
    check(r0?.home === 'Arsenal' && r0.away === 'Chelsea' && r0.homeId === MERIBETS_TEAM && r0.league === 'EFL Cup' && r0.country === 'England'
        && r0.sport === 'Football' && r0.score === '2:1' && r0.periods?.['2H'] === '1:1',
    `/api/results: ${r0?.home} v ${r0?.away} ${r0?.score}, ${r0?.league}, ${r0?.country}, ${r0?.sport}`);
    check(live?.home === 'Live Home' && live.away === 'Live Away' && live.country === 'England' && live.league === 'EFL Cup',
        `a match only the live list had: ${live?.home} v ${live?.away}, ${live?.league}, ${live?.country}`);

    section('later runs: jittered, one at a time, through the cache');
    const listsAsked = hits('/pc/AD009/0');
    health = await waitFor((h) => h.results?.refresher?.runs >= first.runs + 2, 15_000);
    const later = health.results?.refresher;
    check(later?.runs >= first.runs + 2 && Date.parse(health.results.lastListAt) > Date.parse(first.lastRunAt) - 1000 && later.running === false,
        `${later?.runs} runs so far, lists last taken in at ${health.results?.lastListAt}`);
    check(hits('/pc/AD009/0') <= listsAsked + 1, `the lists came mostly from the cache (kept a minute): asked ${hits('/pc/AD009/0')} time(s) in all`);
    check(hits('/pc/AD020/1') === 1, `the team names (kept an hour) were asked for once (${hits('/pc/AD020/1')})`);
    check(/\[results\] the site's match and name lists are read every 0\.05 min/.test(proxy.log()), 'the startup log names the refresher');
    check(!/could not read \/lc\/AD009/.test(proxy.log()), "the page's own copy of the encrypted live list was left to the refresher, without a warning");
    proxy.kill();
}

async function mockOdds({ upstream, launch, direct, ports }) {
    console.log("\n===== mock: odds from meribets' encrypted price calls (GET /api/odds, /api/odds/<id>, /api/matches?odds=1) =====");
    const apiBase = `http://127.0.0.1:${ports.site}${MERIBETS_API_PATH}`;
    const proxy = launch('odds', ports.instances[8], {
        ...direct, TARGET_API_BASE: apiBase, SPORTS: 'all', MATCHES_ENABLED: 'on', ODDS_ENABLED: 'on', RESULTS_ENABLED: 'off',
        REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0',
    });
    const c = client(proxy.url);
    if (!check(Boolean(await waitForReady(c)), 'proxy warmed up (ODDS_ENABLED=on, TARGET_API_BASE at the mock meribets API)')) return proxy.kill();
    const hits = (endpoint) => upstream.hits(`${MERIBETS_API_PATH}${endpoint}`);
    const forms = (endpoint) => upstream.state.forms.filter((f) => f.path === endpoint).map((f) => f.form);
    const names = (market) => market?.lines?.flatMap((l) => l.selections.map((s) => `${s.name} ${s.price}`)).join(', ');

    section('main odds of upcoming matches: POSTed encrypted, at most ten matches a call');
    const ids = Array.from({ length: 12 }, (_, i) => 31_000_000 + i);
    const r = await c.get(`/api/odds?ids=${[...ids, 99].join(',')}`);
    check(r.status === 200 && r.body?.matches?.length === 12 && JSON.stringify(r.body.missing) === '[99]' && r.cache === 'MISS',
        `/api/odds?ids=<12 matches>,99 -> ${r.status}, ${r.body?.matches?.length} matches with prices, missing ${JSON.stringify(r.body?.missing)}, X-Cache ${r.cache}`);
    const sizes = forms('/pc/AD028').map((f) => f.split('&').length).sort((a, b) => b - a);
    check(hits('/pc/AD028') === 2 && JSON.stringify(sizes) === JSON.stringify([MERIBETS_ODDS_BATCH, 3]) && upstream.state.badForms === 0,
        `two POSTs whose forms the site's key opens: ${JSON.stringify(sizes)} matches each (bad forms: ${upstream.state.badForms})`);
    check(hits('/dc/font/circlesvg') === 1 && hits('/pc/AD021/1') === 1, `the key and the market names were asked for once each (${hits('/dc/font/circlesvg')}, ${hits('/pc/AD021/1')})`);
    const m0 = r.body?.matches?.find((m) => m.id === 31_000_000);
    check(m0?.home === 'Home 0' && m0.away === 'Away 0' && m0.sportId === MERIBETS_FOOTBALL && typeof m0.kickoff === 'string'
        && JSON.stringify(m0.markets.map((m) => m.name)) === '["Match Result","Total Goals"]',
    `a match: ${m0?.home} v ${m0?.away}, markets ${JSON.stringify(m0?.markets?.map((m) => m.name))}`);
    check(names(m0?.markets?.[0]) === 'W1 2.25, Draw 3.4, W2 4.45' && names(m0?.markets?.[1]) === 'Over (2.5) 1.85, Under (2.5) 1.95'
        && m0.markets[1].lines.length === 1 && m0.markets[1].lines[0].main === true && m0.markets[1].lines[0].line === 2.5,
    `main lines only: ${names(m0?.markets?.[0])} | ${names(m0?.markets?.[1])}`);
    const again = await c.get(`/api/odds?ids=${[...ids, 99].reverse().join(',')}`);
    check(again.status === 200 && again.cache === 'HIT' && hits('/pc/AD028') === 2, `the same matches in another order -> X-Cache ${again.cache}, still ${hits('/pc/AD028')} POSTs`);
    const allLines = await c.get('/api/odds?ids=31000000&lines=all');
    const totals = allLines.body?.matches?.[0]?.markets?.find((m) => m.id === 9715500);
    check(allLines.status === 200 && JSON.stringify(totals?.lines?.map((l) => [l.line, l.main])) === '[[1.5,false],[2.5,true],[3.5,false]]',
        `lines=all -> total goals ${JSON.stringify(totals?.lines?.map((l) => [l.line, l.main]))}`);

    section('every market of one match: upcoming by POST /pc/AD029 (answered encrypted), live by GET /lc/AD029/<id>');
    const one = await c.get('/api/odds/31000003');
    const handicap = one.body?.markets?.find((m) => m.name === 'Asian Handicap');
    check(one.status === 200 && one.body.live === false && one.body.match?.home === 'Home 3' && one.body.markets.length === 4
        && names(handicap) === 'Home 3 (0.75) 1.74, Away 3 (-0.75) 1.96' && forms('/pc/AD029').includes('0=31000003'),
    `/api/odds/31000003 -> ${one.status}, live ${one.body?.live}, ${one.body?.markets?.length} markets (decrypted), Asian handicap: ${names(handicap)}`);
    const live = await c.get(`/api/odds/${MERIBETS_LIVE_MATCH}`);
    check(live.status === 200 && live.body.live === true && live.body.match?.home === 'Live Home' && live.body.markets?.[0]?.id === 9725498
        && hits(`/lc/AD029/${MERIBETS_LIVE_MATCH}`) === 1 && JSON.stringify(forms('/lc/AD009')) === '[""]',
    `/api/odds/${MERIBETS_LIVE_MATCH} -> ${live.status}, live ${live.body?.live}, ${live.body?.match?.home} v ${live.body?.match?.away}, markets `
        + `${JSON.stringify(live.body?.markets?.map((m) => m.id))}, found in the live list (asked for with an empty form, as the site asks)`);
    const started = await c.get('/api/odds/31999999');
    check(started.status === 200 && started.body.live === true && started.body.markets.length === 0,
        `a started match in the pre-match list goes to the live call -> live ${started.body?.live}, ${started.body?.markets?.length} markets`);
    const unknown = await c.get('/api/odds/123');
    check(unknown.status === 404, `/api/odds/123 (in neither list) -> ${unknown.status} (expected 404)`);

    section("/api/matches?odds=1: a page of matches with their main odds");
    const page = await c.get(`/api/matches?sport=${MERIBETS_FOOTBALL}&odds=1&limit=5`);
    check(page.status === 200 && page.body?.matches?.length === 5 && page.body.matches.every((m) => m.markets?.length === 2)
        && typeof page.body.oddsUpdatedAt === 'string' && Boolean(page.oddsCache),
    `?sport=${MERIBETS_FOOTBALL}&odds=1&limit=5 -> ${page.status}, ${page.body?.matches?.length} matches, markets ${page.body?.matches?.map((m) => m.markets?.length).join(',')}, X-Odds-Cache ${page.oddsCache}`);
    const byDefault = await c.get(`/api/matches?sport=${MERIBETS_FOOTBALL}&odds=1`);
    check(byDefault.status === 200 && byDefault.body?.matches?.length === 20 && byDefault.body.matches.every((m) => m.markets?.length === 2),
        `odds=1 without a limit -> ${byDefault.body?.matches?.length} matches (expected 20)`);
    for (const bad of ['/api/matches?odds=1&limit=51', '/api/matches?odds=yes', '/api/odds', '/api/odds?ids=1,x', `/api/odds?ids=${Array.from({ length: 51 }, (_, i) => i + 1).join(',')}`,
        '/api/odds?ids=1&lines=some', '/api/odds/abc', '/api/odds/1?live=yes']) {
        const res = await c.get(bad);
        check(res.status === 400, `${bad.length > 60 ? `${bad.slice(0, 57)}...` : bad} -> ${res.status} (expected 400)`);
    }
    check(upstream.state.badForms === 0, `every form the mock site got was in its encoding, under its key (bad: ${upstream.state.badForms})`);
    proxy.kill();
}

/** A GET with If-None-Match, as a cache revalidates (fetch would add Cache-Control: no-cache, which asks for a full answer). */
const revalidate = (url, etag) => new Promise((resolve, reject) => {
    http.get(url, { headers: { 'if-none-match': etag } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
    }).on('error', reject);
});

async function mockTopFeed({ upstream, launch, direct, ports, tmp }) {
    console.log("\n===== mock: the top feed - the best leagues' upcoming matches, their odds kept fresh (GET /api/top, /api/top/leagues) =====");
    const apiBase = `http://127.0.0.1:${ports.site}${MERIBETS_API_PATH}`;
    // Volleyball's league pinned - kept though volleyball is left out (TOP_EXCLUDE_SPORTS) -; League 566 the site's popular
    // one; League 565 left out; 19 matches: 10 + 6 + 3 of League 564. Odds at 60 calls a minute; the lists kept 10 minutes
    // (CACHE_TTL_SCALE=10), so the mock's kickoffs (relative to each call) stay put while this runs.
    const env = {
        ...direct, TARGET_API_BASE: apiBase, STATE_DIR: path.join(tmp, 'top'), SPORTS: 'all', TOP_ENABLED: 'on', ODDS_ENABLED: 'on', MATCHES_ENABLED: 'off',
        RESULTS_ENABLED: 'off', TOP_MATCHES: '19', TOP_LEAGUES: '1421', TOP_EXCLUDE_LEAGUES: '565', TOP_EXCLUDE_SPORTS: 'esports,154830', TOP_REFRESH_MINUTES: '0.05',
        TOP_ODDS_CALLS_PER_MIN: '60', REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0', CACHE_TTL_SCALE: '10',
    };
    // Counted from before the start: the mock's counters are shared by every scenario of a run.
    const formsBefore = upstream.state.forms.length;
    const badBefore = upstream.state.badForms;
    const forms = (endpoint) => upstream.state.forms.slice(formsBefore).filter((f) => f.path === endpoint).map((f) => f.form);
    const idsOf = (form) => form.split('&').map((part) => Number(part.split('=')[1]));
    upstream.setMeribetsPopular([{ AA: 97257, AB: MERIBETS_FOOTBALL, AC: 566, AD: 1, AE: 'England', AF: 'League 566' }]);
    // Two e-sports, which TOP_EXCLUDE_SPORTS=esports leaves out: League 3001 by its sport's name (CS:GO; no country, as
    // the site lists some e-sports), League 3002 by its own - filed under football in England, as the site files e-soccer.
    const esport = (id, sport, league, name, extra = {}) => ({ inHours: 1.5, AA: id, AB: sport, AC: league, AT: name, AQ: `Home ${id}`, AR: `Away ${id}`, AH: 60, AL: 9, ...extra });
    upstream.setMeribetsExtra({
        matches: [esport(33_000_001, 250, 3001, 'ESL Pro League'), esport(33_000_002, 250, 3001, 'ESL Pro League', { inHours: 2.5 }),
            esport(33_000_003, MERIBETS_FOOTBALL, 3002, 'Esoccer Battle - 8 mins play', { AD: 97257 })],
        sports: { 250: 'CS:GO' },
    });
    const first = launch('top-1', ports.instances[11], env, { ipc: true });
    let c = client(first.url);
    if (!check(Boolean(await waitForReady(c)), 'proxy warmed up (TOP_ENABLED=on, TOP_MATCHES=19, TOP_LEAGUES=1421, TOP_EXCLUDE_LEAGUES=565)')) return first.kill();
    const waitFor = async (what, ms = 30_000) => {
        let last;
        for (const giveUpAt = Date.now() + ms; Date.now() < giveUpAt; await sleep(250)) {
            last = await c.json('/health').catch(() => null);
            if (last && what(last)) break;
        }
        return last;
    };
    const volleyball = Array.from({ length: 10 }, (_, i) => 31_000_029 - i); // kicking off in 1-10 hours
    const popular = [17, 14, 11, 8, 5, 2].map((i) => 31_000_000 + i);
    const partial = [18, 15, 12].map((i) => 31_000_000 + i); // League 564's three earliest of seven

    section("the leagues ranked: pinned first, then the site's popular ones, then by score; whole leagues while they fit");
    let health = await waitFor((h) => h.top?.odds?.priced >= 19 && h.top?.oddsKeeper?.calls >= 2);
    const leagues = await c.get('/api/top/leagues');
    const row = (l) => `${l.rank} ${l.id} ${l.tier} ${l.selected}/${l.matches}${l.complete ? '' : ' partial'}`;
    check(leagues.status === 200 && JSON.stringify(leagues.body?.leagues?.map(row)) === JSON.stringify(['1 1421 pinned 10/10', '2 566 popular 6/6', '3 564 ranked 3/7 partial']),
        `/api/top/leagues -> ${leagues.status}: ${JSON.stringify(leagues.body?.leagues?.map(row))}`);
    const efl = leagues.body?.leagues?.[2];
    check(efl?.name === 'EFL Cup' && efl.depth === 120 && efl.bets === 7 && JSON.stringify(efl.sequences) === '{"sport":1,"country":2,"league":5}'
        && efl.score > leagues.body.leagues[1].score && leagues.body.leagues[0].parts.sport === 0,
    `League 564 scored on depth ${efl?.depth}, bets ${efl?.bets}, sequences ${JSON.stringify(efl?.sequences)}: ${efl?.score} - above the popular one, `
        + `which comes first all the same; volleyball has no place in the operator's order (sport part ${leagues.body?.leagues?.[0]?.parts?.sport})`);
    const all = await c.json('/api/top/leagues?all=1');
    const left = all.leagues?.find((l) => l.id === 565);
    check(all.total === 6 && left?.excludedBy === 'TOP_EXCLUDE_LEAGUES' && left.rank === null && left.selected === 0,
        `?all=1 adds League 565, left out by ${left?.excludedBy}`);
    const esports = (all.leagues ?? []).filter((l) => l.excludedBy === 'TOP_EXCLUDE_SPORTS=esports').sort((a, b) => a.id - b.id);
    check(JSON.stringify(esports.map((l) => [l.id, l.sport, l.name, l.matches, l.rank, l.selected]))
        === JSON.stringify([[3001, 'CS:GO', 'ESL Pro League', 2, null, 0], [3002, 'Football', 'Esoccer Battle - 8 mins play', 1, null, 0]]),
    `...and the e-sports, left out by TOP_EXCLUDE_SPORTS=esports: ${esports.map((l) => `${l.sport}: ${l.name} (${l.matches})`).join(', ') || 'none'}`);

    section('the matches: league by league, by kickoff, with their main odds');
    const feed = await c.get('/api/top');
    const ids = feed.body?.matches?.map((m) => m.id);
    check(feed.status === 200 && feed.body?.total === 19 && JSON.stringify(ids) === JSON.stringify([...volleyball, ...popular, ...partial]) && feed.body.stale === false,
        `/api/top -> ${feed.status}, ${feed.body?.total} matches in rank order, stale ${feed.body?.stale}`);
    const m0 = feed.body?.matches?.[0];
    const market = (m, n) => m?.markets?.[n]?.lines?.map((l) => `${l.line}: ${l.selections.map((s) => `${s.name} ${s.price}`).join(', ')}`).join(' | ');
    check(m0?.sport === 'Volleyball' && m0.country === 'Austria' && m0.home === 'Home 29' && typeof m0.oddsAt === 'string'
        && feed.body.matches.every((m) => m.markets?.length === 2 && m.markets[1].lines.length === 1 && m.markets[1].lines[0].line === 2.5),
    `each with its main markets, main line only: ${m0?.home} v ${m0?.away} - ${market(m0, 0)} / ${market(m0, 1)}`);
    const sizes = forms('/pc/AD028').map((f) => idsOf(f).length);
    check(JSON.stringify(sizes) === '[10,9]' && idsOf(forms('/pc/AD028')[0]).sort().join() === [...volleyball].sort().join()
        && upstream.state.badForms === badBefore, `two price calls, the nearest kickoffs first: ${JSON.stringify(sizes)} matches (bad forms: ${upstream.state.badForms - badBefore})`);
    check(JSON.stringify(forms('/pc/AD032')) === JSON.stringify([MERIBETS_POPULAR_FORM]), `the popular leagues asked for once, as the site asks: ${JSON.stringify(forms('/pc/AD032'))}`);
    const byKickoff = (await c.json('/api/top?order=kickoff')).matches?.map((m) => m.kickoff);
    check(byKickoff?.length === 19 && byKickoff.every((k, i) => i === 0 || k >= byKickoff[i - 1]), '?order=kickoff -> by kickoff');
    const filtered = await Promise.all(['?league=564', '?sport=154830', '?country=97257'].map(async (q) => (await c.json(`/api/top${q}`)).matches?.map((m) => m.id)));
    check(JSON.stringify(filtered[0]) === JSON.stringify(partial) && filtered[1]?.length === 10 && filtered[2]?.length === 9,
        `filters: ?league=564 -> ${filtered[0]?.length}, ?sport=154830 -> ${filtered[1]?.length}, ?country=97257 -> ${filtered[2]?.length}`);
    const plain = await c.json('/api/top?odds=0');
    check(plain.matches?.length === 19 && plain.matches.every((m) => !('markets' in m) && !('oddsAt' in m)), '?odds=0 -> the matches without their odds');

    section('readers: only what changed since (next -> since), ETags, gzip');
    const since = await c.json(`/api/top?since=${feed.body?.next}`);
    check(since.total === 0 && since.matches?.length === 0 && since.removed?.length === 0 && since.next === feed.body?.next && since.reset === false,
        `?since=${feed.body?.next} -> nothing changed (${since.matches?.length} matches, ${since.removed?.length} removed)`);
    const status304 = await revalidate(`${first.url}/api/top`, feed.etag);
    check(Boolean(feed.etag) && status304 === 304, `If-None-Match ${feed.etag} -> ${status304} (expected 304)`);
    const zipped = await c.get('/api/top', { 'Accept-Encoding': 'gzip' });
    check(zipped.encoding === 'gzip' && /accept-encoding/i.test(zipped.vary || '') && zipped.body?.total === 19, `Accept-Encoding: gzip -> Content-Encoding ${zipped.encoding}, Vary ${zipped.vary}`);
    for (const bad of ['?sport=x', '?since=-1', '?since=1&offset=1', '?odds=yes', '?order=name', '?limit=0', '/leagues?all=yes']) {
        const r = await c.get(`/api/top${bad}`);
        check(r.status === 400, `/api/top${bad} -> ${r.status} (expected 400)`);
    }

    section('/health: the feed, how fresh its prices are, the keeper idle while nothing is due');
    await sleep(3000);
    health = await c.json('/health');
    const t = health.top;
    check(JSON.stringify(t?.settings?.excludedSports) === '[154830]' && t.settings.excludeEsports === true
        && /leaving out e-sports and sports 154830 \(TOP_EXCLUDE_SPORTS\)/.test(first.log()),
        `TOP_EXCLUDE_SPORTS=esports,154830: in /health settings and the startup log; volleyball's pinned league still in (above)`);
    check(t?.matches === 19 && t.odds?.priced === 19 && t.odds.withMarkets === 19 && t.odds.overdue === 0 && t.stale === false && t.refresher?.lastError === null,
        `/health top: ${t?.matches} matches, ${t?.odds?.priced} priced, ${t?.odds?.overdue} overdue, stale ${t?.stale}, refresher error ${JSON.stringify(t?.refresher?.lastError)}`);
    check(t?.oddsKeeper?.calls === 2 && t.oddsKeeper.failures === 0 && t.oddsKeeper.waitingFor === 'matches due' && forms('/pc/AD028').length === 2,
        `the keeper made ${t?.oddsKeeper?.calls} calls and waits for ${t?.oddsKeeper?.waitingFor}: no call while nothing is due`);
    check(health.status === 'ready', `status ${health.status}`);
    const code = await Promise.race([first.stop(), sleep(20_000).then(() => 'timeout')]);
    const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'top', 'top.json'), 'utf8'));
    check(code === 0 && saved.entries?.length === 19 && saved.entries.every((e) => e.markets?.length === 2), `graceful stop saved the feed: ${saved.entries?.length} matches with their odds (exit ${code})`);

    section('a restart serves the saved feed at once - stale until its first selection - and readers from before it start over once');
    upstream.setApiMode('block403'); // the site refuses the proxy's calls at first: nothing but the file to serve
    const second = launch('top-2', ports.instances[11], { ...env, TOP_MATCHES: '12', BLOCK_BACKOFF_STEPS_MS: '500,1000', BLOCK_PAUSE_MS: '2000' });
    c = client(second.url);
    let early = null;
    for (const giveUpAt = Date.now() + 20_000; Date.now() < giveUpAt && early?.status !== 200; await sleep(200)) early = await c.get('/api/top').catch(() => null);
    check(early?.status === 200 && early.body?.total === 19 && early.body.stale === true && early.body.next > feed.body?.next
        && early.body.matches.every((m) => m.markets?.length === 2), `/api/top at once -> ${early?.status}, ${early?.body?.total} matches from the file, stale ${early?.body?.stale}`);
    const oldEtag = await revalidate(`${second.url}/api/top`, feed.etag);
    check(oldEtag === 200 && early.etag !== feed.etag, `the first run's ETag does not match the second run's feed (${oldEtag})`);
    check(/\[top\] up to 12 matches .*\(19 matches read back, saved /.test(second.log()), 'the startup log says what was read back');
    await waitForReady(c);
    health = await waitFor((h) => h.top?.refresher?.runs >= 1 || h.top?.refresher?.failuresInARow >= 1, 20_000);
    upstream.setApiMode('ok');
    health = await waitFor((h) => Boolean(h.top?.refresher?.lastOkAt), 30_000);
    const now = await c.json('/api/top');
    check(now.total === 12 && JSON.stringify(now.matches?.map((m) => m.id)) === JSON.stringify([...volleyball, ...popular.slice(0, 2)]) && now.stale === false,
        `once the site answers: ${now.total} matches (TOP_MATCHES=12: volleyball's ten and League 566's two earliest), stale ${now.stale}`);
    const carryOn = await c.json(`/api/top?since=${early.body?.next}`);
    const expectedGone = [...popular.slice(2), ...partial].sort().join();
    check(carryOn.reset === false && [...(carryOn.removed ?? [])].sort().join() === expectedGone,
        `?since=<next of the read at once> -> the 7 that left as removed (${carryOn.removed?.length}), no reset`);
    const before = await c.json(`/api/top?since=${feed.body?.next}`);
    check(before.reset === true && before.total === 12 && before.matches?.length === 12 && before.removed?.length === 0,
        `?since=<the first run's next> -> reset ${before.reset}: the whole feed (${before.matches?.length} matches) - a place from before a restart can't be trusted`);
    second.kill();
    upstream.setMeribetsExtra();
}

async function mockResultsSafetyNet({ upstream, launch, direct, ports, tmp }) {
    console.log('\n===== mock: no finished match missed - the live list tracked, inferred results, a restart, a breakdown, a broken file =====');
    const apiBase = `http://127.0.0.1:${ports.site}${MERIBETS_API_PATH}`;
    const stateDir = path.join(tmp, 'results-net');
    const file = path.join(stateDir, 'results.json');
    const kickedOff = Date.now() - 100 * 60_000; // 100 minutes ago
    const live = (id, score, extra = {}) => ({
        AA: id, AB: MERIBETS_FOOTBALL, AC: 3500, AD: 97257, AE: 2, AF: id, AG: id + 1, AI: kickedOff, AJ: false, AO: score,
        AQ: `Net Home ${id % 100}`, AR: `Net Away ${id % 100}`, AT: 'Net League', ...extra,
    });
    const [A, B, D, VOLLEYBALL] = [33_100_001, 33_100_002, 33_100_004, 33_100_005];
    const list = (...ids) => [live(A, '1:0'), live(B, '0:0'), live(33_100_003, '2:2', { AI: Date.now() - 20 * 60_000 }), live(D, '3:1'),
        live(VOLLEYBALL, '1:0', { AB: 154830 })].filter((e) => ids.includes(e.AA));
    upstream.setMeribetsLive(list(A, B, 33_100_003, D, VOLLEYBALL));
    // The live list every second, a match that is gone from two lists (0.5 s apart) and kicked off any time ago has ended.
    const env = {
        ...direct, TARGET_API_BASE: apiBase, STATE_DIR: stateDir, MATCHES_ENABLED: 'off', ODDS_ENABLED: 'off', RESULTS_ENABLED: 'on',
        RESULTS_REFRESH_MINUTES: '0', RESULTS_LIVE_SECONDS: '1', RESULTS_INFER_MINUTES: '80', REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0',
        BLOCK_BACKOFF_STEPS_MS: '500,1000', BLOCK_PAUSE_MS: '2000',
    };
    const done = (...procs) => {
        upstream.setMeribetsLive();
        upstream.setApiMode('ok');
        procs.forEach((p) => p.kill());
    };
    const first = launch('results-net-1', ports.instances[10], env, { ipc: true });
    let c = client(first.url);
    if (!check(Boolean(await waitForReady(c)), 'proxy warmed up (RESULTS_LIVE_SECONDS=1, football only)')) return done(first);
    const waitFor = async (what, ms = 30_000) => {
        let last;
        for (const giveUpAt = Date.now() + ms; Date.now() < giveUpAt; await sleep(250)) {
            last = await c.json('/health').catch(() => null);
            if (last && what(last)) break;
        }
        return last;
    };
    const resultOf = async (id, q = '') => (await c.json(`/api/results${q}`)).results?.find((r) => r.id === id);

    section('the live list tracked: the four football matches live, with their scores - not the volleyball one');
    let health = await waitFor((h) => h.results?.live?.tracked >= 4);
    check(health.results?.live?.tracked === 4 && health.results.poller?.runs >= 1 && health.results.poller.lastError === null && health.results.poller.everySec === 1,
        `/health results: ${health.results?.live?.tracked} live matches tracked (expected 4), poller ${JSON.stringify(health.results?.poller)}`);
    check(/\[results\] the live list is read every 1 s .*80 min or more after its kickoff, is a result marked inferred/.test(first.log()), 'the startup log says what is tracked');

    section('a match leaves the live list while no message came: a result, marked inferred, with the last score');
    upstream.setMeribetsLive(list(B, 33_100_003, D, VOLLEYBALL));
    health = await waitFor((h) => h.results?.live?.inferred >= 1);
    let a = await resultOf(A);
    check(a?.inferred === true && a.score === '1:0' && a.home === 'Net Home 1' && a.away === 'Net Away 1' && a.league === 'Net League' && a.country === null
        && a.period === null && a.sportId === MERIBETS_FOOTBALL && Boolean(a.scoreSeenAt) && a.messages === 0,
    `/api/results: ${a?.home} v ${a?.away} ${a?.score}, inferred ${a?.inferred}, score seen ${a?.scoreSeenAt}`);
    const [sure, bad] = [await c.json('/api/results?inferred=0'), await c.get('/api/results?inferred=x')];
    check(sure.results?.length === 0 && bad.status === 400, `?inferred=0 leaves it out (${sure.results?.length} results); ?inferred=x -> ${bad.status}`);
    check((await resultOf(B)) === undefined && (await resultOf(33_100_003)) === undefined,
        'the matches still listed are no results; neither is one that kicked off 20 minutes ago');
    check(health.results?.live?.tracked === 3 && health.results.live.waiting === 1, `tracked now ${health.results?.live?.tracked}, ${health.results?.live?.waiting} inferred result waiting for its message`);

    section("the socket's message comes after all: it replaces the guess, and the book counts it wrong");
    upstream.sendSocketText(`${JSON.stringify({
        type: 1, target: 'ReceiveEventUpdates', arguments: [[{ AA: A, AB: '2:0', AD: '2:0 (1H 1:0, 2H 1:0)', AE: '90', AF: 'FT', AH: false, AI: 3 }], false],
    })}\x1e`);
    health = await waitFor((h) => h.results?.live?.confirmed >= 1);
    a = await resultOf(A);
    check(a?.inferred === false && a.score === '2:0' && a.period === 'FT' && a.corrections === 0 && a.scoreSeenAt === null
        && health.results.live.wrong === 1 && health.results.live.waiting === 0 && (await c.json('/api/results?inferred=0')).results?.length === 1,
    `the result is ${a?.score} ${a?.period}, inferred ${a?.inferred}; confirmed ${health.results?.live?.confirmed}, wrong ${health.results?.live?.wrong}`);

    section('regaining access: the site refuses every call, a match ends meanwhile, the poller goes on when it answers again');
    upstream.setApiMode('block403');
    await sleep(2500);
    upstream.setMeribetsLive(list(33_100_003, D, VOLLEYBALL)); // B ends
    health = await waitFor((h) => h.results?.poller?.failuresInARow >= 1 || h.upstream?.backoff?.state !== 'open', 15_000);
    check((await resultOf(B)) === undefined, `B is not known to have ended while the site refuses (poller failures ${health.results?.poller?.failuresInARow}, gate ${health.upstream?.backoff?.state})`);
    upstream.setApiMode('ok');
    health = await waitFor((h) => h.results?.live?.inferred >= 2, 40_000);
    const b = await resultOf(B);
    check(b?.inferred === true && b.score === '0:0' && health.results?.poller?.failuresInARow === 0 && health.results.poller.lastError === null,
        `B is a result once the site answers: ${b?.score} inferred ${b?.inferred}; poller failures in a row ${health.results?.poller?.failuresInARow}`);
    check(!/Error|crash|uncaught/i.test(first.log().split('\n').filter((l) => /\[results\]/.test(l)).join('\n')), 'no error in the results lines of the log');

    section('a crash, and a match ends while the proxy is down: found when it is back, from the file');
    await sleep(3000); // a result is saved 2 s after it is made - a crash right then loses nothing
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    check(saved.results?.length === 2 && saved.live?.length === 2 && fs.existsSync(`${file}.bak`),
        `the file has the ${saved.results?.length} results and the ${saved.live?.length} live matches, saved soon after the result was made; the copy before it is kept`);
    first.kill();
    await first.exited;
    upstream.setMeribetsLive(list(33_100_003, VOLLEYBALL)); // D ends while it is down
    const second = launch('results-net-2', ports.instances[10], env, { ipc: true });
    c = client(second.url);
    if (!check(Boolean(await waitForReady(c)), 'proxy warmed up again')) return done(second);
    check(/\(2 read back, 2 live matches tracked\)/.test(second.log()), 'the startup log says what was read back');
    health = await waitFor((h) => h.results?.live?.inferred >= 1);
    const d = await resultOf(D);
    check(d?.inferred === true && d.score === '3:1' && d.home === 'Net Home 4' && (await c.json('/api/results')).results?.length === 3,
        `D ended while it was down: ${d?.home} v ${d?.away} ${d?.score}, inferred ${d?.inferred}; ${(await c.json('/api/results')).results?.length} results in all (A and B kept)`);

    section('the file broken: the copy before it is read');
    const code = await Promise.race([second.stop(), sleep(20_000).then(() => 'timeout')]);
    check(code === 0, `graceful stop (exit ${code})`);
    fs.writeFileSync(file, '{"savedAt":"cut off in the middle');
    const third = launch('results-net-3', ports.instances[10], env);
    c = client(third.url);
    if (!check(Boolean(await waitForReady(c)), 'proxy warmed up with a broken file')) return done(third);
    const restored = await c.json('/api/results');
    check(/ignoring .*results\.json/.test(third.log()) && /read the copy before it instead/.test(third.log()) && restored.results?.length >= 2,
        `results.json unreadable: the proxy started all the same and read results.json.bak (${restored.results?.length} results: ${restored.results?.map((r) => r.id).join(', ')})`);

    section('no result for what is no real match: a copy of a league for corners (the same teams, the same kickoff) and e-soccer end with halves and FT');
    const [REAL, COPY, ESOCCER] = [33_100_003, 33_100_006, 33_100_007];
    const kickoff = Date.now() - 100 * 60_000;
    const sameMatch = { AI: kickoff, AQ: 'Net Home 3', AR: 'Net Away 3' };
    upstream.setMeribetsLive([live(REAL, '1:1', sameMatch), live(COPY, '4:2', { ...sameMatch, AC: 3501, AT: 'Net League - Cards and Corners' }),
        live(ESOCCER, '5:3', { AC: 3502, AT: 'Esoccer Battle - 8 mins play' })]);
    c = client(third.url);
    health = await waitFor((h) => h.results?.live?.tracked >= 3);
    const ended = (id, score, halves) => ({ AA: id, AB: score, AD: `${score} (${halves})`, AE: '90', AF: 'FT', AH: false, AI: 3 });
    upstream.sendSocketText(`${JSON.stringify({ type: 1, target: 'ReceiveEventUpdates', arguments: [[
        ended(REAL, '2:1', '1H 1:0, 2H 1:1'), ended(COPY, '7:4', '1H 3:2, 2H 4:2'), ended(ESOCCER, '5:3', '1H 2:2, 2H 3:1'),
    ], false] })}\x1e`);
    health = await waitFor((h) => h.results?.leftOut?.['special markets'] >= 1 && h.results.leftOut.esports >= 1);
    const shown = (await c.json('/api/results')).results ?? [];
    const real = shown.find((r) => r.id === REAL);
    check(real?.score === '2:1' && real.period === 'FT' && real.home === 'Net Home 3' && !shown.some((r) => r.id === COPY || r.id === ESOCCER),
        `/api/results: the real match ${real?.home} v ${real?.away} ${real?.score} ${real?.period}; the copy for corners and the e-soccer match not given `
        + `(${shown.map((r) => r.id).join(', ')})`);
    check(health.results?.leftOut?.['special markets'] === 1 && health.results.leftOut.esports === 1,
        `/health results.leftOut: ${JSON.stringify(health.results?.leftOut)}`);
    check(/\[results\] no result is given for the site's copies of leagues for special markets .*, simulated leagues and e-sports: no real matches/.test(third.log()),
        'the startup log says which matches get no result');
    done(third);
}

async function mockNetworkOutage({ upstream, launch, direct, ports }) {
    console.log('\n===== mock: the socket and the network - a closed socket rebuilt in seconds, an outage waited out and caught up on =====');
    const apiBase = `http://127.0.0.1:${ports.site}${MERIBETS_API_PATH}`;
    const kickedOff = Date.now() - 100 * 60_000; // 100 minutes ago
    const live = (id, score) => ({
        AA: id, AB: MERIBETS_FOOTBALL, AC: 3600, AD: 97257, AE: 2, AF: id, AG: id + 1, AI: kickedOff, AJ: false, AO: score,
        AQ: `Out Home ${id % 100}`, AR: `Out Away ${id % 100}`, AT: 'Outage League',
    });
    const [E, F, G, H, I] = [33_200_001, 33_200_002, 33_200_003, 33_200_004, 33_200_005];
    upstream.setMeribetsLive([live(E, '0:0'), live(F, '1:1'), live(G, '2:0'), live(H, '0:1'), live(I, '1:2')]);
    // The site checked every second, a page without an open socket rebuilt 3 s after one closed - and WS_STALE_SEC long, so
    // that only the new ways can be what rebuilds it.
    const proxy = launch('network', ports.instances[10], {
        ...direct, TARGET_API_BASE: apiBase, MATCHES_ENABLED: 'off', ODDS_ENABLED: 'off', RESULTS_ENABLED: 'on', RESULTS_REFRESH_MINUTES: '0',
        RESULTS_LIVE_SECONDS: '1', RESULTS_INFER_MINUTES: '80', REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0',
        NETWORK_CHECK_SEC: '1', WS_REOPEN_SEC: '3', WS_STALE_SEC: '600', WATCHDOG_INTERVAL_MS: '1000',
    });
    const c = client(proxy.url);
    const done = async () => {
        await upstream.setDown(false);
        upstream.setMeribetsLive();
        proxy.kill();
    };
    if (!check(Boolean(await waitForReady(c)), 'proxy warmed up (NETWORK_CHECK_SEC=1, WS_REOPEN_SEC=3, WS_STALE_SEC=600)')) return done();
    const waitFor = async (what, ms = 30_000) => {
        let last;
        for (const giveUpAt = Date.now() + ms; Date.now() < giveUpAt; await sleep(250)) {
            last = await c.json('/health').catch(() => null);
            if (last && what(last)) break;
        }
        return last;
    };
    const logSince = (mark) => proxy.log().slice(mark);
    const resultOf = async (id) => (await c.json('/api/results')).results?.find((r) => r.id === id);

    section('the network check: the site can be reached, every second');
    let health = await waitFor((h) => h.network?.state === 'up' && h.session?.websocket?.open?.length >= 1 && h.results?.live?.tracked >= 5);
    check(health.network?.state === 'up' && health.network.checksBelieved === true && health.network.everySec === 1
        && health.network.target === `127.0.0.1:${ports.site}` && health.network.failures === 0,
    `/health network: ${health.network?.state}, ${health.network?.target} every ${health.network?.everySec}s, ${health.network?.checks} checks, ${health.network?.failures} failed`);
    check(/\[network\] 127\.0\.0\.1:\d+ checked every 1s \(NETWORK_CHECK_SEC\)/.test(proxy.log())
        && /none open 3s later is rebuilt then \(WS_REOPEN_SEC\)/.test(proxy.log()), 'the startup log says what is watched');

    section("the page's socket closes and the page opens none: the session rebuilt within seconds, not after WS_STALE_SEC");
    const firstId = health.session.id;
    let mark = proxy.log().length;
    let t0 = Date.now();
    upstream.dropSockets();
    health = await waitFor((h) => h.session?.id > firstId && h.session.websocket?.open?.length >= 1, 25_000);
    check(health.session?.id > firstId && health.session.websocket?.open?.length >= 1
        && /session #\d+'s WebSocket closed, and it opened none in 3s - rebuilding it/.test(logSince(mark)),
    `session #${firstId} -> #${health.session?.id} with its socket open again, ${Math.round((Date.now() - t0) / 1000)}s after the socket was cut`);
    check(health.network?.state === 'up' && health.network.failures === 0 && health.status === 'ready',
        `the network was never in doubt (${health.network?.state}, ${health.network?.failures} failed checks), status ${health.status}`);

    section('the network goes down: noticed in seconds; nothing rebuilt or read while it is, and the proxy keeps answering');
    const beforeDown = health.session.id;
    mark = proxy.log().length;
    t0 = Date.now();
    await upstream.setDown(true);
    health = await waitFor((h) => h.network?.state === 'down', 15_000);
    check(health.network?.state === 'down' && health.status === 'degraded'
        && /\[network\] the site cannot be reached: no connection to 127\.0\.0\.1 since \S+ \(ECONNREFUSED: connection refused\)/.test(logSince(mark)),
    `down after ${Math.round((Date.now() - t0) / 1000)}s: /health network ${health.network?.state}, status ${health.status}, last error "${health.network?.lastError}"`);
    const runsWhileDown = health.results?.poller?.runs;
    upstream.setMeribetsLive([live(F, '1:1'), live(G, '2:0'), live(H, '0:1'), live(I, '1:2')]); // E ends during the outage
    await sleep(5000);
    health = await c.json('/health');
    const answer = await c.get('/api/results');
    check(health.results?.poller?.runs === runsWhileDown && health.session?.id === beforeDown && answer.status === 200,
        `in 5 s down: ${health.results?.poller?.runs - runsWhileDown} live list reads, session #${health.session?.id} kept, /api/results answers ${answer.status}`);
    const whileDown = logSince(mark).split('[network] the site cannot be reached')[1] ?? '';
    check(!/refreshing \(|refresh failed|in a new browser/.test(whileDown), 'no session rebuild tried while the site cannot be reached, no new browser');

    section('the network is back: noticed in a second, the page rebuilt (its socket was cut), the live list read at once');
    mark = proxy.log().length;
    t0 = Date.now();
    await upstream.setDown(false);
    health = await waitFor((h) => h.network?.state === 'up' && h.session?.id > beforeDown && h.session.websocket?.open?.length >= 1
        && h.results?.live?.inferred >= 1, 30_000);
    const back = logSince(mark);
    check(health.network?.state === 'up' && health.network.outages === 1 && health.network.lastOutage?.endedBy === 'check'
        && /\[network\] the site can be reached again after \d+s - catching up/.test(back),
    `up again: outage of ${health.network?.lastOutage?.sec}s, ended by a check (${health.network?.lastOutage?.endedBy})`);
    check(health.session?.id > beforeDown && /refreshing \(its WebSocket did not come back with the network\)/.test(back),
        `session #${beforeDown} -> #${health.session?.id} ${Math.round((Date.now() - t0) / 1000)}s after: rebuilt because its socket did not come back`);
    const e = await resultOf(E);
    check(e?.inferred === true && e.score === '0:0' && e.home === 'Out Home 1' && new Date(health.results?.poller?.lastOkAt).getTime() > t0,
        `E, which ended during the outage, is a result: ${e?.home} v ${e?.away} ${e?.score} (inferred ${e?.inferred}); live list read again at ${health.results?.poller?.lastOkAt}`);

    section("the new page's socket works: a match it announces is a result");
    upstream.sendSocketText(`${JSON.stringify({
        type: 1, target: 'ReceiveEventUpdates', arguments: [[{ AA: F, AB: '2:1', AD: '2:1 (1H 1:1, 2H 1:0)', AE: '90', AF: 'FT', AH: false, AI: 3 }], false],
    })}\x1e`);
    health = await waitFor((h) => h.results?.results >= 2, 10_000);
    const f = await resultOf(F);
    check(f?.inferred === false && f.score === '2:1' && f.period === 'FT', `F announced on the new socket: ${f?.score} ${f?.period}, inferred ${f?.inferred}`);
    check(health.status === 'ready', `status ${health.status} again`);

    section('a deaf socket: open, but the live list shows score changes it never announces - the page is rebuilt to subscribe again');
    const beforeDeaf = health.session.id;
    mark = proxy.log().length;
    upstream.setMeribetsLive([live(G, '3:0'), live(H, '1:1'), live(I, '1:3')]); // three goals, read in one list (cached 10 s)
    health = await waitFor((h) => h.session?.id > beforeDeaf, 25_000);
    check(health.session?.id > beforeDeaf
        && /the live list showed \d+ score changes that the session page's socket did not announce .* rebuilding the session page/.test(logSince(mark)),
    `session #${beforeDeaf} -> #${health.session?.id}; ${health.results?.live?.unannounced} score changes unannounced`);

    section('matches leave the live list before they end: one the socket covers is held for its word, not guessed - until a gap');
    const [J, K, L] = [33_200_006, 33_200_007, 33_200_008];
    const updatesOf = (...list) => upstream.sendSocketText(`${JSON.stringify({ type: 1, target: 'ReceiveEventUpdates', arguments: [list, false] })}\x1e`);
    const liveUpdate = (id, score) => ({ AA: id, AB: score, AD: score, AE: '70', AF: '2H', AH: true, AI: 2 });
    const stillListed = [live(G, '3:0'), live(H, '1:1'), live(I, '1:3')];
    upstream.setMeribetsLive([...stillListed, live(J, '1:0'), live(K, '0:0'), live(L, '2:2')]);
    health = await waitFor((h) => h.results?.live?.tracked >= 6 && h.session?.websocket?.open?.length >= 1, 25_000);
    updatesOf(liveUpdate(J, '1:0'), liveUpdate(K, '0:0')); // the page is subscribed to J and K - not to L
    await sleep(1000);
    upstream.setMeribetsLive(stillListed); // J, K and L leave the list - and play on
    const talking = setInterval(() => updatesOf(liveUpdate(G, '3:0')), 1000); // the socket goes on, of another match
    const inferredBefore = health.results?.live?.inferred ?? 0;
    health = await waitFor((h) => h.results?.live?.held >= 2 && h.results.live.inferred > inferredBefore, 25_000);
    check(health.results?.live?.held === 2 && (await resultOf(J)) === undefined && (await resultOf(K)) === undefined
        && (await resultOf(L))?.inferred === true && health.results.live.listening === true,
    `J and K, which the socket covers, are held (${health.results?.live?.held}), not guessed; L, which it never spoke of, is guessed; listening ${health.results?.live?.listening}`);
    updatesOf({ AA: J, AB: '2:0', AD: '2:0 (1H 1:0, 2H 1:0)', AE: '90', AF: 'FT', AH: false, AI: 3 });
    health = await waitFor((h) => h.results?.live?.held === 1, 10_000);
    const j = await resultOf(J);
    check(j?.inferred === false && j.score === '2:0' && health.results?.live?.held === 1,
        `J ends as the socket says: ${j?.score}, inferred ${j?.inferred} - the list last showed 1:0`);
    upstream.dropSockets(); // the socket that brings the updates closes: what ends now goes unheard
    health = await waitFor((h) => h.results?.live?.listening === false, 10_000);
    check(health.results?.live?.listening === false && health.results.live.held === 1 && (await resultOf(K)) === undefined,
        `its socket closed: K is held still (${health.results?.live?.held}), waiting for the socket to come back`);
    // The page rebuilt (WS_REOPEN_SEC), its socket talks again - of G, not of K: K may have ended in the gap
    health = await waitFor((h) => h.results?.live?.held === 0 && h.results.live.inferred > inferredBefore + 1, 30_000);
    const k = await resultOf(K);
    check(k?.inferred === true && k.score === '0:0' && health.results?.live?.held === 0,
        `then, the socket silent on K: K, which may have ended unheard, is guessed (${k?.score}, inferred ${k?.inferred}; listening ${health.results?.live?.listening})`);
    clearInterval(talking);
    upstream.setMeribetsLive([...stillListed, live(L, '2:3')]); // L shows up live again: it had not ended
    health = await waitFor((h) => h.results?.live?.withdrawn >= 1, 25_000);
    check(health.results?.live?.withdrawn === 1 && (await resultOf(L)) === undefined,
        `L is listed live again: its guess is withdrawn (${health.results?.live?.withdrawn}), and it is no longer read`);
    check(!/uncaught|unhandled/i.test(proxy.log()), 'nothing uncaught in the log');
    return done();
}

async function mockFootballOnly({ upstream, launch, direct, ports }) {
    console.log("\n===== mock: football only, as by default (SPORTS=6046): the other sports' list never asked for, no answer with another sport =====");
    const apiBase = `http://127.0.0.1:${ports.site}${MERIBETS_API_PATH}`;
    const restKey = `${MERIBETS_API_PATH}/pc/AD009/0`;
    const volleyballLive = 32_000_777; // a live volleyball match: only in the live list, which holds every sport
    const liveOddsKey = `${MERIBETS_API_PATH}/lc/AD029/${volleyballLive}`;
    // Counted from before the start: the mock's counters are shared by every scenario of a run.
    const [restBefore, liveOddsBefore, formsBefore] = [upstream.hits(restKey), upstream.hits(liveOddsKey), upstream.state.forms.length];
    upstream.setMeribetsExtra({
        matches: [{ live: true, inHours: -0.5, AA: volleyballLive, AB: 154830, AC: 1421, AD: 9722, AT: 'League 1421', AQ: 'Live V1', AR: 'Live V2' }],
    });
    // Everything on, SPORTS not set; the results refresher and the top feed every 3 s.
    const proxy = launch('football-only', ports.instances[9], {
        ...direct, TARGET_API_BASE: apiBase, MATCHES_ENABLED: 'on', ODDS_ENABLED: 'on', RESULTS_ENABLED: 'on', RESULTS_REFRESH_MINUTES: '0.05',
        TOP_ENABLED: 'on', TOP_REFRESH_MINUTES: '0.05', TOP_ODDS_CALLS_PER_MIN: '60', REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0',
    });
    const c = client(proxy.url);
    const done = () => {
        upstream.setMeribetsExtra();
        proxy.kill();
    };
    if (!check(Boolean(await waitForReady(c)), 'proxy warmed up (SPORTS not set)')) return done();
    let health;
    for (const giveUpAt = Date.now() + 30_000; Date.now() < giveUpAt; await sleep(250)) {
        health = await c.json('/health').catch(() => null);
        if (health?.results?.refresher?.runs >= 1 && health.top?.refresher?.lastOkAt) break;
    }
    const footballIds = Array.from({ length: MERIBETS_FOOTBALL_MATCHES }, (_, i) => 31_000_000 + i);
    const volleyballIds = Array.from({ length: MERIBETS_OTHER_MATCHES }, (_, i) => 31_000_000 + MERIBETS_FOOTBALL_MATCHES + i);

    section("the site's football list only, and only football in the answers");
    check(JSON.stringify(health?.sports) === JSON.stringify({ read: [MERIBETS_FOOTBALL], lists: [`/pc/AD009/${MERIBETS_FOOTBALL}`] })
        && /\[sports\] football only \(SPORTS=6046\): the site's list \/pc\/AD009\/6046 - the other sports' list is never asked for/.test(proxy.log()),
    `/health sports ${JSON.stringify(health?.sports)}, and the startup log says so`);
    const matches = await c.json('/api/matches');
    check(matches.total === MERIBETS_FOOTBALL_MATCHES && JSON.stringify(matches.sports?.map((s) => s.id)) === JSON.stringify([MERIBETS_FOOTBALL]),
        `/api/matches -> ${matches.total} matches (expected ${MERIBETS_FOOTBALL_MATCHES}), sports ${JSON.stringify(matches.sports?.map((s) => s.id))}`);
    const leagueIds = async (q) => (await c.json(`/api/leagues${q}`)).leagues?.map((l) => l.id);
    const [leagues, allLeagues] = await Promise.all([leagueIds(''), leagueIds('?all=1')]);
    check(JSON.stringify(leagues) === '[564,565,566]' && JSON.stringify(allLeagues) === '[564,565,566]',
        `/api/leagues -> ${JSON.stringify(leagues)}; ?all=1 adds none of the catalogue's, whose sport the site does not say (${JSON.stringify(allLeagues)})`);
    const top = await c.json('/api/top?odds=0');
    const topLeagues = await c.json('/api/top/leagues?all=1');
    check(top.total === MERIBETS_FOOTBALL_MATCHES && top.matches?.every((m) => m.sportId === MERIBETS_FOOTBALL)
        && JSON.stringify(topLeagues.leagues?.map((l) => l.id).sort()) === '[564,565,566]',
    `/api/top -> ${top.total} football matches; /api/top/leagues?all=1 -> ${JSON.stringify(topLeagues.leagues?.map((l) => l.id))}`);
    for (const q of ['/api/matches?sport=154830', '/api/leagues?sport=154830', '/api/top?sport=154830', '/api/results?sport=154830']) {
        const r = await c.get(q);
        check(r.status === 400 && /reads only football \(SPORTS\): sport 154830 is in no answer/.test(r.body?.error), `${q} -> ${r.status}: ${r.body?.error}`);
    }

    section('odds: only for football matches - the site is never asked for another one');
    const odds = await c.json(`/api/odds?ids=${footballIds[0]},${volleyballIds[0]}`);
    check(JSON.stringify(odds.matches?.map((m) => m.id)) === JSON.stringify([footballIds[0]]) && JSON.stringify(odds.missing) === JSON.stringify([volleyballIds[0]]),
        `/api/odds?ids=<football>,<volleyball> -> priced ${JSON.stringify(odds.matches?.map((m) => m.id))}, missing ${JSON.stringify(odds.missing)}`);
    for (const q of [`/api/odds/${volleyballIds[0]}`, `/api/odds/${volleyballLive}`, `/api/odds/${volleyballLive}?live=1`]) {
        const r = await c.get(q);
        check(r.status === 404 && /of football \(SPORTS\)/.test(r.body?.error), `${q} -> ${r.status}: ${r.body?.error}`);
    }
    const liveFootball = await c.get(`/api/odds/${MERIBETS_LIVE_MATCH}`);
    check(liveFootball.status === 200 && liveFootball.body?.live === true, `/api/odds/<a live football match> -> ${liveFootball.status}, live ${liveFootball.body?.live}`);
    for (const giveUpAt = Date.now() + 20_000; Date.now() < giveUpAt && !(health?.top?.odds?.priced >= MERIBETS_FOOTBALL_MATCHES); await sleep(250)) {
        health = await c.json('/health');
    }
    const asked = new Set(upstream.state.forms.slice(formsBefore).filter((f) => f.path === '/pc/AD028' || f.path === '/pc/AD029')
        .flatMap((f) => f.form.split('&').map((part) => Number(part.split('=')[1]))));
    check(health?.top?.odds?.priced === MERIBETS_FOOTBALL_MATCHES && footballIds.every((id) => asked.has(id)) && !volleyballIds.some((id) => asked.has(id))
        && upstream.hits(liveOddsKey) === liveOddsBefore,
    `the price calls (the top feed's, ${health?.top?.odds?.priced} priced, and these) asked for the ${asked.size} football matches and no volleyball one; `
        + 'no live odds for the live volleyball match');

    section('results: of football matches only');
    const finished = (id) => ({ AA: id, AB: '1:0', AD: '1:0', AE: '90', AF: 'FT', AH: false, AI: 3 });
    upstream.sendSocketText(`${JSON.stringify({
        type: 1, target: 'ReceiveEventUpdates', arguments: [[finished(footballIds[1]), finished(volleyballLive), finished(39_999_999)], false],
    })}\x1e`);
    let results;
    for (const giveUpAt = Date.now() + 10_000; Date.now() < giveUpAt; await sleep(250)) {
        health = await c.json('/health');
        if (health.results?.results + health.results?.ofUnknownSport >= 2) break;
    }
    results = await c.json('/api/results');
    check(JSON.stringify(results.results?.map((r) => r.id)) === JSON.stringify([footballIds[1]]) && health.results?.ofUnknownSport === 1,
        `/api/results -> ${JSON.stringify(results.results?.map((r) => r.id))}: the volleyball match none, the one no list showed kept unseen `
        + `(ofUnknownSport ${health.results?.ofUnknownSport})`);
    check(upstream.hits(restKey) === restBefore, `the other sports' list was never asked for (${upstream.hits(restKey) - restBefore} times)`);
    done();
}

async function mockBackoff({ upstream, launch, direct, ports }) {
    console.log('\n===== mock: 403 backoff sequence and pause =====');
    const steps = [500, 1500, 6000];
    const proxy = launch('backoff', ports.instances[1], {
        ...direct, REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0', BLOCK_BACKOFF_STEPS_MS: steps.join(','),
        BLOCK_PAUSE_MS: '8000', CACHE_TTL_SCALE: '0.001', PAUSE_STALE_MAX_MIN: '60', BLOCK_WARN_MIN_SAMPLES: '4',
    });
    const c = client(proxy.url);
    if (!check(Boolean(await waitForReady(c)), 'proxy warmed up')) return proxy.kill();
    note(`backoff steps scaled down for the test: ${steps.join('ms, ')}ms, pause 8s (defaults 1 min, 3 min, then a 10-min pause)`);

    const fixtures = await c.api(MOCK_CACHE_ENDPOINT, '&fresh=1');
    check(fixtures.status === 200, 'cached the fixture list before the blocks start');
    await sleep(800); // its (scaled) TTL is over: only a stale copy is left

    section('upstream answers 403 to everything');
    upstream.setApiMode('block403');
    const statuses = [];
    let afterFirst = null;
    for (let i = 1; i <= 4; i++) {
        statuses.push((await c.api(`/api/plain/?block=${i}`)).status);
        if (i === 1) afterFirst = await c.json('/health');
    }
    const t = [1, 2, 3, 4].map((i) => upstream.times(`/api/plain/?block=${i}`)[0]);
    const gaps = t.slice(1).map((time, i) => time - t[i]);
    check(statuses.every((s) => s === 502) && t.every(Boolean), `4 calls, each reached upstream and got 403 (client saw ${statuses.join(', ')})`);
    for (let i = 0; i < 3; i++) {
        check(gaps[i] >= steps[i] - 5 && gaps[i] < steps[i] + 2000, `403 #${i + 1} -> next upstream call ${gaps[i]}ms later (expected ~${steps[i]}ms)`);
    }
    check(afterFirst?.status === 'ready' && afterFirst.upstream?.backoff?.state === 'backoff',
        `/health right after one refusal: ${afterFirst?.status} (backoff ${afterFirst?.upstream?.backoff?.state}) - a short backoff is no outage`);
    check(/WARN \[backoff\] upstream answered 403 \(\/api\/plain\/: application\/json, "\{"error":"Forbidden"\}"\), 1 block\(s\) in a row/.test(proxy.log()),
        'the refusal is logged with what the site answered');
    const status = await c.json('/session/status');
    check(status.backoff.state === 'paused' && status.backoff.consecutiveBlocks === 4, `403 #4 -> ${status.backoff.state}, ${status.backoff.consecutiveBlocks} blocks in a row`);
    check(/CRITICAL \[backoff\].*pausing ALL upstream calls/.test(proxy.log()), 'CRITICAL log written');
    const pausedHealth = await c.json('/health');
    check(pausedHealth.status === 'degraded', `/health during the pause: ${pausedHealth.status} (expected degraded)`);

    section('during the pause');
    const before = upstream.hits('/api/plain/?paused=1');
    const uncached = await c.api('/api/plain/?paused=1');
    check(uncached.status === 503 && Number(uncached.retryAfter) > 0 && uncached.ms < 500 && upstream.hits('/api/plain/?paused=1') === before,
        `no cached copy -> ${uncached.status} with Retry-After ${uncached.retryAfter}s in ${uncached.ms}ms, nothing sent upstream`);
    const stale = await c.api(MOCK_CACHE_ENDPOINT);
    check(stale.status === 200 && stale.cache === 'STALE' && Boolean(stale.staleReason),
        `cached endpoint -> ${stale.status} X-Cache: ${stale.cache} (age ${stale.age}s, reason "${stale.staleReason}")`);
    const fresh = await c.api(MOCK_CACHE_ENDPOINT, '&fresh=1');
    check(fresh.status === 503, `&fresh=1 never gets stale data -> ${fresh.status}`);
    const metrics = await c.json('/metrics');
    check(metrics.totals.upstream4xx['403'] === 4, `/metrics counted ${metrics.totals.upstream4xx['403']} upstream 403s`);
    check(metrics.blockRate.warning && /WARN \[telemetry\] upstream 403\/429 rate/.test(proxy.log()),
        `403/429 rate ${metrics.blockRate.ratePct}% over the window -> WARN logged`);

    section('recovery');
    upstream.setApiMode('ok');
    const reopened = await (async () => {
        for (let i = 0; i < 40; i++) {
            if ((await c.json('/session/status')).backoff.state === 'open') return true;
            await sleep(250);
        }
        return false;
    })();
    check(reopened, 'gate open again when the pause ends');
    for (let i = 1; i <= 4; i++) await c.api(`/api/plain/?ok=${i}`);
    const afterFour = (await c.json('/session/status')).backoff.consecutiveBlocks;
    await c.api('/api/plain/?ok=5');
    const afterFive = (await c.json('/session/status')).backoff.consecutiveBlocks;
    check(afterFour === 4 && afterFive === 0, `block count after 4 successes: ${afterFour}, after 5: ${afterFive} (expected 4, then 0)`);

    section('a session refresh while the site refuses its pages: the working session keeps serving');
    const healthBefore = await c.json('/health');
    upstream.setRefusePages(true);
    const refresh = await c.post('/session/refresh');
    upstream.setRefusePages(false);
    const healthAfter = await c.json('/health');
    const error = refresh.body?.results?.[0]?.error ?? '';
    check(refresh.status === 502 && /warmup page answered HTTP 403/.test(error), `manual refresh -> ${refresh.status} (${error})`);
    check(healthAfter.session?.warm === true && healthAfter.session.id === healthBefore.session?.id,
        `session #${healthAfter.session?.id} still in use (was #${healthBefore.session?.id})`);
    check(/upstream answered 403 \(warmup \/[^:]*: "Access denied"\)/.test(proxy.log()), 'the refused warmup counts as a refusal, logged with the page title');
    const served = await c.api('/api/plain/?afterRefusedWarmup=1');
    check(served.status === 200, `the next API call is answered (${served.status}) once the short backoff is over`);
    proxy.kill();
}

async function mockProxyPool({ upstream, launch, ports, tmp }) {
    console.log('\n===== mock: proxy pool (round-robin), benching, fallback to direct =====');
    const [p1, p2, p3] = ports.proxies.map((port) => `127.0.0.1:${port}`);
    const proxyFile = path.join(tmp, 'proxies.txt');
    fs.writeFileSync(proxyFile, ['# test proxies', ...ports.proxies.map((port) => `http://user:pass@127.0.0.1:${port}`)].join('\n'));
    upstream.setProxyMode(0, 'dead');
    const proxy = launch('pool', ports.instances[2], {
        // A name, because Chrome never sends 127.0.0.1 through a proxy; mapped so "direct" reaches the fake site too.
        TARGET_ORIGIN: `http://meribets.test:${ports.site}`, TARGET_HOME_PATH: MOCK_HOME_PATH, CACHE_SPORTS_PREFIX: MOCK_SPORTS_PREFIX,
        CHROME_EXTRA_ARGS: '--host-resolver-rules=MAP meribets.test 127.0.0.1',
        PROXY_MODE: 'round-robin', PROXY_FILE: proxyFile, PROXY_FAIL_THRESHOLD: '2', PROXY_BENCH_MINUTES: '0.5',
        REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0', WATCHDOG_INTERVAL_MS: '1000',
    });
    const c = client(proxy.url);
    if (!check(Boolean(await waitForReady(c)), 'proxy warmed up (first proxy is dead)')) return proxy.kill();

    section(`${p1} is dead, ${p2} and ${p3} work`);
    const vias = [];
    const codes = [];
    for (let i = 0; i < 9; i++) {
        const r = await c.api(`/api/plain/?rr=${i}`);
        codes.push(r.status);
        vias.push(r.proxy);
    }
    let pool = await c.json('/health/proxies');
    const byId = (id) => pool.proxies.find((p) => p.id === id);
    check(codes.every((s) => s === 200), `9 calls answered 200 (${codes.join(',')})`);
    check(vias.every((v) => v === p2 || v === p3) && vias.includes(p2) && vias.includes(p3), `X-Proxy alternates between the healthy proxies: ${vias.join(', ')}`);
    check(byId(p1)?.status === 'benched' && byId(p1).consecutiveFailures >= 2,
        `${p1} benched after ${byId(p1)?.consecutiveFailures} failures (last: ${byId(p1)?.lastError?.slice(0, 70)})`);
    check(byId(p2)?.status === 'healthy' && byId(p3)?.status === 'healthy', `${p2} and ${p3} healthy`);
    check(upstream.state.proxies[1].requests > 0 && upstream.state.proxies[2].requests > 0, 'both healthy proxies carried traffic');

    section('unbench while still dead: calls switch to another proxy');
    const denied = await c.post(`/health/proxies/${p1}/unbench`, { admin: false });
    check(denied.status === 403, `unbench without X-Proxy-Admin -> ${denied.status}`);
    const unbench = await c.post(`/health/proxies/${p1}/unbench`);
    check(unbench.status === 200 && unbench.body.unbenched === 1, `POST /health/proxies/${p1}/unbench -> ${unbench.status}`);
    const p1Before = upstream.state.proxies[0].requests;
    const after = [];
    for (let i = 0; i < 4; i++) after.push(await c.api(`/api/plain/?again=${i}`));
    check(after.every((r) => r.status === 200 && r.proxy !== p1), `4 calls answered 200 via ${after.map((r) => r.proxy).join(', ')}`);
    check(upstream.state.proxies[0].requests > p1Before, `${p1} was tried again and failed over`);

    section('every proxy dead: fallback to direct');
    upstream.setProxyMode(1, 'dead');
    upstream.setProxyMode(2, 'dead');
    // Until the last proxy is benched (it may be cooling down after a failed warmup) calls get 503 + Retry-After.
    let fallback = null;
    const transition = [];
    const giveUpAt = Date.now() + 30_000;
    for (let i = 0; !fallback && Date.now() < giveUpAt; i++) {
        const r = await c.api(`/api/plain/?fb=${i}`);
        if (r.proxy === 'fallback' && r.status === 200) fallback = r;
        else {
            transition.push(r.status);
            await sleep(500);
        }
    }
    check(Boolean(fallback), `answer via direct with X-Proxy: fallback (statuses while the last proxies were failing: ${transition.join(',') || 'none'})`);
    pool = await c.json('/health/proxies');
    const health = await c.json('/health');
    check(pool.fallbackToDirect && pool.available === 0, `/health/proxies: fallbackToDirect=${pool.fallbackToDirect}, ${pool.available} available`);
    check(health.status === 'degraded', `/health status while falling back: ${health.status}`);

    section('a proxy recovers');
    upstream.setProxyMode(1, 'ok');
    await c.post(`/health/proxies/${p2}/unbench`);
    const recovered = await c.api('/api/plain/?recovered=1');
    check(recovered.status === 200 && recovered.proxy === p2, `after unbenching ${p2}: ${recovered.status} via ${recovered.proxy}${recovered.status === 200 ? '' : ` (${recovered.body?.error ?? ''})`}`);

    section('reload proxies.txt without a restart');
    fs.writeFileSync(proxyFile, `http://user:pass@${p2}\n`);
    const reload = await c.post('/health/proxies/reload');
    check(reload.status === 200 && reload.body.total === 1 && reload.body.removed.length === 2, `reload -> ${reload.body.total} proxy, removed ${reload.body.removed?.join(', ')}`);
    proxy.kill();
}

async function mockPersistence({ upstream, launch, direct, ports, tmp }) {
    console.log('\n===== mock: cookies and clearance across restarts =====');
    const stateDir = path.join(tmp, 'persist');
    const env = { ...direct, STATE_DIR: stateDir, REQUEST_JITTER_MS: '0', REQUEST_MIN_INTERVAL_MS: '0', COOKIE_SAVE_INTERVAL_MIN: '0.05' };
    const cookiesFile = path.join(stateDir, 'cookies.json');

    const challengesBefore = upstream.state.challengeServes;
    const first = launch('persist-1', ports.instances[3], env, { ipc: true });
    let c = client(first.url);
    if (!check(Boolean(await waitForReady(c)), 'first start warmed up')) return first.kill();
    let s = await c.json('/session/status');
    check(upstream.state.challengeServes > challengesBefore && s.challengeSolvedAtWarmup === true, 'first start: challenge shown and solved');
    check(s.cfClearancePresent && Boolean(s.cfClearanceExpiresAt) && Boolean(s.lastVerifiedAt) && s.sessionAgeSec >= 0 && !s.cookiesRestoredFromDisk,
        `/session/status: cf_clearance present, expires ${s.cfClearanceExpiresAt}, last verified ${s.lastVerifiedAt}, age ${s.sessionAgeSec}s`);
    await sleep(4000);
    check(/\(periodic save\)/.test(first.log()), 'periodic save ran (every 3s in this test, 10 min by default)');
    const code = await Promise.race([first.stop(), sleep(20_000).then(() => 'timeout')]);
    check(code === 0 && /\(shutdown\)/.test(first.log()), `graceful shutdown saved the cookies (exit ${code})`);
    const saved = JSON.parse(fs.readFileSync(cookiesFile, 'utf8'));
    check(saved.routes?.direct?.cookies.some((cookie) => cookie.name === 'cf_clearance'), 'cookies.json holds the cf_clearance');

    section('restart: the saved clearance skips the challenge');
    const challengesAfterFirst = upstream.state.challengeServes;
    const second = launch('persist-2', ports.instances[3], env);
    c = client(second.url);
    check(Boolean(await waitForReady(c)), 'second start warmed up');
    s = await c.json('/session/status');
    check(s.cookiesRestoredFromDisk && s.challengeSolvedAtWarmup === false && upstream.state.challengeServes === challengesAfterFirst,
        `restored from disk, no challenge page served (${upstream.state.challengeServes - challengesAfterFirst} new)`);
    second.kill(); // a crash this time: no shutdown save, the warmup save must be enough
    await sleep(500);
    const third = launch('persist-3', ports.instances[3], env);
    c = client(third.url);
    check(Boolean(await waitForReady(c)), 'third start (after a crash) warmed up');
    s = await c.json('/session/status');
    check(s.cookiesRestoredFromDisk && upstream.state.challengeServes === challengesAfterFirst, 'after a crash too: restored, no challenge');
    third.kill();
    await sleep(500);

    section('an expired clearance is not restored');
    const data = JSON.parse(fs.readFileSync(cookiesFile, 'utf8'));
    for (const cookie of data.routes.direct.cookies) if (cookie.name === 'cf_clearance') cookie.expires = Math.floor(Date.now() / 1000) - 60;
    fs.writeFileSync(cookiesFile, JSON.stringify(data));
    const fourth = launch('persist-4', ports.instances[3], env);
    c = client(fourth.url);
    check(Boolean(await waitForReady(c)), 'fourth start warmed up');
    check(/not restoring saved cookies - saved cf_clearance expired/.test(fourth.log()) && upstream.state.challengeServes > challengesAfterFirst,
        'expired cf_clearance skipped, challenge solved again');
    fourth.kill();
    await sleep(500);

    section('cookies saved for another site are not restored (TARGET_ORIGIN changed)');
    const foreign = JSON.parse(fs.readFileSync(cookiesFile, 'utf8'));
    for (const cookie of foreign.routes.direct.cookies) {
        cookie.domain = '.old-target.example';
        if (cookie.name === 'cf_clearance') cookie.expires = Math.floor(Date.now() / 1000) + 3600;
    }
    fs.writeFileSync(cookiesFile, JSON.stringify(foreign));
    const challengesBeforeFifth = upstream.state.challengeServes;
    const fifth = launch('persist-5', ports.instances[3], env);
    c = client(fifth.url);
    check(Boolean(await waitForReady(c)), 'fifth start warmed up');
    s = await c.json('/session/status');
    check(/not restoring the saved clearance of old-target\.example/.test(fifth.log()) && !s.cookiesRestoredFromDisk
        && upstream.state.challengeServes > challengesBeforeFifth, "the old site's clearance is skipped, the new target's challenge solved");
    fifth.kill();
}

async function mockDiscovery({ upstream, ports, tmp }) {
    console.log('\n===== mock: scripts/discover.js against the fake site =====');
    const discover = async () => {
        const run = await runDiscover(['--json', '--wait-ms', '1500'], {
            TARGET_ORIGIN: `http://127.0.0.1:${ports.site}`, TARGET_HOME_PATH: MOCK_HOME_PATH,
            STATE_DIR: path.join(tmp, 'discover'), PROXY_ENV_FILE: path.join(tmp, 'no-such.env'),
        });
        try { return { ...run, result: JSON.parse(run.out) }; } catch { return { ...run, result: null }; }
    };
    const run = await discover();
    const { result } = run;
    if (!check(run.code === 0 && Boolean(result), `discover.js finished (exit ${run.code}) and printed its result as JSON`)) return;
    const listed = (p) => result.candidates.find((x) => x.path === p);
    const [fixturesCall, liveCall] = PAGE_CALLS;
    const big = listed(fixturesCall);
    check(Boolean(big) && big.method === 'GET' && big.bytes > 20 * 1024 && big.endpoint === fixturesCall
        && /^object \{ fixtures: array\(250\), pagination: object\(4\) \}$/.test(big.shape),
    `the large JSON endpoint is listed: ${big ? `${big.method} ${big.path}, ${(big.bytes / 1024).toFixed(1)} KB, ${big.shape}` : 'missing'}`);
    check(!listed(liveCall), `the small ${liveCall} answer (under 20 KB) is left out`);
    check(result.page?.challenge === true, 'the challenge was waited out before listening');
    const socket = (result.sockets ?? []).find((s) => s.url === `ws://127.0.0.1:${ports.site}${SOCKET_PATH}`);
    check(Boolean(socket) && socket.messages >= 3 && new RegExp(`events: object\\(${SOCKET_EVENTS}\\)`).test(socket.largest?.shape ?? ''),
        `the WebSocket is listed: ${socket ? `${socket.url}, ${socket.messages} messages, largest ${socket.largest?.shape}` : 'missing'}`);
    const sent = socket?.asked?.find((a) => a.action === 'subscribeToUpcomingEvents');
    check(sent?.count === 1 && JSON.parse(sent.example).requestId === 'mock-1',
        `what the page sent on it is listed too: ${socket?.asked?.map((a) => `${a.action} x${a.count}`).join(', ') || 'nothing'}`);

    section("a page that never goes network-idle and shows no challenge (as pissbett1's)");
    upstream.setPageMode('busy');
    upstream.setChallenge(false);
    const busy = await discover();
    check(busy.code === 0 && busy.result?.page?.challenge === false && Boolean(busy.result.candidates.find((x) => x.path === fixturesCall))
        && busy.result.sockets?.length === 1, `discover.js finished (exit ${busy.code}) with ${busy.result?.candidates?.length ?? 0} candidate(s) `
        + `and ${busy.result?.sockets?.length ?? 0} socket(s)`);
}

async function runMock() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-r-test-'));
    const base = Number(process.env.MOCK_PORT_BASE) || 18300;
    const ports = {
        site: Number(process.env.MOCK_SITE_PORT) || 9911, api: base + 1, proxies: [base + 11, base + 12, base + 13],
        instances: [base + 21, base + 22, base + 23, base + 24, base + 25, base + 26, base + 27, base + 28, base + 29, base + 30, base + 31, base + 32],
    };
    console.log(`Mock run: fake meribets.com on 127.0.0.1:${ports.site}, cross-origin API :${ports.api}, proxies :${ports.proxies.join(', :')}, `
        + `proxy instances :${ports.instances.join(', :')}`);
    console.log(`Logs and state: ${tmp}`);
    let upstream;
    try {
        upstream = await startMockUpstream({ sitePort: ports.site, apiPort: ports.api, proxyPorts: ports.proxies });
    } catch (err) {
        fs.rmSync(tmp, { recursive: true, force: true });
        throw new Error(`${err.message} - choose other ports with MOCK_SITE_PORT / MOCK_PORT_BASE`);
    }
    // A run cut short - Ctrl+C, a kill, an error that ends this script - must not leave its proxies running, nor their
    // Chrome (test/support/proxy-process.js); scripts/discover.js closes its own on SIGINT.
    const profilesBefore = new Set(chromeProfiles());
    const handlersBefore = new Set(crashHandlers());
    const endAll = () => {
        killAll();
        killChrome(ports.instances);
        for (const child of discoverRuns) child.kill('SIGINT');
    };
    for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
        process.once(signal, () => {
            console.log(`\n${signal}: ending the proxies this run started, and their Chrome - logs in ${tmp}`);
            endAll();
            process.exit(code);
        });
    }
    process.once('exit', endAll);
    const started = [];
    const launch = (name, port, env, opts = {}) => {
        const proc = startProcess({ root: ROOT, port, env: { STATE_DIR: path.join(tmp, name), ...env }, logFile: path.join(tmp, `${name}.log`), ...opts });
        started.push(proc);
        return proc;
    };
    const siteOrigin = `http://127.0.0.1:${ports.site}`;
    const direct = { TARGET_ORIGIN: siteOrigin, TARGET_HOME_PATH: MOCK_HOME_PATH, CACHE_SPORTS_PREFIX: MOCK_SPORTS_PREFIX };
    const ctx = { upstream, launch, direct, ports, tmp, homeUrl: `${siteOrigin}${MOCK_HOME_PATH}` };
    const scenarios = (DISCOVER ? [mockDiscovery]
        : [mockBasicsAndPacing, mockSocketMessages, mockSportsFeed, mockCrossOriginApi, mockUpcomingMatches, mockOdds, mockLeagues, mockResultsRefresher,
            mockTopFeed, mockFootballOnly, mockResultsSafetyNet, mockNetworkOutage, mockBackoff, mockProxyPool, mockPersistence, mockDiscovery])
        .filter((scenario) => scenario.name.toLowerCase().includes(ONLY));
    if (!scenarios.length) check(false, `no mock scenario matches --only ${ONLY}`);
    try {
        for (const scenario of scenarios) {
            try {
                await scenario(ctx);
            } catch (err) {
                check(false, `${scenario.name} aborted: ${err.stack || err.message}`);
            }
            await upstream.setDown(false);
            upstream.setApiMode('ok');
            upstream.setPageMode('normal');
            upstream.setChallenge(true);
            upstream.setRefusePages(false);
            upstream.setRefuseSockets(false);
            upstream.setSocketMenu(true);
            upstream.setFeedMode('ok');
            upstream.setMeribetsPopular([]);
            upstream.state.proxies.forEach((_, i) => upstream.setProxyMode(i, 'ok'));
        }
    } finally {
        killAll(); // each instance's kill() ends its Chrome too
        section('cleanup');
        const left = chromeOf(ports.instances);
        if (!check(!left.length, `no Chrome left running by the ${started.length} proxies this run started${left.length
            ? ` (${left.length}: pid ${left.map((p) => p.pid).join(', ')})` : ''}`)) killChrome(ports.instances);
        const leftDirs = profilesLeft(profilesBefore);
        check(!leftDirs.length, `no browser profile folder of this run left in the temp folder${leftDirs.length
            ? ` (${leftDirs.length}: ${leftDirs.slice(0, 3).join(', ')}${leftDirs.length > 3 ? ', ...' : ''})` : ''}`);
        const newHandlers = () => crashHandlers().filter((pid) => !handlersBefore.has(pid));
        for (const until = Date.now() + 10_000; Date.now() < until && newHandlers().length;) await sleep(250);
        const handlers = newHandlers();
        check(!handlers.length, `the crash handlers of the run's Chrome exited with it${handlers.length ? ` (still running: pid ${handlers.join(', ')})` : ''}`);
        await upstream.close();
        if (!failures) fs.rmSync(tmp, { recursive: true, force: true });
        else console.log(`\nLogs kept in ${tmp}`);
    }
}

// ---------------------------------------------------------------------------

try {
    if (DISCOVER && MODE !== 'mock') await runDiscoverLive();
    else if (MODE === 'mock') await runMock();
    else await runLive();
} catch (err) {
    check(false, `test run aborted: ${err.stack || err.message}`);
}
if (DISCOVER && MODE !== 'mock') process.exit(0); // discovery against the live target only reports
console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
