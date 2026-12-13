import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createHash, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import express from 'express';
import puppeteer from 'puppeteer';
import { config, ROOT } from './config/env.js';
import { Pacer, PacingQueueFull } from './pacer.js';
import { ProxyPool } from './proxy-pool.js';
import { Telemetry } from './telemetry.js';
import { BlockBackoff, parseRetryAfter } from './session.js';
import { CookieStore, clearanceInfo, isExpired, pickCookie } from './persist.js';
import { cookieForHosts, endpointPathUnder, targetHosts } from './target.js';
import { SocketLog } from './websocket.js';
import { NetworkWatch } from './network.js';
import { FeedState, isSiteMenu, openFeedSocket, sportsRequest, summarizeSnapshot } from './feed.js';
import { ResultsBook, resultsSourceOf } from './results.js';
import {
    COUNTRIES_PATH, COUNTRY_NAMES_PATH, EVENT_PREMATCH, LEAGUES_PATH, LEAGUE_NAMES_PATH, SPORTS_LIST_PATH, SPORT_NAMES_PATH, TEAM_NAMES_PATH,
    FOOTBALL, countriesOf, isReadSport, leagueCatalogue, leaguesOf, listEvent, listEvents, matchListPaths, mergeLists, namesOf, sequencesOf, upcomingEvents,
    upcomingMatches,
} from './matches.js';
import {
    ALL_ODDS_PATH, BATCH, FORM_TYPE, KEYS_PATH, LIVE_ALL_ODDS_PATH, LIVE_LIST_PATH, MAIN_ODDS_PATH, MARKET_NAMES_PATH,
    decryptAnswer, eventMarkets, formEncode, marketNamesOf, oddsByEvent, parseKeys, requestBody,
} from './odds.js';
import { POPULAR_LEAGUES_FORM, POPULAR_LEAGUES_PATH, TopFeed, WEIGHTS, notRealMatch, popularLeaguesOf, rankLeagues, selectTop } from './top.js';
import zlib from 'node:zlib';

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Settings - config/env.js reads proxy.env / environment variables and validates them
// ---------------------------------------------------------------------------

const {
    PORT, HOST, PROXY_TOKEN, TARGET_ORIGIN, TARGET_HOME_URL, TARGET_API_BASE, CHROME_PATH, CHROME_EXTRA_ARGS, REQUEST_TIMEOUT_MS,
    MAX_CONCURRENT_PAGES, MAX_QUEUE, BREAKER_THRESHOLD, BREAKER_OPEN_MS, PROXY_MODE,
    SESSION_MAX_AGE_MS, BROWSER_MAX_AGE_MS, WATCHDOG_INTERVAL_MS, PROBE_TIMEOUT_MS,
    CACHE_MAX_BYTES, CACHE_TTL_SCALE, PAUSE_STALE_MAX_MS,
} = config;
// /api/fetch?endpoint=/path calls TARGET_API_BASE + /path, and never anything outside it.
const underApiBase = (url) => endpointPathUnder(url, TARGET_API_BASE) !== null;
const TARGET_HOSTS = targetHosts(config); // saved cookies of other hosts (an earlier target) are never put back
const SUPERVISED = typeof process.send === 'function'; // started by start.js (IPC channel present)
// Tags our Chrome so copies orphaned by a crashed run can be found and killed. Chrome ignores unknown switches.
const INSTANCE_MARKER = `--mr-hulu1-proxy=port${String(PORT).padStart(5, '0')}`;
const IDLE_ROUTE_MS = 10 * 60_000; // sessions of routes nobody used for this long are closed

// ---------------------------------------------------------------------------
// Logging and helpers
// ---------------------------------------------------------------------------

const startedAt = Date.now();
const stamp = () => new Date().toISOString();
const log = (...args) => console.log(stamp(), ...args);
const logWarn = (...args) => console.warn(stamp(), 'WARN', ...args);
const logError = (...args) => console.error(stamp(), ...args);
const logCritical = (...args) => console.error(stamp(), 'CRITICAL', ...args);
const logger = { info: log, warn: logWarn, error: logError, critical: logCritical };
const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const retryAfter = (ms) => ({ 'Retry-After': String(Math.max(1, Math.ceil(ms / 1000))) });
const relative = (file) => path.relative(ROOT, file) || file;

const lastLogged = new Map();
/** log(), but at most once per `ms` for the same `key` - for things that repeat on every request. */
function logEvery(ms, key, write, ...args) {
    if (Date.now() - (lastLogged.get(key) || 0) < ms) return;
    lastLogged.set(key, Date.now());
    write(...args);
}

class HttpError extends Error {
    constructor(status, message, extra = {}, headers = {}) {
        super(message);
        this.status = status;
        this.extra = extra;     // merged into the JSON error body
        this.headers = headers; // e.g. Retry-After
    }
}

/** Upstream calls are held back after 403/429 answers (see session.js). */
class UpstreamPausedError extends HttpError {
    constructor(gate) {
        const secs = Math.ceil(gate.retryInMs / 1000);
        super(503, gate.paused
            ? `upstream paused for ${secs}s after ${gate.blocks} blocked answers (403/429) in a row`
            : `upstream backing off for ${secs}s after a blocked answer (403/429)`,
        { backoff: { consecutiveBlocks: gate.blocks, paused: gate.paused, retryInSec: secs } }, retryAfter(gate.retryInMs));
        this.gateClosed = true;
    }
}

const timeoutError = () => new HttpError(504, `timed out after ${REQUEST_TIMEOUT_MS / 1000}s`);

/** Rejects with `message` if `promise` hasn't settled within `ms`. */
function withTimeout(promise, ms, message) {
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function killProcessTree(pid) {
    if (!pid) return;
    if (process.platform === 'win32') {
        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
    } else {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
}

// ---------------------------------------------------------------------------
// Operational modules - each one is tested on its own (test/*.test.js)
// ---------------------------------------------------------------------------

const pacer = new Pacer({ jitterMs: config.REQUEST_JITTER_MS, minIntervalMs: config.REQUEST_MIN_INTERVAL_MS });
const telemetry = new Telemetry({
    windowMs: config.BLOCK_WARN_WINDOW_MS, warnPct: config.BLOCK_WARN_PCT, minSamples: config.BLOCK_WARN_MIN_SAMPLES, logger,
});
const backoff = new BlockBackoff({
    stepsMs: config.BLOCK_BACKOFF_STEPS_MS, pauseMs: config.BLOCK_PAUSE_MS, resetAfterOk: config.BLOCK_RESET_AFTER_OK, logger,
});
const proxyPool = new ProxyPool({ mode: PROXY_MODE, benchMs: config.PROXY_BENCH_MS, failThreshold: config.PROXY_FAIL_THRESHOLD });
const cookieStore = new CookieStore({
    file: config.COOKIES_FILE, legacyFiles: [path.join(config.STATE_DIR, `cookies-${PORT}.json`)], logger,
});
const cookiesOnDisk = cookieStore.load();
const feed = new FeedState({ refreshMs: config.FEED_REFRESH_MS, timeoutMs: config.FEED_TIMEOUT_MS, staleMs: config.FEED_STALE_MS });
const results = new ResultsBook({
    keepMs: config.RESULTS_KEEP_MS, file: config.RESULTS_ENABLED ? config.RESULTS_FILE : null, sports: config.SPORTS, logger,
    inferAfterMs: config.RESULTS_INFER_MS, confirmMs: Math.min(30_000, (config.RESULTS_LIVE_MS || 60_000) / 2), // two lists this far apart
    resumeGraceMs: 2 * (config.RESULTS_LIVE_MS || 60_000), // a socket listening again after a gap: two lists' time to speak of a match
    gapWaitMs: 10 * (config.RESULTS_LIVE_MS || 60_000), // a socket down: ten lists' time to come back before what left is guessed
    // What the top feed leaves out as no real match gets no result either: a copy of a league for corners or cards has the
    // real match's teams and kickoff, and its score counts those (results.js)
    leftOut: (match) => notRealMatch(match, {
        esports: config.TOP_EXCLUDE_ESPORTS, simulated: config.TOP_EXCLUDE_SIMULATED, special: config.TOP_EXCLUDE_SPECIAL,
    }),
});
const resultsOnDisk = results.load();
const top = new TopFeed({ file: config.TOP_ENABLED ? config.TOP_FILE : null, oddsAgeScale: config.TOP_ODDS_AGE_SCALE, logger });
const topOnDisk = top.load(); // served at once, marked stale until the first selection of this run
// Whether the site can be reached at all (network.js): a TCP connection to the API's host, every NETWORK_CHECK_SEC.
const apiAddress = new URL(TARGET_API_BASE);
const network = new NetworkWatch({
    host: apiAddress.hostname.replace(/^\[|\]$/g, ''), // an IPv6 address without its brackets
    port: Number(apiAddress.port) || (apiAddress.protocol === 'https:' ? 443 : 80),
    everyMs: config.NETWORK_CHECK_MS,
    timeoutMs: Math.min(PROBE_TIMEOUT_MS, 5_000),
});
// While the checks say the site cannot be reached, one session rebuild this often tries the site itself all the same: its
// success ends the wait, should the checks be wrong on this server.
const NETWORK_TRIAL_MS = 5 * 60_000;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const pool = {
    browser: null,          // the browser new work goes to
    browsers: new Set(),    // every browser launched and not yet closed (all closed on shutdown)
    generation: 0,          // bumped whenever pool.browser is replaced
    replacing: null,        // the running replaceBrowser() launch, shared by all callers
    launchedAt: 0,
    relaunches: 0,
    userAgent: null,
    everWarm: false,
    activePages: 0,
    waiters: [],            // callers queued for a page slot
    observed: new Map(),    // XHR/fetch calls the site itself made, keyed by "METHOD url"
    shuttingDown: false,
};
const routes = new Map(); // "direct" / "proxy:host:port" -> route
let server = null;
let watchdogTimer = null;
let cookieTimer = null;
const RESULTS_SAVE_MS = 30_000;
let resultsTimer = null;
let feedTimer = null;
let refreshTimer = null;
let topTimer = null;
let topOddsTimer = null;
let topSaveTimer = null;
let orphanSweep = Promise.resolve(); // browsers launch only after leftover Chrome processes are gone

// ---------------------------------------------------------------------------
// Process-level safety nets
// ---------------------------------------------------------------------------

process.on('uncaughtException', (err) => {
    logError('=== UNCAUGHT EXCEPTION ===', err.stack || err.message);
    // Under start.js a clean restart beats running on in an unknown state; standalone, keep serving.
    if (SUPERVISED) shutdown('uncaught exception', 1);
});
process.on('unhandledRejection', (reason) => {
    logError('=== UNHANDLED REJECTION ===', reason?.stack || reason); // Puppeteer emits some harmless ones
});
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGHUP', () => shutdown('SIGHUP'));                 // console window closed (Windows)
process.on('message', (msg) => { if (msg?.cmd === 'shutdown') shutdown('stop requested by start.js'); });
process.on('disconnect', () => shutdown('start.js went away')); // never outlive the supervisor

// ---------------------------------------------------------------------------
// Routes: how upstream calls leave this server - "direct", or through one proxy from proxies.txt.
// Each route has its own browser context, so its own cookies (a Cloudflare clearance only works
// from the IP that earned it), and its own warmed-up session page.
// ---------------------------------------------------------------------------

const routeKeyFor = (entry) => (entry ? `proxy:${entry.id}` : 'direct');
const hasLiveSession = (route) => Boolean(route?.session && !route.session.dead && route.session.browser.connected);

function routeFor(entry) {
    const key = routeKeyFor(entry);
    let route = routes.get(key);
    if (!route) {
        const label = entry ? entry.id : 'direct';
        const saved = cookieStore.usableFor(key);
        if (saved.reason && saved.reason !== 'no saved cookies') {
            log(`[cookies] ${label}: not restoring saved cookies - ${saved.reason}`);
        }
        // Only the target's own cookies, and only with a clearance among them. After TARGET_ORIGIN changed, the old
        // site's clearance would otherwise show as valid in /session/status and hold off clearance-expiry refreshes.
        const ours = saved.cookies.filter((c) => cookieForHosts(c, TARGET_HOSTS));
        const cookies = clearanceInfo(ours).present ? ours : [];
        const foreign = saved.cookies.find((c) => c.name === 'cf_clearance' && !cookieForHosts(c, TARGET_HOSTS));
        if (foreign) {
            log(`[cookies] ${label}: not restoring the saved clearance of ${String(foreign.domain).replace(/^\./, '')} `
                + `- the target is ${TARGET_HOSTS.join(', ')}`);
        }
        route = {
            key,
            label,
            proxy: entry,
            removed: false,
            context: null,           // its browser context (proxy routes; direct uses the default context)
            contextBrowser: null,
            restoredContext: null,   // the context saved cookies were last put into
            session: null,           // { id, route, page, browser, createdAt, lastVerifiedAt, challengeSolved, inflight, dead, retired }
            refreshing: null,
            wantNewBrowser: false,
            refreshes: 0,
            refreshFailures: 0,      // in a row
            browserFailures: 0,      // ... of them, those Chrome may be the cause of: not the site's own HTTP 5xx answers
            nextRefreshAt: 0,        // backoff after failed warmups
            lastRefresh: null,
            cookies,                 // latest known cookies of this route
            cookiesAt: 0,
            restoredFromDisk: cookies.length > 0,
            lastUsedAt: 0,
            usesSockets: false,      // its pages got data over WebSockets (the watchdog then expects them to keep doing so)
        };
        routes.set(key, route);
    } else if (entry) {
        route.proxy = entry; // latest entry after a proxies.txt reload
    }
    return route;
}

const directRoute = routeFor(null);

/** Routes that should have a warm session right now. */
function wantedRoutes() {
    if (PROXY_MODE === 'direct') return [directRoute];
    const healthy = proxyPool.entries.filter((e) => !proxyPool.isBenched(e));
    if (!healthy.length) return [directRoute]; // every proxy benched: calls fall back to direct
    return PROXY_MODE === 'pool' ? [routeFor(healthy[0])] : healthy.map(routeFor);
}

const primaryRoute = () => wantedRoutes()[0];

function loadProxyFile() {
    let text = '';
    try {
        text = fs.readFileSync(config.PROXY_FILE, 'utf8');
    } catch (err) {
        logWarn(`[proxies] cannot read ${config.PROXY_FILE}: ${err.code || err.message}`);
    }
    const result = proxyPool.load(text);
    const fileName = path.basename(config.PROXY_FILE);
    for (const e of result.errors) logWarn(`[proxies] ${fileName} line ${e.line}: ${e.message}`);
    // Proxies that were removed, or whose address or credentials changed, start over.
    for (const id of [...result.removed, ...result.changed]) {
        const route = routes.get(`proxy:${id}`);
        if (!route) continue;
        const removed = result.removed.includes(id);
        route.removed = removed;
        retireRoute(route, removed ? `removed from ${fileName}` : `changed in ${fileName}`);
        if (removed) routes.delete(route.key);
    }
    for (const entry of proxyPool.entries) routeFor(entry);
    log(`[proxies] mode ${PROXY_MODE}: ${proxyPool.size} proxies in ${fileName}`
        + (result.added.length || result.removed.length ? ` (${result.added.length} added, ${result.removed.length} removed)` : ''));
    if (!proxyPool.size) logWarn(`[proxies] PROXY_MODE=${PROXY_MODE} but ${fileName} has no usable proxies - calls go direct (X-Proxy: fallback)`);
    return result;
}
if (PROXY_MODE !== 'direct') loadProxyFile();

// ---------------------------------------------------------------------------
// Browser - one Chrome shared by all routes
// ---------------------------------------------------------------------------

async function launchBrowser() {
    log('[browser] launching Chrome...');
    const browser = await puppeteer.launch({
        headless: true,
        executablePath: fs.existsSync(CHROME_PATH) ? CHROME_PATH : undefined, // fall back to Puppeteer's Chrome
        args: [
            '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
            // Session pages run for an hour: Chrome must not slow down their timers (e.g. a socket's heartbeat)
            // while another page is in front or they count as hidden.
            '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
            INSTANCE_MARKER, ...CHROME_EXTRA_ARGS,
        ],
        protocolTimeout: 60_000, // a stuck DevTools call fails after 60s instead of Puppeteer's default 180s
    });
    pool.browsers.add(browser);
    browser.on('disconnected', () => onBrowserGone(browser));
    try {
        // Keep the UA consistent with the Chrome actually running, minus the "Headless" marker.
        pool.userAgent = (await browser.userAgent()).replace('HeadlessChrome', 'Chrome');
        log(`[browser] ready (pid ${browser.process()?.pid}, ${await browser.version()})`);
    } catch (err) {
        await closeBrowser(browser);
        throw err;
    }
    return browser;
}

const closing = new WeakSet(); // browsers this process closes itself: their disconnect is expected

function onBrowserGone(browser) {
    pool.browsers.delete(browser);
    if (closing.has(browser) || pool.shuttingDown) return;
    const current = browser === pool.browser;
    const serving = [...routes.values()].filter((route) => route.session?.browser === browser);
    if (!current && !serving.length) return; // a replaced browser nothing used any more
    logError(`[browser] disconnected (crash?) - ${current ? 'replacing it' : `a replaced browser that still served ${serving.map((r) => r.label).join(', ')}`}`);
    if (current) pool.browser = null;
    for (const route of routes.values()) {
        if (route.contextBrowser === browser) {
            route.context = null;
            route.contextBrowser = null;
        }
    }
    for (const route of serving) {
        route.session.dead = true;
        refreshRoute(route, 'browser disconnected', { newBrowser: current }).catch(() => {});
    }
}

async function closeBrowser(browser) {
    closing.add(browser);
    const pid = browser.process()?.pid;
    try {
        await withTimeout(browser.close(), 10_000, 'browser.close() timed out');
    } catch {
        killProcessTree(pid); // unresponsive: kill it outright
    }
    pool.browsers.delete(browser);
}

/**
 * Closes a replaced browser once nothing needs it. Requests still running on it get until their deadline, and a
 * session that has not moved to the new browser yet (its warmup there failed) keeps it open: that session is still
 * serving, and closing its browser would turn a failed planned refresh into an outage.
 */
function retireBrowser(browser) {
    const notBefore = Date.now() + REQUEST_TIMEOUT_MS + 5_000;
    const timer = setInterval(() => {
        if (!browser.connected) return clearInterval(timer);
        if (Date.now() < notBefore || [...routes.values()].some((r) => r.session?.browser === browser && !r.session.dead)) return;
        clearInterval(timer);
        closeBrowser(browser);
    }, 5_000);
    timer.unref();
}

/**
 * Launches a browser to replace the current one - once, however many routes ask at the same time.
 * `seenGeneration` is the generation the caller saw: if it was replaced since, that one is used.
 */
function replaceBrowser(seenGeneration) {
    if (pool.generation !== seenGeneration && pool.browser?.connected) return Promise.resolve(pool.browser);
    pool.replacing ??= (async () => {
        await orphanSweep;
        const browser = await launchBrowser();
        const old = pool.browser;
        pool.browser = browser;
        pool.generation++;
        if (pool.launchedAt) pool.relaunches++;
        pool.launchedAt = Date.now();
        if (old) retireBrowser(old);
        return browser;
    })().finally(() => { pool.replacing = null; });
    return pool.replacing;
}

const ensureBrowser = () => (pool.browser?.connected ? Promise.resolve(pool.browser) : replaceBrowser(pool.generation));

/** Planned or forced browser replacement: new browser first, then every route with a session moves over. */
async function rotateBrowser(reason) {
    log(`[browser] replacing Chrome (${reason})`);
    await replaceBrowser(pool.generation);
    for (const route of routes.values()) {
        if (route.session && route.session.browser !== pool.browser) await refreshRoute(route, 'browser replaced').catch(() => {});
    }
}

/** Kills Chrome processes that a crashed earlier run of this proxy (same port) left behind. */
async function killOrphanedChrome() {
    try {
        let pids;
        if (process.platform === 'win32') {
            const script = `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | `
                + `Where-Object { $_.CommandLine -like '*${INSTANCE_MARKER}*' } | ForEach-Object { $_.ProcessId }`;
            const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
                { timeout: 30_000, windowsHide: true });
            pids = stdout.split(/\s+/).filter(Boolean).map(Number);
        } else {
            const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,args='], { timeout: 10_000 });
            pids = stdout.split('\n').filter((line) => line.includes(INSTANCE_MARKER)).map((line) => Number.parseInt(line, 10));
        }
        pids = pids.filter((pid) => pid > 0 && pid !== process.pid);
        pids.forEach(killProcessTree);
        if (pids.length) log(`[startup] killed ${pids.length} Chrome process(es) left over from a previous run`);
    } catch (err) {
        logError('[startup] could not check for leftover Chrome processes:', err.message);
    }
}

async function contextFor(route, browser) {
    if (!route.proxy) return browser.defaultBrowserContext();
    if (route.context && route.contextBrowser === browser) return route.context;
    route.context = await browser.createBrowserContext({ proxyServer: route.proxy.server });
    route.contextBrowser = browser;
    return route.context;
}

async function acquireSlot() {
    if (pool.activePages < MAX_CONCURRENT_PAGES) { pool.activePages++; return; }
    await new Promise((resolve) => pool.waiters.push(resolve)); // slot is handed over by releaseSlot
}

function releaseSlot() {
    const next = pool.waiters.shift();
    if (next) next();
    else pool.activePages--;
}

/**
 * A new page on `route` (legacy /fetch). Always pair with `await release()`,
 * which closes the page and frees its concurrency slot.
 */
async function getPage(route) {
    await acquireSlot();
    try {
        const browser = await ensureBrowser();
        const page = await (await contextFor(route, browser)).newPage();
        if (route.proxy?.username) await page.authenticate({ username: route.proxy.username, password: route.proxy.password });
        await page.setUserAgent(pool.userAgent);
        let released = false;
        const release = async () => {
            if (released) return;
            released = true;
            releaseSlot();
            await page.close().catch(() => {});
        };
        return { page, release };
    } catch (err) {
        releaseSlot();
        throw err;
    }
}

// ---------------------------------------------------------------------------
// Observed API traffic: the real API host/paths/headers, visible at /api/observed
// ---------------------------------------------------------------------------

const MAX_OBSERVED = 200;
const SENSITIVE_HEADER = /^(cookie|authorization|x-.*token.*|x-.*auth.*)$/i;

function watchApiTraffic(page) {
    page.on('response', (res) => {
        const req = res.request();
        const type = req.resourceType();
        if (type !== 'xhr' && type !== 'fetch') return;
        if (req.url().includes('/cdn-cgi/')) return; // Cloudflare's own beacon/challenge traffic
        const headers = {};
        for (const [k, v] of Object.entries(req.headers())) {
            if (k.startsWith(':')) continue; // HTTP/2 pseudo-headers
            headers[k] = SENSITIVE_HEADER.test(k) ? `<${v.length} chars>` : v;
        }
        const key = `${req.method()} ${req.url()}`;
        pool.observed.delete(key);
        pool.observed.set(key, {
            method: req.method(),
            url: req.url(),
            status: res.status(),
            contentType: res.headers()['content-type'] || '',
            requestHeaders: headers,
            at: new Date().toISOString(),
        });
        if (pool.observed.size > MAX_OBSERVED) pool.observed.delete(pool.observed.keys().next().value);
        takeForResults(res);
    });
}

/** The page's own match lists and sport names, for the results' names (results.js) - read from its answers, never asked. */
function takeForResults(res) {
    if (!config.RESULTS_ENABLED || !res.ok() || !underApiBase(res.url())) return;
    const pathname = endpointPathUnder(new URL(res.url()), TARGET_API_BASE);
    if (!pathname || !resultsSourceOf(pathname)) return;
    if (process.env.DEBUG_RESULTS) log(`[results] reading ${res.request().method()} ${pathname}`);
    res.text().then((body) => {
        // An encrypted answer (the live list POSTed by the proxy itself, X-Type: Encrypted) is not read here: the results
        // refresher hands it over decrypted (refreshResults).
        if (!/^\s*[{[]/.test(body)) return;
        const took = results.takeApi(pathname, JSON.parse(body));
        if (process.env.DEBUG_RESULTS) log(`[results] ${pathname}: ${body.length} bytes, taken ${took}, ${results.events.size} events`);
    }).catch((err) => {
        // The page moved on before its answer was read (it happens on navigations): the next list brings the same events.
        if (process.env.DEBUG_RESULTS || !/No resource with given identifier|Target closed|Session closed|detached/i.test(err.message)) {
            logEvery(10 * 60_000, 'results-list', logWarn, `[results] could not read ${pathname}: ${err.message}`);
        }
    });
}

function apiBaseSeen() {
    for (const call of pool.observed.values()) if (underApiBase(call.url)) return true;
    return false;
}

let apiBaseWarned = false;
function warnIfApiBaseUnseen() {
    if (apiBaseWarned || pool.observed.size === 0 || apiBaseSeen()) return;
    apiBaseWarned = true;
    const hosts = [...new Set([...pool.observed.values()].map((c) => new URL(c.url).host))];
    logWarn(`[session] the site made no calls under ${TARGET_API_BASE} while loading - it called ${hosts.join(', ')}. `
        + 'If its API lives elsewhere, set TARGET_API_BASE (details: GET /api/observed, node scripts/discover.js).');
}

/**
 * Records what the page's own WebSockets receive, for GET /api/ws/messages - through a DevTools session of its
 * own, so nothing is injected into the page and nothing is sent on the sockets. `onClosed(socketId)` is called when one closes.
 */
async function watchSockets(page, socketLog, onClosed = null) {
    const safely = (record) => (event) => {
        try {
            record(event);
        } catch (err) {
            logEvery(60_000, 'ws-record', logWarn, `[session] could not record a WebSocket message: ${err.message}`);
        }
    };
    // A socket the site refuses (HTTP 403/429 instead of the switch to WebSocket) is a refusal like an API call's: every
    // route backs off. Chrome reports it as the handshake's answer, or only as a frame error naming the code.
    const refused = (requestId, status, retryAfterValue) => backoff.record(status, {
        retryAfterMs: parseRetryAfter(retryAfterValue), detail: `WebSocket ${socketLog.sockets.get(requestId)?.url ?? 'handshake'}`,
    });
    try {
        const cdp = await page.createCDPSession();
        cdp.on('Network.webSocketCreated', safely(({ requestId, url }) => socketLog.opened(requestId, url)));
        cdp.on('Network.webSocketFrameReceived', safely(({ requestId, response }) => socketLog.received(requestId, response)));
        cdp.on('Network.webSocketClosed', safely(({ requestId }) => {
            socketLog.closed(requestId);
            onClosed?.(requestId);
        }));
        cdp.on('Network.webSocketHandshakeResponseReceived', safely(({ requestId, response }) => {
            if (response?.status !== 403 && response?.status !== 429) return;
            const headers = Object.entries(response.headers ?? {});
            refused(requestId, response.status, headers.find(([name]) => name.toLowerCase() === 'retry-after')?.[1]);
        }));
        cdp.on('Network.webSocketFrameError', safely(({ requestId, errorMessage }) => {
            const code = /handshake.*response code:?\s*(403|429)\b/i.exec(errorMessage ?? '')?.[1];
            if (code) refused(requestId, Number(code));
        }));
        await cdp.send('Network.enable');
    } catch (err) {
        logWarn(`[session] not recording this page's WebSocket messages: ${err.message}`);
    }
}

// ---------------------------------------------------------------------------
// Sessions: one long-lived page on TARGET_HOME_URL per route. API calls run inside it, so they carry the
// site's origin, cookies and request style. Rebuilt blue/green - the old page keeps serving until the
// new one is ready - when it breaks, when Cloudflare challenges again, and on a schedule.
// ---------------------------------------------------------------------------

const isChallengeTitle = (title) => /just a moment|attention required|checking your browser/i.test(title || '');
// Pages that keep connections open (WebSockets, server-sent events, polling) never go network-idle: navigations
// wait for the document only, then give the page's own calls up to SETTLE_MS to finish - without failing on it.
const SETTLE_MS = 10_000;
const settle = (page, ms = SETTLE_MS) => page.waitForNetworkIdle({ idleTime: 500, concurrency: 2, timeout: Math.max(1, ms) }).catch(() => {});
// Warmup errors that point at the proxy rather than at the site.
const PROXY_FAULT = /ERR_(PROXY|TUNNEL|EMPTY_RESPONSE|CONNECTION_(RESET|CLOSED|REFUSED|FAILED|TIMED_OUT)|TIMED_OUT|INVALID_AUTH_CREDENTIALS|SOCKS)|Navigation timeout|answered HTTP 5\d\d/i;
// How long a new page waits for the site's menu on its socket before its first feed snapshot (firstFeedSnapshot).
const FEED_MENU_WAIT_MS = 10_000;
// How long a whole warmup may take (buildSession): the page load, a challenge, settling, TARGET_THEN_PATHS and the
// feed's first snapshot - each bounded on its own - plus a minute for cookies and to spare.
const SESSION_BUILD_LIMIT_MS = REQUEST_TIMEOUT_MS + 30_000 + SETTLE_MS
    + config.TARGET_THEN_PATHS.length * (config.TARGET_THEN_WAIT_MS + PROBE_TIMEOUT_MS)
    + (config.FEED_ENABLED ? FEED_MENU_WAIT_MS + config.FEED_TIMEOUT_MS + PROBE_TIMEOUT_MS : 0) + 60_000;

async function waitForChallengeToClear(page, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const title = await page.title().catch(() => '');
        if (!isChallengeTitle(title)) return true;
        await sleep(1000);
    }
    return false;
}

let sessionSeq = 0;

async function createSession(route, browser) {
    const context = await contextFor(route, browser);
    if (route.restoredContext !== context) {
        // A fresh context: put this route's saved cookies back before navigating, so a valid clearance skips the challenge.
        route.restoredContext = context;
        const cookies = route.cookies.filter((c) => !isExpired(c));
        if (cookies.length) {
            try {
                await context.setCookie(...cookies);
                const clearance = clearanceInfo(cookies);
                log(`[browser] restored ${cookies.length} saved cookies${route.proxy ? ` for ${route.label}` : ''}`
                    + (clearance.present ? ` (cf_clearance valid until ${iso(clearance.expiresAt) ?? 'the session ends'})` : ''));
            } catch (err) {
                logError(`[browser] could not restore saved cookies for ${route.label}:`, err.message);
            }
        }
    }
    const page = await context.newPage();
    const session = {
        id: ++sessionSeq, route, page, browser, createdAt: Date.now(), lastVerifiedAt: 0, challengeSolved: false,
        inflight: 0, dead: false, retired: false, socketLog: new SocketLog({ maxBytes: config.WS_BUFFER_BYTES }),
        feed: null, // the sports feed on this page (watchFeed)
    };
    watchFeed(session); // before the page loads: the site's menu is the first thing its socket receives
    if (config.RESULTS_ENABLED) session.socketLog.listen((value, { id }) => {
        if (value?.target === 'ReceiveEventUpdates') session.updatesSocket = id; // its closing is a gap in what the results hear
        if (process.env.DEBUG_RESULTS && value?.target === 'ReceiveEventUpdates') {
            try {
                const c = value.arguments.at(-1) === true;
                for (const u of (c ? JSON.parse(zlib.gunzipSync(Buffer.from(value.arguments[0], 'base64'))) : value.arguments[0]) ?? []) {
                    if (u.AI === 3 && !results.results.has(u.AA)) log(`[results] DEBUG finished ${u.AA} ${u.AF} known=${results.events.has(u.AA)} events=${results.events.size} c=${c}`);
                }
            } catch (e) { log('[results] DEBUG', e.message); }
        }
        results.takeSocket(value);
    });
    try {
        if (route.proxy?.username) await page.authenticate({ username: route.proxy.username, password: route.proxy.password });
        await page.setUserAgent(pool.userAgent);
        if (config.PAGE_VIEWPORT) await page.setViewport(config.PAGE_VIEWPORT);
        watchApiTraffic(page);
        await watchSockets(page, session.socketLog, (socketId) => socketClosed(session, socketId)); // before the page loads, so its sockets are seen from the start
        page.on('error', (err) => markSessionBroken(session, `page crashed: ${err.message}`));
        page.on('close', () => markSessionBroken(session, 'page closed'));
        const res = await page.goto(TARGET_HOME_URL, { waitUntil: 'domcontentloaded', timeout: REQUEST_TIMEOUT_MS });
        const status = res?.status() ?? 0;
        if (status >= 500) throw new Error(`warmup page answered HTTP ${status}`);
        const title = await page.title().catch(() => '');
        session.challengeSolved = isChallengeTitle(title);
        if ((status === 403 || status === 429) && !session.challengeSolved) {
            // The site refuses this client right now: back off as for an API refusal, and keep the session that still
            // works (its feed keeps running). With none left, this page is tried anyway - calls decide.
            backoff.record(status, {
                retryAfterMs: parseRetryAfter(res.headers()['retry-after']),
                detail: `warmup ${new URL(TARGET_HOME_URL).pathname}: ${title ? `"${title.replace(/\s+/g, ' ').trim().slice(0, 100)}"` : 'no title'}`,
            });
            if (hasLiveSession(route)) {
                throw Object.assign(new Error(`warmup page answered HTTP ${status} - the current session keeps serving`), { refused: true });
            }
        }
        if (!(await waitForChallengeToClear(page, 30_000))) throw new Error('challenge page still showing after 30s');
        await settle(page); // the page's API calls, cookies and sockets
        await visitThenPaths(session);
        // Before the session goes live: readers that start over with it (reset: true) find every match at once.
        await firstFeedSnapshot(session);
        session.lastVerifiedAt = Date.now();
        pool.everWarm = true;
        await snapshotCookies(route, { browser, force: true });
        cookieStore.save();
        warnIfApiBaseUnseen();
        log(`[session] #${session.id} ready${route.proxy ? ` via ${route.label}` : ''} (status ${res?.status()}, `
            + `${session.challengeSolved ? 'challenge solved' : 'no challenge shown'}, ${route.cookies.length} cookies, `
            + `${pool.observed.size} API calls observed)`);
        return session;
    } catch (err) {
        session.retired = true; // closing it below is not a breakage
        stopFeed(session);
        await page.close().catch(() => {});
        throw err;
    }
}

/**
 * createSession, bounded as a whole: a warmup that hangs (a renderer that stops answering between Puppeteer's own
 * timeouts) must never hold the route's refresh - and so every later refresh - forever. A session that comes in
 * after the limit is closed.
 */
async function buildSession(route, browser) {
    const building = createSession(route, browser);
    try {
        return await withTimeout(building, SESSION_BUILD_LIMIT_MS, `session warmup took longer than ${Math.round(SESSION_BUILD_LIMIT_MS / 1000)}s`);
    } catch (err) {
        building.then((late) => {
            late.retired = true;
            stopFeed(late);
            late.page.close().catch(() => {});
        }, () => {});
        throw err;
    }
}

// TARGET_THEN_PATHS: after the home page, the session page moves on to these pages one after another inside the site,
// as a visitor does - by the page's own link when it shows one, else through the app's router (pushState, popstate) -
// so the single-page app keeps its socket and subscribes to each page's data, which GET /api/ws/messages records like
// the home page's. Some pages subscribe only when reached this way, not when loaded directly. The page stays on the
// last one. A step that fails is logged and skipped; it never fails the session.
const THEN_LINK_WAIT_MS = 30_000; // how long a then-path's link may take to appear (the wait ends when it does)

async function visitThenPaths(session) {
    for (const path of config.TARGET_THEN_PATHS) {
        try {
            // An app may draw its links after the page settled: the router is the fallback, not the first try (meribets'
            // router took /sport/live to /casino/slot, or to a live page without its sportsbook, while its own link took it
            // to the live sportsbook, 12 Dec 2026). meribets draws it once the page has loaded - 8 to 15s, sometimes later.
            await session.page.waitForFunction(
                (p) => [...document.querySelectorAll('a[href]')].some((a) => a.getAttribute('href') === p),
                { timeout: Math.max(THEN_LINK_WAIT_MS, config.TARGET_THEN_WAIT_MS), polling: 250 }, path,
            ).catch(() => {});
            const how = await withTimeout(session.page.evaluate((p) => {
                const link = [...document.querySelectorAll('a[href]')].find((a) => a.getAttribute('href') === p);
                if (link) {
                    link.click();
                    return 'its link';
                }
                history.pushState({}, '', p);
                dispatchEvent(new PopStateEvent('popstate', { state: {} }));
                return 'the router';
            }, path), PROBE_TIMEOUT_MS, 'page did not answer');
            await sleep(config.TARGET_THEN_WAIT_MS);
            const at = await session.page.evaluate(() => location.pathname).catch(() => '?');
            (how === 'its link' && at === path ? log : logWarn)(`[session] #${session.id} moved on to ${path} by ${how}`
                + `${at === path ? '' : ` - but the page is at ${at}`}${how === 'its link' ? ''
                    : ` (no link to it after ${Math.max(THEN_LINK_WAIT_MS, config.TARGET_THEN_WAIT_MS) / 1000}s: the app may not show what its link would)`}`);
        } catch (err) {
            logWarn(`[session] #${session.id} could not move on to ${path}: ${err.message}`);
        }
    }
}

function markSessionBroken(session, reason) {
    if (session.dead || session.retired) return;
    session.dead = true;
    session.retired = true;
    stopFeed(session);
    session.page.close().catch(() => {}); // frees a hung renderer right away; calls on it fail over to the next session
    const { route } = session;
    if (session !== route.session || route.removed || pool.shuttingDown) return;
    results.socketGap(); // its socket is gone with it: what ends until the next page listens is not heard
    logError(`[session] ${route.label}: session #${session.id} broken: ${reason}`);
    refreshRoute(route, reason).catch(() => {});
}

async function retireSession(session) {
    session.retired = true;
    stopFeed(session);
    const until = Date.now() + REQUEST_TIMEOUT_MS;
    while (session.inflight > 0 && !session.dead && Date.now() < until) await sleep(250); // let running calls finish
    await session.page.close().catch(() => {});
}

/** Closes a route's session and context (its cookies stay saved for next time). */
async function retireRoute(route, reason) {
    const session = route.session;
    if (session) {
        await snapshotCookies(route, { force: true }).catch(() => {});
        log(`[session] ${route.label}: closing its session (${reason})`);
        route.session = null;
        retireSession(session);
    }
    const context = route.context;
    route.context = null;
    route.contextBrowser = null;
    route.restoredContext = null;
    if (context) setTimeout(() => context.close().catch(() => {}), REQUEST_TIMEOUT_MS + 5_000).unref();
}

/**
 * Builds a new session for `route` (in a new browser if asked or needed) and swaps it in. One at a
 * time per route; concurrent callers share it. After a failure it backs off (2s, doubling to 2 min).
 * Automatic refreshes wait while the 403/429 gate is closed (a warmup is a whole page load for a site that is
 * refusing us, and the current page keeps serving meanwhile); `manual` (operator) ones do not. Automatic ones wait too
 * while the site cannot be reached (network.js) - all but a `trial` - and a warmup that fails while it cannot is the
 * network's failure, not Chrome's or the route's: it is not counted, so no new browser is launched over it.
 */
function refreshRoute(route, reason, { newBrowser = false, manual = false, trial = false } = {}) {
    if (pool.shuttingDown) return Promise.reject(new HttpError(503, 'shutting down'));
    if (route.removed) return Promise.reject(new HttpError(503, `${route.label} is no longer in the proxy list`));
    if (route.refreshing) {
        if (newBrowser) route.wantNewBrowser = true;
        return route.refreshing;
    }
    if (!manual) {
        const gate = backoff.check();
        if (!gate.open) return Promise.reject(new UpstreamPausedError(gate)); // no traffic to the site while it refuses us
        if (network.down && !trial) { // network.onUp rebuilds what needs it the moment the site can be reached
            return Promise.reject(new HttpError(503, `session for ${route.label} unavailable: the site cannot be reached (no connection to `
                + `${network.host} since ${iso(network.downSince)}) - it is rebuilt as soon as it can be`, {}, retryAfter(5_000)));
        }
        const waitMs = route.nextRefreshAt - Date.now();
        if (waitMs > 0) {
            return Promise.reject(Object.assign(new HttpError(503,
                `session for ${route.label} unavailable (${route.lastRefresh?.error || reason}); next attempt in ${Math.ceil(waitMs / 1000)}s`,
                {}, retryAfter(waitMs)), { routeFailure: Boolean(route.proxy) }));
        }
    }
    const seenGeneration = pool.generation;
    route.refreshing = (async () => {
        await orphanSweep;
        // A proxy route failing again and again points at the proxy, not the browser: only "direct" escalates.
        const replace = newBrowser || route.wantNewBrowser || !pool.browser?.connected || (!route.proxy && route.browserFailures >= 2);
        route.wantNewBrowser = false;
        log(`[session] ${route.label}: refreshing (${reason})${replace ? ' in a new browser' : ''}`);
        try {
            const browser = replace ? await replaceBrowser(seenGeneration) : pool.browser;
            const session = await buildSession(route, browser);
            const old = route.session;
            route.session = session;
            route.refreshes++;
            route.refreshFailures = 0;
            route.browserFailures = 0;
            route.nextRefreshAt = 0;
            route.lastRefresh = { at: Date.now(), reason, ok: true };
            network.sawTraffic('a session page loaded'); // the site can be reached, whatever the network checks say
            reportProxy(route, true);
            if (old && old !== session) retireSession(old);
            // Sockets that closed while it loaded (a challenge's reload, the site's own trouble): the countdown starts now.
            if (session.socketLog.sockets.size && !openSockets(session)) socketClosed(session);
            return session;
        } catch (err) {
            route.lastRefresh = { at: Date.now(), reason, ok: false, error: err.message };
            if (err.refused) {
                // The site refused the page: the 403/429 gate it closed decides when to try again, and neither Chrome nor
                // the route is at fault - no failure count, so no browser replacement over it.
                logWarn(`[session] ${route.label}: refresh refused: ${err.message}`);
            } else if (network.believed && !(await network.check())) {
                // No connection to the site at all: the network failed, not Chrome or the route - no failure count, so no new
                // browser over it. The network watch says when the site can be reached again (network.onUp rebuilds then).
                // Only where a check has worked before: on a server that reaches the site through its proxies alone, a failed
                // check says nothing, and a proxy that fails its warmups must still be benched.
                route.nextRefreshAt = Date.now() + 15_000;
                logWarn(`[session] ${route.label}: refresh failed: ${err.message} - the site cannot be reached right now `
                    + `(${network.lastError}): not counted against the browser; tried again once it can be`);
            } else {
                route.refreshFailures++;
                // The site's own error page (HTTP 5xx: it is down or overloaded) shows that Chrome works: waits grow, but no new
                // browser is launched over it - in an outage of the site that would be one more Chrome every two minutes.
                if (!/answered HTTP 5\d\d/.test(err.message)) route.browserFailures++;
                const backoffMs = Math.min(2_000 * 2 ** (route.refreshFailures - 1), 120_000);
                route.nextRefreshAt = Date.now() + backoffMs;
                logError(`[session] ${route.label}: refresh failed: ${err.message} `
                    + `(${route.refreshFailures} in a row; next try in ${backoffMs / 1000}s)`);
                if (PROXY_FAULT.test(err.message)) reportProxy(route, false, `warmup: ${err.message}`);
            }
            if (route.proxy) err.routeFailure = true;
            throw err;
        } finally {
            route.refreshing = null;
        }
    })();
    return route.refreshing;
}

/** The route's healthy session, building one first if it has none. */
async function getSession(route) {
    if (hasLiveSession(route)) return route.session;
    try {
        await refreshRoute(route, route.session ? 'session unhealthy' : 'first use');
    } catch (err) {
        if (err instanceof HttpError) throw err;
        throw Object.assign(new HttpError(503, `session for ${route.label} unavailable: ${err.message}`, {}, retryAfter(5000)),
            { routeFailure: Boolean(route.proxy) });
    }
    if (hasLiveSession(route)) return route.session;
    throw Object.assign(new HttpError(503, `session for ${route.label} unavailable`, {}, retryAfter(5000)), { routeFailure: Boolean(route.proxy) });
}

// ---------------------------------------------------------------------------
// Cookies: per route, saved after every warmup, every COOKIE_SAVE_INTERVAL_MIN and on shutdown
// ---------------------------------------------------------------------------

async function snapshotCookies(route, { browser = route.session?.browser, force = false } = {}) {
    if (!browser?.connected) return;
    if (!force && Date.now() - route.cookiesAt < 30_000) return;
    const context = route.proxy ? (route.contextBrowser === browser ? route.context : null) : browser.defaultBrowserContext();
    if (!context) return;
    route.cookiesAt = Date.now();
    try {
        route.cookies = (await context.cookies()).map(pickCookie);
        cookieStore.set(route.key, route.cookies);
    } catch { /* browser went away mid-call */ }
}

async function saveCookies(reason) {
    for (const route of routes.values()) if (hasLiveSession(route)) await snapshotCookies(route, { force: true });
    const ok = cookieStore.save();
    if (ok) log(`[cookies] saved ${Object.keys(cookieStore.routes).length} route(s) to ${relative(config.COOKIES_FILE)} (${reason})`);
    return ok;
}

// ---------------------------------------------------------------------------
// Watchdog: probes the browser and the sessions that are in use, and rebuilds them before they go stale
// ---------------------------------------------------------------------------

/** cf_clearance has expired since this session was built: rebuild now (Cloudflare doesn't renew a valid one early),
 *  so the challenge is solved here rather than inside a client's request. */
function clearanceExpired(route, session) {
    const { present, expiresAt, expired } = clearanceInfo(route.cookies);
    return present && expired && session.createdAt < expiresAt;
}

/**
 * The route's pages get data over WebSockets, but this one has received nothing for WS_STALE_MS - its socket
 * dropped without reconnecting, or the page stopped working. /api/ws/messages would only repeat old data.
 */
function socketsStale(route, session, now = Date.now()) {
    if (!config.WS_STALE_MS) return false;
    const { socketLog } = session;
    if (socketLog.sockets.size) route.usesSockets = true;
    // While the feed runs, its own sockets bring data every FEED_REFRESH_SEC: quiet is only stale beyond that.
    const staleMs = feedReady(session) ? Math.max(config.WS_STALE_MS, config.FEED_REFRESH_MS + config.FEED_TIMEOUT_MS + 30_000) : config.WS_STALE_MS;
    return route.usesSockets && now - Math.max(session.createdAt, socketLog.lastActivityAt) > staleMs;
}

/** How many of the page's WebSockets are open now. */
const openSockets = (session) => [...session.socketLog.sockets.values()].filter((s) => !s.closedAt).length;

// A page left without an open socket is rebuilt WS_REOPEN_SEC after one closed - but not twice within this, so that a site
// whose page closes its sockets by design is not reloaded over and over (WS_STALE_SEC still watches it).
const SOCKET_REBUILD_SPACING_MS = 2 * 60_000;

/**
 * A WebSocket of a session page closed. Pages may open another (SignalR's automatic reconnect: at once, then after 2, 10
 * and 30 s - and then never again), and some open sockets only for a moment (the feed's): a page left with none open WS_REOPEN_SEC later is
 * rebuilt then, not after WS_STALE_SEC of quiet, so that the messages the site sends meanwhile are missed for seconds
 * rather than minutes. A socket that closes may be the first sign of the network going: that is checked at once. The one
 * that brought the match updates closing is a gap in what the results hear (ResultsBook.socketGap): until updates come
 * again, a match that leaves the live list may have ended unheard, and is guessed rather than waited for.
 */
function socketClosed(session, socketId) {
    const { route } = session;
    if (session.retired || session !== route.session || pool.shuttingDown) return;
    if (socketId !== undefined && socketId === session.updatesSocket) results.socketGap();
    network.check().catch(() => {});
    if (!config.WS_REOPEN_MS || session.reopenTimer) return;
    session.reopenTimer = setTimeout(() => {
        session.reopenTimer = null;
        if (session.retired || session !== route.session || pool.shuttingDown || openSockets(session)) return;
        if (network.down) return; // network.onUp looks at it once the site can be reached
        if (Date.now() - (route.socketRebuildAt || 0) < SOCKET_REBUILD_SPACING_MS) return;
        route.socketRebuildAt = Date.now();
        logWarn(`[session] ${route.label}: session #${session.id}'s WebSocket closed, and it opened none in ${config.WS_REOPEN_MS / 1000}s - rebuilding it`);
        refreshRoute(route, `its WebSocket closed and it had none open ${config.WS_REOPEN_MS / 1000}s later`).catch(() => {});
    }, config.WS_REOPEN_MS);
    session.reopenTimer.unref();
}

async function checkRoute(route) {
    const session = route.session;
    if (!hasLiveSession(route)) {
        await refreshRoute(route, session ? 'watchdog: session unhealthy' : 'watchdog: no session');
        return;
    }
    let title;
    try {
        title = await withTimeout(session.page.evaluate(() => document.title), PROBE_TIMEOUT_MS, 'page probe timed out');
    } catch (err) {
        if (!PAGE_GONE.test(err.message)) markSessionBroken(session, `watchdog: ${err.message}`); // else mid-reload: next tick
        return;
    }
    const now = Date.now();
    if (isChallengeTitle(title)) await refreshRoute(route, 'watchdog: session page shows a challenge');
    else if (session.browser !== pool.browser) await refreshRoute(route, 'moving to the new browser');
    else if (now - session.createdAt > SESSION_MAX_AGE_MS) await refreshRoute(route, 'session max age');
    else if (clearanceExpired(route, session)) await refreshRoute(route, 'clearance cookie expired');
    else if (socketsStale(route, session, now)) {
        await refreshRoute(route, `watchdog: no WebSocket data for ${Math.round((now - Math.max(session.createdAt, session.socketLog.lastActivityAt)) / 1000)}s`);
    }
}

async function watchdogTick() {
    // Nothing planned while the site refuses calls (the current page keeps serving); checks resume when the gate opens.
    if (!backoff.check().open) return;
    if (network.down) return whileNetworkDown(); // likewise while it cannot be reached at all
    if (pool.browser?.connected) {
        try {
            await withTimeout(pool.browser.version(), PROBE_TIMEOUT_MS, 'browser not responding');
        } catch (err) {
            await rotateBrowser(`watchdog: ${err.message}`);
            return;
        }
        if (Date.now() - pool.launchedAt > BROWSER_MAX_AGE_MS) {
            await rotateBrowser('browser max age');
            return;
        }
    }
    const wanted = wantedRoutes();
    for (const route of wanted) await checkRoute(route).catch(() => {});
    for (const route of routes.values()) {
        if (!wanted.includes(route) && route.session && Date.now() - route.lastUsedAt > IDLE_ROUTE_MS) await retireRoute(route, 'not in use');
    }
}

/**
 * The site cannot be reached: nothing is rebuilt (it would only fail) - but for one session rebuild every NETWORK_TRIAL_MS
 * that tries the site itself, should the network checks be wrong on this server: its success ends the wait.
 */
function whileNetworkDown() {
    const now = Date.now();
    logEvery(5 * 60_000, 'network-down', logWarn, `[network] the site still cannot be reached: no connection to ${network.host} for `
        + `${Math.round((now - network.downSince) / 60_000)} min (${network.lastError}) - background calls and session rebuilds wait for it`);
    if (now - Math.max(network.downSince, network.lastTrialAt) < NETWORK_TRIAL_MS) return;
    network.lastTrialAt = now;
    refreshRoute(primaryRoute(), 'trying the site itself, although the network check says it cannot be reached', { trial: true }).catch(() => {});
}

function startWatchdog() {
    const tick = async () => {
        try {
            await watchdogTick();
        } catch { /* refresh failures are logged where they happen */ }
        if (!pool.shuttingDown) watchdogTimer = setTimeout(tick, WATCHDOG_INTERVAL_MS);
    };
    watchdogTimer = setTimeout(tick, WATCHDOG_INTERVAL_MS);
}

// ---------------------------------------------------------------------------
// Network (network.js): while the site cannot be reached, background calls and session rebuilds wait - the session page and
// the cache keep serving what they have - and the moment it can, everything picks up at once (afterOutage)
// ---------------------------------------------------------------------------

// The background loops that read the site, as { name, order, wake(ms) } (startLivePoller, startResultsRefresher, ...): after an
// outage they run in `order` - the live list first, which finds the matches that ended meanwhile.
const loops = [];
const duration = (ms) => (ms >= 90 * 60_000 ? `${(ms / 3_600_000).toFixed(1)} h` : ms >= 90_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)}s`);

network.onDown = ({ since, error }) => {
    lastLogged.set('network-down', Date.now()); // whileNetworkDown says it again 5 minutes from now
    results.socketGap(); // what ends now is not heard: matches that leave the live list meanwhile are guessed, not waited for
    logError(`[network] the site cannot be reached: no connection to ${network.host} since ${iso(since)} (${error}) - background calls `
        + 'and session rebuilds wait until it can be, and pick up again by themselves then');
};

network.onUp = ({ since, downMs, how, atStart }) => {
    log(`[network] the site can be reached ${atStart ? 'now' : `again after ${duration(downMs)}`}${how === 'check' ? '' : ` (${how})`} - catching up`);
    afterOutage(since);
};

/**
 * The site can be reached again (or for the first time since the start): the failures of the outage say nothing about the
 * site now. Waits after failed warmups end, the circuit lets the next call decide, proxies benched over the outage are
 * back, sessions are rebuilt where the page lost its socket - looked at once the page had time to reopen it - and every
 * background loop runs now instead of after its longest wait.
 */
function afterOutage(since) {
    const upAt = Date.now();
    if (breaker.state === 'open') breaker.openUntil = upAt;
    breaker.opens = 0;
    if (PROXY_MODE !== 'direct') {
        const benched = proxyPool.entries.filter((e) => proxyPool.isBenched(e) && e.stats.benchedUntil - config.PROXY_BENCH_MS >= (since || upAt) - 60_000);
        for (const entry of benched) proxyPool.unbench(entry.id);
        if (benched.length) log(`[proxies] ${benched.length} benched during the outage: back in rotation`);
    }
    const graceMs = config.WS_REOPEN_MS || 20_000;
    for (const route of wantedRoutes()) {
        route.nextRefreshAt = 0;
        route.refreshFailures = 0;
        route.browserFailures = 0;
        if (!hasLiveSession(route)) {
            refreshRoute(route, 'the site can be reached again').catch(() => {});
            continue;
        }
        const { session } = route;
        if (!route.usesSockets && !session.socketLog.sockets.size) continue; // a page without sockets: nothing lost
        if (!config.WS_REOPEN_MS && !config.WS_STALE_MS) continue; // no rebuilds over sockets (WS_REOPEN_SEC=0, WS_STALE_SEC=0)
        setTimeout(() => {
            if (session !== route.session || session.retired || pool.shuttingDown || network.down) return;
            const open = openSockets(session);
            if (open && session.socketLog.lastActivityAt >= upAt) return; // it reconnected by itself
            refreshRoute(route, open ? 'its WebSocket brought nothing since the site can be reached again'
                : 'its WebSocket did not come back with the network').catch(() => {});
        }, graceMs).unref();
    }
    [...loops].sort((a, b) => a.order - b.order).forEach((loop, i) => loop.wake(1_000 + i * 1_500)); // one after another, as paced anyway
}

// ---------------------------------------------------------------------------
// Sports feed (feed.js): every match of FEED_SPORTS in one snapshot, renewed every FEED_REFRESH_SEC on the session
// page in use - each time a socket of its own, opened inside the page, answered and closed
// ---------------------------------------------------------------------------

const FEED_TICK_MS = 2_000;
const feedSettings = {
    sports: config.FEED_SPORTS, days: config.FEED_DAYS, refreshSec: config.FEED_REFRESH_MS / 1000, markets: config.FEED_MARKETS,
};

/** Whether the feed can ask on this page: it knows the address, and the page's socket spoke the site's protocol. */
const feedReady = (session) => Boolean(config.FEED_ENABLED && session.feed?.url && (session.feed.menuAt || config.FEED_SOCKET_URL));

/** A session page's feed state. Its socket that sends the site's menu speaks the feed's protocol: the feed asks there. */
function watchFeed(session) {
    session.feed = { url: config.FEED_SOCKET_URL, menuAt: 0, okAt: 0, attempts: 0, running: false, abort: null };
    if (!config.FEED_ENABLED) return;
    session.socketLog.listen((value, { address }) => {
        if (!isSiteMenu(value)) return;
        session.feed.menuAt ||= Date.now();
        if (!config.FEED_SOCKET_URL && address) session.feed.url = address;
        feed.activate();
    });
}

/** Cancels the feed's wait on a session that is going away - not a feed failure. */
function stopFeed(session) {
    session.feed?.abort?.abort(new Error('session closed'));
}

/**
 * One snapshot on `session`: a socket of its own inside the page, the site's menu, the request, the answer - recorded
 * in the session's log like the page's own messages - then the socket closed. Resolves to the counts, or null.
 */
async function refreshFeed(session, why) {
    const state = session.feed;
    if (!feedReady(session) || state.running || session.retired) return null;
    state.running = true;
    state.attempts++;
    feed.started();
    const t0 = Date.now();
    const request = sportsRequest({ sports: config.FEED_SPORTS, markets: config.FEED_MARKETS, days: config.FEED_DAYS, nowMs: t0 });
    const abort = new AbortController();
    state.abort = abort;
    const answer = session.socketLog.waitFor((v) => v?.requestId === request.requestId, config.FEED_TIMEOUT_MS, { signal: abort.signal });
    answer.catch(() => {}); // awaited below, or abandoned when the socket could not be opened
    let socket = null;
    let finished = false;
    const close = (handle) => handle.evaluate((ws) => ws.close()).catch(() => {}).finally(() => handle.dispose().catch(() => {}));
    try {
        // The socket closes itself after its own limit too, should this process lose track of it.
        const opening = session.page.evaluateHandle(openFeedSocket, state.url, request.text, config.FEED_TIMEOUT_MS + 5_000);
        opening.then((handle) => { if (finished) close(handle); else socket = handle; }, () => {});
        await withTimeout(opening, PROBE_TIMEOUT_MS, 'the page did not open the socket');
        const { value, bytes } = await answer;
        const counts = { ...summarizeSnapshot(value), mb: Number((bytes / 1048576).toFixed(2)), ms: Date.now() - t0, sessionId: session.id };
        // A socket of its own gets the whole list: none at all means the site's request or catalogue changed.
        if (!counts.matches) throw new Error('the site answered with no matches');
        if (value.hasMore === true) {
            logEvery(10 * 60_000, 'feed-part', logWarn, `[feed] the site answered part of the list (${counts.matches} of ${value.total ?? '?'}) - its request may have changed`);
        }
        state.okAt = Date.now();
        feed.succeeded(counts);
        log(`[feed] #${session.id} ${why}: ${counts.matches} matches in ${counts.leagues} leagues (${counts.mb} MB) in ${counts.ms}ms`);
        return counts;
    } catch (err) {
        abort.abort(err);
        if (session.retired || pool.shuttingDown) return null; // going away: not the feed's failure
        const waitMs = feed.fail(err.message);
        logWarn(`[feed] #${session.id} ${why}: no snapshot (${err.message}) - next try in ${Math.round(waitMs / 1000)}s`);
        return null;
    } finally {
        finished = true;
        state.running = false;
        if (state.abort === abort) state.abort = null;
        if (socket) close(socket);
    }
}

/** A new session page's first snapshot, once its socket sent the site's menu (createSession). Never fails the session. */
async function firstFeedSnapshot(session) {
    if (!config.FEED_ENABLED || !backoff.check().open) return;
    for (const until = Date.now() + FEED_MENU_WAIT_MS; !feedReady(session) && Date.now() < until && !session.retired;) await sleep(200);
    if (feedReady(session)) {
        await refreshFeed(session, 'first snapshot');
        return;
    }
    // Without the menu the feed knows neither that the site still speaks its protocol nor where to ask: this shows in
    // /health (feed.lastError), and once it lasts FEED_STALE_MIN, as degraded.
    const why = `the page's socket sent no menu within ${FEED_MENU_WAIT_MS / 1000}s - has the site's protocol changed? (FEED_SPORTS=off turns the feed off)`;
    feed.fail(why);
    logWarn(`[feed] #${session.id}: ${why}`);
}

/** Every FEED_TICK_MS: a snapshot on the session in use when one is due - never while the 403/429 gate is closed. */
function feedTick() {
    const route = primaryRoute();
    const session = hasLiveSession(route) ? route.session : null;
    if (!session || !backoff.check().open) {
        feed.hold(); // nothing may run now - not the feed's failure (/health shows why)
        return;
    }
    // From the first live session on, the feed is expected: a site that stops sending its menu (a changed protocol)
    // must not leave it waiting in silence - FEED_STALE_MIN later /health says degraded.
    feed.activate();
    if (!feedReady(session) || session.feed.running) return;
    // A page without a snapshot of its own asks at once; after that, the feed's schedule decides.
    if (session.feed.attempts > 0 && Date.now() < feed.nextAt) return;
    refreshFeed(session, session.feed.attempts ? 'refresh' : 'first snapshot').catch(() => {});
}

function startFeed() {
    if (!config.FEED_ENABLED) return;
    const tick = () => {
        try {
            feedTick();
        } catch (err) {
            logEvery(60_000, 'feed-tick', logError, '[feed] tick failed:', err.message);
        }
        if (!pool.shuttingDown) feedTimer = setTimeout(tick, FEED_TICK_MS);
    };
    feedTimer = setTimeout(tick, FEED_TICK_MS);
}

// ---------------------------------------------------------------------------
// Upstream calls: block gate -> circuit breaker -> page slot -> route -> session -> pacing -> fetch()
// ---------------------------------------------------------------------------

const looksLikeChallenge = (r) => r.status === 403 && r.contentType.includes('text/html')
    && /just a moment|cf-chl|challenge-platform/i.test(r.text);

/** One short line on what a 403/429 said - its page title or message - for the log and /health: who refused us and why. */
function describeRefusal(r) {
    const text = String(r.text ?? '');
    const said = (/<title[^>]*>([^<]*)<\/title>/i.exec(text)?.[1] ?? text).replace(/\s+/g, ' ').trim().slice(0, 100)
        .replace(/[^\x20-\x7e]/g, '?');
    return [
        (r.contentType || '').split(';')[0] || 'no content-type',
        r.retryAfter && `Retry-After ${r.retryAfter}`,
        r.mitigated && `cf-mitigated ${r.mitigated}`,
        said && `"${said}"`,
    ].filter(Boolean).join(', ');
}

/** Feeds an upstream answer to the 403/429 backoff, with what a refusal said and how long it asks us to wait. */
function recordAnswer(r, url) {
    if (r.status !== 403 && r.status !== 429) return backoff.record(r.status);
    return backoff.record(r.status, { retryAfterMs: parseRetryAfter(r.retryAfter), detail: `${url.pathname}: ${describeRefusal(r)}` });
}

// Errors meaning the session page reloaded, crashed or was replaced under an in-flight call.
const PAGE_GONE = /execution context was destroyed|target closed|session closed|connection closed|detached|crashed/i;
const TRANSIENT_STATUS = new Set([500, 502, 503, 504, 520, 521, 522, 523, 524]);

// Credentials mode that works. Start like the site's own calls: an API on the site's origin (the default
// TARGET_API_BASE) gets the session's cookies; an API on another host starts without, as cross-origin calls
// usually do. Until a mode is confirmed, a CORS rejection (TypeError) makes the call try the other mode too.
let preferredCredentials = new URL(TARGET_API_BASE).origin === TARGET_ORIGIN ? 'include' : 'omit';
let credentialsConfirmed = false;

// Circuit breaker for failures that aren't blocks - network errors, timeouts, non-JSON answers.
// After BREAKER_THRESHOLD in a row, calls stop for a while (doubling, max 5 min) and are answered at
// once, from stale cache where allowed. When the period ends, one probe call decides.
const breaker = {
    state: 'closed',   // closed | open | half-open
    failures: 0,
    openUntil: 0,
    opens: 0,          // openings in a row, for the doubling
    trips: 0,          // all openings since start
    probeStartedAt: 0, // half-open: when the probe call started (0 = none running)
    lastError: null,
    lastSuccessAt: 0,
};

function breakerAdmit() {
    const now = Date.now();
    if (breaker.state === 'open' && now >= breaker.openUntil) breaker.state = 'half-open';
    if (breaker.state === 'closed') return { ok: true };
    if (breaker.state === 'half-open' && (!breaker.probeStartedAt || now - breaker.probeStartedAt > REQUEST_TIMEOUT_MS + 5_000)) {
        breaker.probeStartedAt = now;
        return { ok: true, probe: true };
    }
    return { ok: false, retryInMs: Math.max(1000, breaker.openUntil - now) };
}

function breakerSuccess() {
    if (breaker.state !== 'closed') log('[upstream] circuit closed - upstream is answering again');
    Object.assign(breaker, { state: 'closed', failures: 0, opens: 0, probeStartedAt: 0, lastSuccessAt: Date.now() });
}

function breakerFailure(message, endpointKey) {
    breaker.failures++;
    breaker.lastError = { at: Date.now(), message };
    if (breaker.state === 'open') return; // a call admitted before it opened; don't extend the period
    const wasProbe = breaker.state === 'half-open';
    breaker.probeStartedAt = 0;
    if (!wasProbe && breaker.failures < BREAKER_THRESHOLD) return;
    breaker.opens++;
    breaker.trips++;
    telemetry.breakerTrip(endpointKey);
    const openMs = Math.min(BREAKER_OPEN_MS * 2 ** (breaker.opens - 1), 5 * 60_000);
    breaker.state = 'open';
    breaker.openUntil = Date.now() + openMs;
    credentialsConfirmed = false; // let the next probe re-check both credential modes
    logError(`[upstream] circuit OPEN for ${openMs / 1000}s after ${breaker.failures} failures in a row (last: ${message})`);
    refreshRoute(primaryRoute(), 'circuit opened').catch(() => {}); // a bad session is one possible cause
}

function breakerProbeAborted() {
    if (breaker.state === 'half-open') breaker.probeStartedAt = 0; // never reached upstream: let another call probe
}

/**
 * fetch() run inside the session page, like the site's own front-end calls: a GET, or what `request` says -
 * { method, body, contentType } (a string body; odds.js makes the site's encrypted POSTs this way).
 */
function fetchInPage(page, url, timeoutMs, first, tryOther, request = null) {
    return page.evaluate(async (url, timeoutMs, first, tryOther, request) => {
        const call = async (credentials) => {
            const headers = { Accept: 'application/json, text/plain, */*' };
            if (request?.contentType) headers['Content-Type'] = request.contentType;
            const r = await fetch(url, {
                method: request?.method || 'GET',
                body: request?.body ?? undefined,
                credentials,
                headers,
                signal: AbortSignal.timeout(timeoutMs),
            });
            // Retry-After / cf-mitigated / X-Type read as empty from another origin unless its CORS exposes them.
            const header = (name) => r.headers.get(name) || '';
            return {
                status: r.status, contentType: header('content-type'), retryAfter: header('retry-after'), mitigated: header('cf-mitigated'),
                xType: header('x-type'), text: await r.text(), credentials,
            };
        };
        try {
            return await call(first);
        } catch (e) {
            if (e.name === 'TimeoutError') return { timeout: true };
            if (!tryOther) return { error: `${e.name}: ${e.message}` };
            try {
                return await call(first === 'omit' ? 'include' : 'omit');
            } catch (e2) {
                return e2.name === 'TimeoutError' ? { timeout: true } : { error: `${e2.name}: ${e2.message}` };
            }
        }
    }, url, timeoutMs, first, tryOther, request && { method: request.method, body: request.body, contentType: request.contentType });
}

async function fetchInSession(session, url, budgetMs, credentials, request = null) {
    session.inflight++;
    try {
        return await withTimeout(
            fetchInPage(session.page, url.href, budgetMs, credentials, !credentialsConfirmed, request),
            budgetMs * 2 + 3_000, // the in-page fetch aborts itself; no answer by then means the page is hung
            'session page unresponsive',
        );
    } catch (err) {
        if (err.message === 'session page unresponsive') markSessionBroken(session, err.message);
        throw err;
    } finally {
        session.inflight--;
    }
}

/** Waits out a short 403/429 backoff when it fits this request's budget; otherwise throws UpstreamPausedError. */
async function passBlockGate(left) {
    for (;;) {
        const gate = backoff.check();
        if (gate.open) return;
        if (gate.paused || gate.retryInMs > left() - 1500) throw new UpstreamPausedError(gate);
        await sleep(gate.retryInMs);
    }
}

function reportProxy(route, ok, reason) {
    if (!route.proxy) return;
    if (!proxyPool.report(route.proxy, ok, reason)) return;
    logWarn(`[proxies] ${route.label} benched for ${config.PROXY_BENCH_MS / 60_000} min after `
        + `${config.PROXY_FAIL_THRESHOLD} failures in a row (last: ${reason})`);
    if (proxyPool.availableCount() === 0) logWarn('[proxies] every proxy is benched - calls go direct from this server until one recovers (X-Proxy: fallback)');
}

const useRoute = (route, via) => {
    route.lastUsedAt = Date.now();
    return { route, via };
};

/** The route for the next upstream call: { route, via } where via is "direct", a proxy id, or "fallback". */
function chooseRoute({ exclude = null } = {}) {
    if (PROXY_MODE === 'direct') return useRoute(directRoute, 'direct');
    const skip = new Set(exclude ? [exclude.id] : []);
    const now = Date.now();
    for (const entry of proxyPool.entries) {
        const route = routes.get(routeKeyFor(entry));
        if (route && !hasLiveSession(route) && route.nextRefreshAt > now) skip.add(entry.id); // warmup cooling down after a failure
    }
    const entry = proxyPool.pick({ exclude: skip });
    if (entry) return useRoute(routeFor(entry), entry.id);
    if (proxyPool.availableCount() === 0) {
        logEvery(60_000, 'fallback', logWarn, '[proxies] every proxy is benched - this call goes direct (X-Proxy: fallback)');
        return useRoute(directRoute, 'fallback');
    }
    throw new HttpError(503, 'no proxy can take the call right now (their sessions are warming up or retrying)', {}, retryAfter(2000));
}

/** Another route than `current` for a retry, or null when there is none. */
function otherRoute(current) {
    if (PROXY_MODE === 'direct' || !current.proxy) return null;
    try {
        return chooseRoute({ exclude: current.proxy });
    } catch {
        return null;
    }
}

/**
 * One upstream call on `route`: block gate -> session -> pacing -> fetch() in the session page. A challenge page is
 * answered by rebuilding the session (runUpstream), so it is not counted as a refusal - unless it comes back right
 * after that rebuild (`afterChallenge`).
 */
async function attempt(route, url, left, credentials, endpointKey, track, { afterChallenge = false, request = null } = {}) {
    await passBlockGate(left);
    const pace = async () => {
        try {
            await pacer.pace({ maxWaitMs: Math.max(0, left() - 1000) });
        } catch (err) {
            throw err instanceof PacingQueueFull ? new HttpError(503, err.message, {}, retryAfter(err.waitMs)) : err;
        }
    };
    let session = await getSession(route);
    await pace();
    track.reached = true;
    const t0 = performance.now();
    let r;
    try {
        r = await fetchInSession(session, url, Math.max(1000, left()), credentials, request);
    } catch (err) {
        if (!PAGE_GONE.test(err.message)) throw err;
        // The page reloaded, crashed or was replaced under this call: once more on the current session.
        session = await getSession(route);
        await pace();
        r = await fetchInSession(session, url, Math.max(1000, left()), credentials, request);
    }
    const ms = Math.round(performance.now() - t0);
    telemetry.upstream(endpointKey, { status: r.status, error: r.error, timeout: r.timeout, ms });
    if (Number.isFinite(r.status)) {
        if (afterChallenge || !looksLikeChallenge(r)) recordAnswer(r, url);
        if (r.status >= 200 && r.status < 300) session.lastVerifiedAt = Date.now();
    }
    reportProxy(route, !(r.error || r.timeout), r.error || 'timed out');
    return r;
}

/**
 * The raw upstream exchange, bounded by `deadline`. `reached` says whether a request actually went out. `request`: see
 * fetchInPage; its `credentials`, when given, are used instead of the mode learned from the answers to GETs.
 */
async function runUpstream(url, deadline, endpointKey, request = null) {
    const left = () => deadline - Date.now();
    const track = { reached: false, via: null, route: null };
    const work = (async () => {
        if (pool.activePages >= MAX_CONCURRENT_PAGES && pool.waiters.length >= MAX_QUEUE) return { busy: true };
        // Each call ahead of this one takes at least REQUEST_MIN_INTERVAL_MS: if they can't all go before
        // the deadline, say so now (503 + Retry-After) rather than time out at the end of it.
        const aheadMs = (pool.activePages + pool.waiters.length) * config.REQUEST_MIN_INTERVAL_MS;
        if (aheadMs > left() - 1000) return { paceFull: aheadMs };
        await acquireSlot();
        try {
            if (left() < 1000) return { timeout: true }; // queued until (almost) the deadline: don't start a call that can't finish
            let { route, via } = chooseRoute();
            const call = async (credentials, preferAnotherRoute = false, afterChallenge = false) => {
                const switched = preferAnotherRoute ? otherRoute(route) : null;
                if (switched) ({ route, via } = switched);
                Object.assign(track, { route, via });
                const mode = request?.credentials ?? credentials;
                try {
                    return await attempt(route, url, left, mode, endpointKey, track, { afterChallenge, request });
                } catch (err) {
                    const next = err.routeFailure ? otherRoute(route) : null; // this proxy's session can't be built right now
                    if (!next) throw err;
                    ({ route, via } = next);
                    Object.assign(track, { route, via });
                    return attempt(route, url, left, mode, endpointKey, track, { afterChallenge, request });
                }
            };
            let r = await call(preferredCredentials);
            const challenged = !r.timeout && !r.error && looksLikeChallenge(r);
            if (challenged) {
                log(`[api] challenge on API call via ${route.label} - rebuilding its session`);
                await refreshRoute(route, 'challenge on API call').catch(() => {});
                r = await call('include', false, true); // challenge => the API wants the clearance cookie; a second one is a refusal
            }
            if ((r.error || TRANSIENT_STATUS.has(r.status)) && left() > 3000) {
                log(`[api] ${url.pathname}: transient failure via ${route.label} (${r.error || `HTTP ${r.status}`}) - retrying once`);
                await sleep(400 + Math.random() * 400);
                r = await call(preferredCredentials, Boolean(r.error), challenged); // a connection error: retry on another proxy if there is one
            }
            return r;
        } finally {
            releaseSlot();
        }
    })();
    work.catch(() => {}); // if the deadline wins, nobody awaits work's own outcome

    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve({ timeout: true }), Math.max(0, left())); });
    const result = await Promise.race([work, timeout]).finally(() => clearTimeout(timer));
    return { ...result, reached: track.reached, via: track.via, route: track.route };
}

function answerDetails(r) {
    try {
        return { body: JSON.parse(r.text) };
    } catch {
        return { contentType: r.contentType, bodySnippet: String(r.text ?? '').slice(0, 300) };
    }
}

/**
 * One upstream API call, finished by `deadline`. Resolves to { status, body, etag, storedAt, credentials, via }
 * for a 2xx JSON response; throws HttpError otherwise. Feeds the circuit breaker. `request`: see runUpstream, plus
 * `keys` (odds.js parseKeys) to decrypt an answer sent encrypted, and `text: true` to take an answer that is not JSON.
 */
async function fetchApi(url, deadline, endpointKey, request = null) {
    const gate = backoff.check();
    if (gate.paused) throw new UpstreamPausedError(gate); // don't even take a page slot during a pause
    const admit = breakerAdmit();
    if (!admit.ok) {
        throw new HttpError(503, `upstream circuit open after repeated failures (last: ${breaker.lastError?.message}); `
            + `retrying in ${Math.ceil(admit.retryInMs / 1000)}s`, {}, retryAfter(admit.retryInMs));
    }
    let verdict = null; // 'ok' = upstream answered with JSON, 'fail' = it didn't, null = no verdict
    let failure = '';
    try {
        const r = await runUpstream(url, deadline, endpointKey, request);
        if (r.busy) throw new HttpError(503, 'proxy busy: too many requests waiting for a page', {}, retryAfter(1000));
        if (r.paceFull) {
            throw new HttpError(503, `upstream pacing queue is full (about ${Math.ceil(r.paceFull / 1000)}s of calls ahead)`, {}, retryAfter(r.paceFull));
        }
        if (r.timeout) {
            if (r.reached) {
                verdict = 'fail';
                failure = 'upstream timed out';
            }
            throw timeoutError();
        }
        if (r.error) {
            verdict = 'fail';
            failure = r.error;
            throw new HttpError(502, `fetch from ${new URL(TARGET_ORIGIN).host} via ${r.via} failed (${r.error}) - network, proxy, CORS or blocking; `
                + 'see GET /api/observed for how the site itself calls the API');
        }
        if (r.status === 403 || r.status === 429) {
            // Blocked. The backoff (session.js) has already closed the gate for every route - no breaker verdict.
            const after = backoff.check();
            throw new HttpError(502, `upstream answered HTTP ${r.status} (${r.status === 429 ? 'rate limited' : 'forbidden'}) - upstream calls are backing off`,
                { upstreamStatus: r.status, blocked: true, ...answerDetails(r) }, after.open ? {} : retryAfter(after.retryInMs));
        }
        let text = r.text;
        // meribets sends some answers encrypted, saying so in X-Type - which its API lets the page read. Should a
        // set-up hide the header, an answer that is nothing but base64 is taken for one too.
        if (request?.keys && (/encrypted/i.test(r.xType) || (!r.xType && /^[A-Za-z0-9+/]{16,}={0,2}$/.test(text.trim())))) {
            try {
                text = decryptAnswer(text, request.keys);
            } catch (err) {
                verdict = 'ok'; // upstream answered; it is the key it handed out that does not open the answer
                cacheDelete(resolveApiUrl(KEYS_PATH).href); // a new key, maybe: the next call asks for it again
                throw new HttpError(502, `the site's answer is encrypted and the key of ${KEYS_PATH} does not open it (${err.message})`,
                    { upstreamStatus: r.status, undecryptable: true });
            }
        }
        let json;
        if (!request?.text) {
            try {
                json = JSON.parse(text);
            } catch {
                verdict = 'fail';
                failure = `HTTP ${r.status} with a non-JSON body`;
                throw new HttpError(502, 'upstream did not return JSON - see GET /api/observed for the URLs the site really calls', {
                    upstreamStatus: r.status,
                    contentType: r.contentType,
                    bodySnippet: text.slice(0, 500),
                });
            }
        }
        verdict = 'ok';
        if (!request?.credentials) { // a mode the call itself named proves nothing about the one to use for the others
            preferredCredentials = r.credentials;
            credentialsConfirmed = true;
        }
        if (r.status < 200 || r.status >= 300) {
            throw new HttpError(502, `upstream returned HTTP ${r.status}`,
                { upstreamStatus: r.status, ...(json === undefined ? { bodySnippet: text.slice(0, 300) } : { body: json }) });
        }
        if (r.route) snapshotCookies(r.route); // in memory, at most every 30s
        const body = Buffer.from(text);
        return {
            status: r.status,
            body,
            etag: `"${createHash('sha1').update(body).digest('base64url')}"`,
            storedAt: Date.now(),
            credentials: r.credentials,
            via: r.via,
        };
    } finally {
        if (verdict === 'ok') breakerSuccess();
        else if (verdict === 'fail') breakerFailure(failure, endpointKey);
        else if (admit.probe) breakerProbeAborted();
    }
}

// ---------------------------------------------------------------------------
// Response cache for /api/fetch
// ---------------------------------------------------------------------------

// ttl: how long a response is reused. stale: how much longer it may still be served while upstream
// is failing (X-Cache: STALE). During a 403/429 backoff the limit is PAUSE_STALE_MAX_MIN instead.
// prefix: compared with the start of the endpoint path - the ?endpoint= value without its query string -
// so ?locale= / ?device= variants share a rule (each variant is still cached on its own).
// First matching rule wins. Endpoints without a rule (live data) are never stored, but identical
// requests that arrive while one is in flight still share that call.
const CACHE_RULES = [
    // The sports endpoint. Placeholder until `node scripts/discover.js` has shown which one it is: set
    // CACHE_SPORTS_PREFIX (and CACHE_SPORTS_TTL_MS / CACHE_SPORTS_STALE_MS) in proxy.env. Off while the prefix is empty.
    { prefix: config.CACHE_SPORTS_PREFIX, ttlMs: config.CACHE_SPORTS_TTL_MS, staleMs: config.CACHE_SPORTS_STALE_MS },
    // meribets' match lists and name lists (sports, countries, leagues, teams, the country list and the league catalogue),
    // which GET /api/matches, GET /api/leagues and the results refresher read (matches.js) - and /api/fetch with them. The
    // site itself reloads league names hourly and country names daily.
    ...(config.MATCHES_ENABLED || config.ODDS_ENABLED || config.RESULTS_ENABLED || config.TOP_ENABLED ? [{ prefix: '/pc/AD009/', ttlMs: 60_000, staleMs: 10 * 60_000 }] : []),
    ...(config.MATCHES_ENABLED || config.RESULTS_ENABLED || config.TOP_ENABLED ? [
        SPORT_NAMES_PATH, COUNTRY_NAMES_PATH, LEAGUE_NAMES_PATH, TEAM_NAMES_PATH, COUNTRIES_PATH, LEAGUES_PATH,
    ].map((path) => ({ prefix: path.replace(/\/\d+$/, '/'), ttlMs: 60 * 60_000, staleMs: 24 * 60 * 60_000 })) : []), // /pc/AD017/1 -> /pc/AD017/
    // ...what the top feed reads besides (top.js): the sports with the operator's order, and its popular leagues (POSTed).
    ...(config.TOP_ENABLED ? [SPORTS_LIST_PATH, POPULAR_LEAGUES_PATH].map((path) => ({ prefix: path, ttlMs: 60 * 60_000, staleMs: 24 * 60 * 60_000 })) : []),
    // ...and what GET /api/odds asks for (odds.js): prices - each form POSTed cached on its own - the live list, market
    // names, and the key the POSTs are encrypted with. The results refresher reads the live list too.
    ...(config.ODDS_ENABLED ? [
        { prefix: MAIN_ODDS_PATH, ttlMs: 30_000, staleMs: 5 * 60_000 },
        { prefix: ALL_ODDS_PATH, ttlMs: 30_000, staleMs: 5 * 60_000 },
        { prefix: `${LIVE_ALL_ODDS_PATH}/`, ttlMs: 5_000, staleMs: 30_000 },
        { prefix: MARKET_NAMES_PATH.replace(/[^/]*$/, ''), ttlMs: 60 * 60_000, staleMs: 24 * 60 * 60_000 },
    ] : []),
    ...(config.ODDS_ENABLED || config.RESULTS_ENABLED ? [{ prefix: LIVE_LIST_PATH, ttlMs: 10_000, staleMs: 60_000 }] : []),
    ...(config.ODDS_ENABLED || config.RESULTS_ENABLED || config.TOP_ENABLED ? [{ prefix: KEYS_PATH, ttlMs: 60 * 60_000, staleMs: 24 * 60 * 60_000 }] : []),
    // Rules for further endpoints go here. TTLs by how fast the data changes, as used for the previous target:
    // { prefix: '/api/...', ttlMs: 10_000, staleMs: 2 * 60_000 },            // live lists (prematch events)
    // { prefix: '/api/...', ttlMs: 5 * 60_000, staleMs: 60 * 60_000 },       // lobbies, catalogs
    // { prefix: '/api/...', ttlMs: 10 * 60_000, staleMs: 6 * 60 * 60_000 },  // config, feature flags
].filter((r) => r.prefix).map((r) => ({ ...r, ttlMs: r.ttlMs * CACHE_TTL_SCALE, staleMs: r.staleMs * CACHE_TTL_SCALE }));

const cache = {
    entries: new Map(),  // url -> { status, body, etag, storedAt, expiresAt, staleUntil, keepUntil, via }; LRU order
    inflight: new Map(), // url -> promise of the upstream call that concurrent requests share
    bytes: 0,
    hits: 0,
    misses: 0,
    coalesced: 0,
    staleServed: 0,
};

const ruleFor = (url) => {
    const endpointPath = endpointPathUnder(url, TARGET_API_BASE) ?? url.pathname;
    return CACHE_RULES.find((r) => endpointPath.startsWith(r.prefix)) || null;
};

function cacheDelete(key) {
    const entry = cache.entries.get(key);
    if (!entry) return;
    cache.bytes -= entry.body.length;
    cache.entries.delete(key);
}

/**
 * The stored entry for `key` if it is fresh or still inside its stale window (the longer pause window
 * when `extended`); marks it most recently used.
 */
function cacheLookup(key, { extended = false } = {}) {
    const entry = cache.entries.get(key);
    if (!entry) return null;
    const now = Date.now();
    if (now >= entry.keepUntil) {
        cacheDelete(key);
        return null;
    }
    if (now >= (extended ? entry.keepUntil : entry.staleUntil)) return null;
    cache.entries.delete(key);
    cache.entries.set(key, entry);
    return { entry, fresh: now < entry.expiresAt };
}

function cacheSet(key, entry, rule) {
    if (entry.body.length > CACHE_MAX_BYTES) return;
    cacheDelete(key);
    const expiresAt = entry.storedAt + rule.ttlMs;
    cache.entries.set(key, {
        ...entry,
        expiresAt,
        staleUntil: expiresAt + rule.staleMs,
        keepUntil: expiresAt + Math.max(rule.staleMs, PAUSE_STALE_MAX_MS),
    });
    cache.bytes += entry.body.length;
    for (const oldest of cache.entries.keys()) {
        if (cache.bytes <= CACHE_MAX_BYTES) break;
        cacheDelete(oldest);
    }
}

setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of cache.entries) if (now >= entry.keepUntil) cacheDelete(key);
}, 60_000).unref();

function untilDeadline(promise, deadline) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(timeoutError()), Math.max(0, deadline - Date.now()));
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Upstream trouble a stale copy may stand in for - but not a definitive 4xx answer from the API. */
function isUpstreamTrouble(e) {
    if (e.status < 502) return false;
    const upstream = e.extra?.upstreamStatus;
    return !upstream || upstream >= 500 || upstream === 429;
}

// ---------------------------------------------------------------------------
// HTTP API
// ---------------------------------------------------------------------------

/**
 * Runs fn(page, remainingMs) on a fresh page of `route`, finishing by `deadline` (epoch ms).
 * The page is always closed, including when the deadline hits mid-navigation.
 */
async function withPage(fn, deadline, route) {
    let timer;
    let lease;
    let timedOut = false;
    const work = (async () => {
        lease = await getPage(route);
        if (timedOut) throw timeoutError(); // got a page only after the deadline: finally below closes it
        return fn(lease.page, Math.max(1000, deadline - Date.now()));
    })();
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => { timedOut = true; reject(timeoutError()); }, Math.max(0, deadline - Date.now()));
    });
    work.catch(() => {}); // after a timeout, fn rejects once its page is closed; nobody awaits that
    try {
        return await Promise.race([work, timeout]);
    } finally {
        clearTimeout(timer);
        if (lease) await lease.release();
        else work.finally(() => lease?.release()).catch(() => {});
    }
}

function toHttpError(err) {
    if (err instanceof HttpError) return err;
    if (err?.name === 'TimeoutError') return new HttpError(504, err.message);
    return new HttpError(502, err?.message || 'upstream error');
}

function sendError(res, err) {
    const e = toHttpError(err);
    if (e.status >= 500 && e.status !== 503) logError(`[error ${e.status}]`, e.message); // 503s are expected load/outage answers
    if (res.headersSent) return;
    res.set(e.headers || {});
    res.status(e.status).json({ error: e.message, ...e.extra });
}

/** Builds TARGET_API_BASE + endpoint and refuses anything that would leave it (another origin, or ../ out of its path). */
function resolveApiUrl(endpoint) {
    if (typeof endpoint !== 'string' || !endpoint.trim()) {
        throw new HttpError(400, `Missing ?endpoint= parameter: a path under ${TARGET_API_BASE} (node scripts/discover.js lists candidates)`);
    }
    if (endpoint.length > 2048) throw new HttpError(400, 'endpoint is too long');
    if (!endpoint.startsWith('/') || endpoint.startsWith('//')) {
        throw new HttpError(400, 'endpoint must be a path starting with a single "/"');
    }
    let url;
    try {
        url = new URL(TARGET_API_BASE + endpoint);
    } catch {
        throw new HttpError(400, 'endpoint is not a valid path');
    }
    if (!underApiBase(url)) throw new HttpError(400, `endpoint must stay under ${TARGET_API_BASE}`);
    return url;
}

function sendEntry(res, entry, state) {
    res.set({ 'X-Cache': state, Age: String(Math.floor((Date.now() - entry.storedAt) / 1000)), ETag: entry.etag });
    if (PROXY_MODE !== 'direct' && entry.via) res.set('X-Proxy', entry.via);
    res.type('application/json').send(entry.body); // answers 304 itself when If-None-Match matches the ETag
}

/**
 * `degraded` only for trouble that lasts: the 10-minute pause after refusals in a row, the circuit opening again,
 * proxies all benched, a WebSocket feed gone quiet, no sports-feed snapshot for FEED_STALE_MIN, no top-feed selection
 * for TOP_STALE_MS, the site out of reach (network.js). A single refusal (the
 * gate closed for a minute or three) or a first circuit opening is over by the caller's next read and answered from
 * cache meanwhile - reported as degraded, it raised outage alerts for minutes in which nothing was missing (mr-z1,
 * 10-11 Dec 2026).
 */
function overallStatus() {
    const primary = primaryRoute();
    if (!hasLiveSession(primary)) return [...routes.values()].some((r) => r.refreshing) ? 'warming' : 'down';
    const degraded = backoff.check().paused || (breaker.state === 'open' && breaker.opens > 1) || proxyPool.snapshot().fallbackToDirect
        || socketsStale(primary, primary.session) || feed.stale() || topOverdue() || network.down;
    return degraded ? 'degraded' : 'ready';
}

/** What /session/status and /health/proxies show about one route's session. */
function sessionView(route) {
    const now = Date.now();
    const session = hasLiveSession(route) ? route.session : null;
    const clearance = clearanceInfo(route.cookies, now);
    return {
        route: route.label,
        warm: Boolean(session),
        sessionId: session?.id ?? null,
        cfClearancePresent: clearance.present,
        cfClearanceExpiresAt: iso(clearance.expiresAt),
        cfClearanceExpired: clearance.expired,
        lastVerifiedAt: iso(session?.lastVerifiedAt),
        sessionAgeSec: session ? Math.round((now - session.createdAt) / 1000) : null,
        challengeSolvedAtWarmup: session ? session.challengeSolved : null,
        cookiesRestoredFromDisk: route.restoredFromDisk,
        refreshing: Boolean(route.refreshing),
        lastRefresh: route.lastRefresh && { ...route.lastRefresh, at: iso(route.lastRefresh.at) },
    };
}

/** Admin actions change state, so they need a header a web page can't send cross-site without a CORS preflight. */
function requireAdmin(req, res, next) {
    if (req.get('x-proxy-admin') === '1') return next();
    res.status(403).json({ error: 'admin actions need the header X-Proxy-Admin: 1' });
}

const app = express();
app.disable('x-powered-by');

if (PROXY_TOKEN) {
    const expected = Buffer.from(PROXY_TOKEN);
    app.use((req, res, next) => {
        const given = Buffer.from(req.get('x-proxy-token') || (req.get('authorization') || '').replace(/^Bearer\s+/i, ''));
        if (given.length === expected.length && timingSafeEqual(given, expected)) return next();
        res.status(401).json({ error: 'missing or wrong token - send X-Proxy-Token: <token> or Authorization: Bearer <token>' });
    });
}

app.get('/health', (req, res) => {
    const now = Date.now();
    const primary = primaryRoute();
    const s = hasLiveSession(primary) ? primary.session : null;
    const clearance = clearanceInfo(primary.cookies, now);
    const proxies = proxyPool.snapshot();
    res.json({
        status: overallStatus(),
        target: { origin: TARGET_ORIGIN, homeUrl: TARGET_HOME_URL, thenPaths: config.TARGET_THEN_PATHS, apiBase: TARGET_API_BASE },
        network: network.snapshot(), // whether the site can be reached at all (NETWORK_CHECK_SEC)
        browser: {
            connected: Boolean(pool.browser?.connected),
            pid: pool.browser?.process()?.pid ?? null,
            uptimeSec: pool.browser ? Math.round((now - pool.launchedAt) / 1000) : 0,
            relaunches: pool.relaunches,
            activePages: pool.activePages,
            queued: pool.waiters.length,
        },
        session: {
            route: primary.label,
            warm: Boolean(s),
            id: s?.id ?? null,
            warmedAt: s ? iso(s.createdAt) : null,
            ageSec: s ? Math.round((now - s.createdAt) / 1000) : null,
            lastVerifiedAt: iso(s?.lastVerifiedAt),
            warmupError: primary.lastRefresh?.ok === false ? primary.lastRefresh.error : null,
            refreshing: Boolean(primary.refreshing),
            refreshes: primary.refreshes,
            lastRefresh: primary.lastRefresh && { ...primary.lastRefresh, at: iso(primary.lastRefresh.at) },
            cookiesLoaded: primary.cookies.length,
            cfClearance: clearance.present,
            clearanceExpiresInSec: clearance.expiresAt ? Math.round((clearance.expiresAt - now) / 1000) : null,
            cookieNames: primary.cookies.map((c) => c.name),
            observedApiCalls: pool.observed.size,
            apiBaseSeen: apiBaseSeen(),
            websocket: s ? {
                ...s.socketLog.summary(), lastActivityAt: iso(s.socketLog.lastActivityAt), stale: socketsStale(primary, s, now),
                rebuildingIfNoneOpen: Boolean(s.reopenTimer), // one closed: rebuilt WS_REOPEN_SEC later unless one is open then
            } : null,
        },
        feed: { ...feed.snapshot({ enabled: config.FEED_ENABLED, settings: feedSettings }), pageSpeaksIt: s ? feedReady(s) : null },
        sports: { read: config.SPORTS ?? 'all', lists: MATCH_LISTS }, // SPORTS: the only sports in any answer, and the lists asked for
        results: {
            ...results.snapshot({ enabled: config.RESULTS_ENABLED }),
            poller: config.RESULTS_ENABLED && config.RESULTS_LIVE_MS ? {
                everySec: config.RESULTS_LIVE_MS / 1000, runs: livePoll.runs, running: livePoll.running, failuresInARow: livePoll.failuresInARow,
                lastRunAt: iso(livePoll.lastRunAt), lastOkAt: iso(livePoll.lastOkAt), nextAt: iso(livePoll.nextAt),
                lastError: livePoll.lastError && { ...livePoll.lastError, at: iso(livePoll.lastError.at) },
            } : null,
            refresher: config.RESULTS_ENABLED && config.RESULTS_REFRESH_MS ? {
                everyMin: config.RESULTS_REFRESH_MS / 60_000, runs: refresher.runs, running: refresher.running, lists: refresher.lists,
                lastRunAt: iso(refresher.lastRunAt), lastOkAt: iso(refresher.lastOkAt), nextAt: iso(refresher.nextAt),
                lastError: refresher.lastError && { ...refresher.lastError, at: iso(refresher.lastError.at) },
            } : null,
        },
        top: config.TOP_ENABLED ? {
            enabled: true, stale: topStale(now), ...top.snapshot(now),
            settings: {
                maxMatches: config.TOP_MATCHES, days: config.TOP_DAYS_MS / 86_400_000, everyMin: config.TOP_REFRESH_MS / 60_000,
                pinned: config.TOP_LEAGUES, excluded: config.TOP_EXCLUDE_LEAGUES, sports: config.TOP_SPORTS,
                excludedSports: config.TOP_EXCLUDE_SPORTS, excludeEsports: config.TOP_EXCLUDE_ESPORTS,
                excludeSimulated: config.TOP_EXCLUDE_SIMULATED, excludeSpecial: config.TOP_EXCLUDE_SPECIAL,
            },
            refresher: {
                runs: topRun.runs, running: topRun.running, lastRunAt: iso(topRun.lastRunAt), lastOkAt: iso(topRun.lastOkAt), nextAt: iso(topRun.nextAt),
                failuresInARow: topRun.failuresInARow, lastError: topRun.lastError && { ...topRun.lastError, at: iso(topRun.lastError.at) },
                upcoming: topRun.last?.upcoming ?? null, leagues: topRun.last?.leagues ?? null,
            },
            oddsKeeper: TOP_ODDS ? {
                callsPerMin: config.TOP_ODDS_CALLS_PER_MIN, ageScale: config.TOP_ODDS_AGE_SCALE, calls: topOdds.calls, matches: topOdds.matches,
                changed: topOdds.changed, failures: topOdds.failures, failuresInARow: topOdds.failuresInARow, running: topOdds.running,
                waitingFor: topOdds.waiting, lastCallAt: iso(topOdds.lastCallAt), lastOkAt: iso(topOdds.lastOkAt), nextAt: iso(topOdds.nextAt),
                lastError: topOdds.lastError && { ...topOdds.lastError, at: iso(topOdds.lastError.at) },
            } : null,
        } : { enabled: false },
        upstream: {
            circuit: breaker.state,
            failuresInARow: breaker.failures,
            reopensInSec: breaker.state === 'open' ? Math.max(0, Math.round((breaker.openUntil - now) / 1000)) : null,
            lastError: breaker.lastError && { ...breaker.lastError, at: iso(breaker.lastError.at) },
            lastSuccessSecAgo: breaker.lastSuccessAt ? Math.round((now - breaker.lastSuccessAt) / 1000) : null,
            backoff: backoff.snapshot(),
            pacing: { minIntervalMs: config.REQUEST_MIN_INTERVAL_MS, jitterMs: config.REQUEST_JITTER_MS, waiting: pacer.bucket.waiting },
        },
        proxies: {
            mode: proxies.mode, total: proxies.total, available: proxies.available, benched: proxies.benched,
            fallbackToDirect: proxies.fallbackToDirect,
        },
        cache: {
            entries: cache.entries.size,
            sizeMb: Number((cache.bytes / 1048576).toFixed(2)),
            maxMb: CACHE_MAX_BYTES / 1048576,
            hits: cache.hits,
            misses: cache.misses,
            coalesced: cache.coalesced,
            staleServed: cache.staleServed,
            inflight: cache.inflight.size,
            rules: CACHE_RULES.map((r) => ({ prefix: r.prefix, ttlSec: r.ttlMs / 1000, staleSec: r.staleMs / 1000 })),
        },
        process: { pid: process.pid, supervised: SUPERVISED, rssMb: Math.round(process.memoryUsage().rss / 1048576) },
        uptimeSec: Math.round((now - startedAt) / 1000),
    });
});

// GET /health/proxies - every proxy's status, failures and bench state
app.get('/health/proxies', (req, res) => {
    const snapshot = proxyPool.snapshot();
    res.json({
        ...snapshot,
        file: config.PROXY_FILE,
        proxies: snapshot.proxies.map((p) => ({ ...p, session: sessionView(routeFor(proxyPool.get(p.id))) })),
        direct: { usedAsFallback: snapshot.fallbackToDirect, session: sessionView(directRoute) },
    });
});

// POST /health/proxies/<host:port>/unbench (or /all/unbench) - back into rotation now
app.post('/health/proxies/:id/unbench', requireAdmin, (req, res) => {
    const { id } = req.params;
    const count = proxyPool.unbench(id);
    if (!count) return res.status(404).json({ error: `no proxy ${id} - ids are host:port as listed at GET /health/proxies, or "all"` });
    for (const entry of proxyPool.entries) {
        if (id !== 'all' && entry.id !== id) continue;
        const route = routeFor(entry);
        route.nextRefreshAt = 0;
        route.refreshFailures = 0;
        route.browserFailures = 0;
    }
    log(`[proxies] ${id} unbenched by operator`);
    res.json({ unbenched: count, ...proxyPool.snapshot() });
});

// POST /health/proxies/reload - re-read proxies.txt without a restart
app.post('/health/proxies/reload', requireAdmin, (req, res) => {
    if (PROXY_MODE === 'direct') return res.status(409).json({ error: 'PROXY_MODE=direct: proxies.txt is not used' });
    const result = loadProxyFile();
    res.json({ added: result.added, removed: result.removed, changed: result.changed, errors: result.errors, ...proxyPool.snapshot() });
});

// GET /session/status - Cloudflare clearance and session age of the route in use (and of every route)
app.get('/session/status', (req, res) => {
    const primary = primaryRoute();
    res.json({
        ...sessionView(primary),
        proxyMode: PROXY_MODE,
        backoff: backoff.snapshot(),
        cookiesFile: { path: config.COOKIES_FILE, lastSavedAt: iso(cookieStore.savedAt), loadedFrom: cookieStore.loadedFrom },
        routes: PROXY_MODE === 'direct' ? undefined : [...routes.values()].map(sessionView),
    });
});

// POST /session/refresh[?route=primary|all|direct|<host:port>][&resetBackoff=1] - rebuild sessions now
app.post('/session/refresh', requireAdmin, async (req, res) => {
    const which = String(req.query.route || 'primary');
    const targets = which === 'primary' ? [primaryRoute()]
        : which === 'all' ? [...new Set([...wantedRoutes(), ...[...routes.values()].filter((r) => r.session)])]
            : [routes.get(which === 'direct' ? 'direct' : `proxy:${which}`)].filter(Boolean);
    if (!targets.length) return res.status(404).json({ error: `no route ${which}` });
    if (req.query.resetBackoff === '1') {
        backoff.reset();
        log('[backoff] reset by operator');
    }
    const results = [];
    for (const route of targets) {
        try {
            await refreshRoute(route, 'manual refresh', { manual: true });
            results.push({ route: route.label, ok: true, sessionId: route.session?.id ?? null });
        } catch (err) {
            results.push({ route: route.label, ok: false, error: err.message });
        }
    }
    res.status(results.every((r) => r.ok) ? 200 : 502).json({ results, backoff: backoff.snapshot() });
});

// GET /metrics - per-endpoint counters, latency, 403/429 rate, pacing, backoff (JSON)
app.get('/metrics', (req, res) => {
    const proxies = proxyPool.snapshot();
    res.json({
        generatedAt: new Date().toISOString(),
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        ...telemetry.snapshot(),
        circuitBreaker: { state: breaker.state, trips: breaker.trips, failuresInARow: breaker.failures },
        backoff: backoff.snapshot(),
        feed: feed.snapshot({ enabled: config.FEED_ENABLED, settings: feedSettings }),
        pacing: pacer.stats(),
        cache: {
            entries: cache.entries.size, sizeMb: Number((cache.bytes / 1048576).toFixed(2)),
            hits: cache.hits, misses: cache.misses, coalesced: cache.coalesced, staleServed: cache.staleServed,
        },
        proxies: { mode: proxies.mode, total: proxies.total, available: proxies.available, benched: proxies.benched, fallbackToDirect: proxies.fallbackToDirect },
    });
});

/** What a call is, for logs: path and query, and a POST's form (shortened). */
function describeCall(url, request) {
    const form = request?.form;
    if (form === undefined) return `${url.pathname}${url.search}`;
    return `${request.method} ${url.pathname}${url.search} ${form.length > 64 ? `${form.slice(0, 61)}...` : form || '(empty form)'}`;
}

/**
 * TARGET_API_BASE + endpoint (`url`) through the cache: { entry, state, staleReason }. `state` is HIT, MISS or COALESCED
 * (a call already in flight answered it), or STALE - a copy past its TTL standing in while upstream is unavailable,
 * with `staleReason` saying why. Throws HttpError when upstream fails and no cached copy may stand in. `request`: see
 * fetchApi; one with a `form` (a POST: its body in plain text) is cached apart from the other forms sent to `url`.
 */
async function cachedApi(url, { fresh = false, deadline, request = null }) {
    const t0 = Date.now();
    const key = request?.form === undefined ? url.href : `${url.href} ${request.method} ${request.form}`;
    const endpointKey = url.pathname;
    const rule = ruleFor(url);
    telemetry.request(endpointKey);

    const cached = rule && !fresh ? cacheLookup(key) : null;
    if (cached?.fresh) {
        cache.hits++;
        telemetry.cache(endpointKey, 'HIT');
        return { entry: cached.entry, state: 'HIT' };
    }

    try {
        let state = 'COALESCED';
        let shared = cache.inflight.get(key);
        if (shared) {
            cache.coalesced++;
        } else {
            state = 'MISS';
            cache.misses++;
            shared = fetchApi(url, deadline, endpointKey, request)
                .then((entry) => {
                    if (rule) cacheSet(key, entry, rule);
                    return entry;
                })
                .finally(() => cache.inflight.delete(key));
            cache.inflight.set(key, shared);
        }
        telemetry.cache(endpointKey, state);
        const entry = await untilDeadline(shared, deadline);
        const how = state === 'MISS' ? `MISS, credentials: ${entry.credentials}` : state;
        log(`[api] ${describeCall(url, request)} -> ${entry.status} (${how}${PROXY_MODE === 'direct' ? '' : `, via ${entry.via}`}) in ${Date.now() - t0}ms`);
        return { entry, state };
    } catch (err) {
        const e = toHttpError(err);
        // Upstream unavailable: answer from cache if this endpoint's rule allows it (never for &fresh=1).
        // During a 403/429 backoff anything cached up to PAUSE_STALE_MAX_MIN old is served.
        let stale = null;
        if (rule && !fresh) {
            if (e.gateClosed || e.extra?.blocked) stale = cacheLookup(key, { extended: true });
            else if (isUpstreamTrouble(e)) stale = cacheLookup(key);
        }
        if (!stale) throw e;
        cache.staleServed++;
        telemetry.cache(endpointKey, stale.fresh ? 'HIT' : 'STALE');
        logEvery(10_000, 'stale', log, `[api] serving cached copies while upstream is unavailable (${e.message})`);
        return { entry: stale.entry, state: stale.fresh ? 'HIT' : 'STALE', staleReason: e.message };
    }
}

const staleReasonHeader = (reason) => reason.slice(0, 200).replace(/[^\x20-\x7e]/g, ' ');
const wantsFresh = (req) => req.query.fresh === '1' || /no-cache/i.test(req.get('cache-control') || '');

// GET /api/fetch?endpoint=/api/...   -> TARGET_API_BASE + endpoint   (&fresh=1 skips the cache)
app.get('/api/fetch', async (req, res) => {
    let url;
    try {
        url = resolveApiUrl(req.query.endpoint);
    } catch (err) {
        return sendError(res, err);
    }
    try {
        const { entry, state, staleReason } = await cachedApi(url, { fresh: wantsFresh(req), deadline: Date.now() + REQUEST_TIMEOUT_MS });
        if (staleReason) res.set('X-Stale-Reason', staleReasonHeader(staleReason));
        sendEntry(res, entry, state);
    } catch (err) {
        sendError(res, err);
    }
});

// GET /api/observed - the XHR/fetch calls the target site made while loading (newest last). `endpoint` is
// what to pass as /api/fetch?endpoint= to make the same call (null when it isn't under TARGET_API_BASE).
app.get('/api/observed', (req, res) => {
    const calls = [...pool.observed.values()].map((c) => {
        const url = new URL(c.url);
        const endpointPath = endpointPathUnder(url, TARGET_API_BASE);
        return { ...c, endpoint: endpointPath === null ? null : endpointPath + url.search };
    });
    const filter = req.query.host;
    res.json({
        apiBase: TARGET_API_BASE,
        count: calls.length,
        hosts: [...new Set(calls.map((c) => new URL(c.url).host))],
        calls: filter ? calls.filter((c) => new URL(c.url).host.includes(filter)) : calls,
    });
});

/** A whole-number query parameter: `fallback` when absent, NaN when not a number in min..max. */
function intParam(value, { min, max, fallback }) {
    if (value === undefined || value === '') return fallback;
    if (typeof value !== 'string' || !/^\d{1,15}$/.test(value)) return NaN;
    const n = Number(value);
    return n >= min && n <= max ? n : NaN;
}

// GET /api/ws/messages?since=<next>&session=<sessionId>   -> what the session page's own WebSockets received,
// oldest first, as the site sent it (decompressed). Pass the answer's `next` and `sessionId` back to continue;
// `reset: true` means a new session page, whose messages start over (rebuild your state from them).
app.get('/api/ws/messages', async (req, res) => {
    const since = intParam(req.query.since, { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0 });
    const limit = intParam(req.query.limit, { min: 1, max: 10_000, fallback: 1000 });
    const sessionId = intParam(req.query.session, { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: null });
    if ([since, limit, sessionId].some(Number.isNaN)) {
        return res.status(400).json({ error: 'since and session must be whole numbers (next and sessionId of the previous answer); limit 1-10000' });
    }
    const route = primaryRoute();
    let session;
    try {
        session = await getSession(route);
    } catch (err) {
        return sendError(res, err);
    }
    const { socketLog } = session;
    const reset = (sessionId !== null && sessionId !== session.id) || since > socketLog.seq;
    const page = socketLog.read({ since: reset ? 0 : since, limit, socket: typeof req.query.socket === 'string' ? req.query.socket : '' });
    res.type('application/json').send(`{"route":${JSON.stringify(route.label)},"sessionId":${session.id},"reset":${reset},`
        + `"oldest":${page.oldest},"next":${page.next},"gap":${page.gap},"more":${page.more},"messages":${page.json}}`);
});

// GET /api/results?since=<next>&sport=<id>   -> finished matches the session pages saw end (results.js), oldest change
// first: { next, reset, more, results }. Pass `next` back as `since` for what changed since; a result comes again when
// it gets names it was missing or the site corrects its score. Country, league and team names as the site shows them,
// from the name lists the results refresher (or /api/matches, /api/leagues) last read. Only the sports read (SPORTS).
// A result is `inferred` when no message announced it: the live list lost the match - its score is the last one seen
// (`scoreSeenAt`), and the socket's message, if it comes, replaces it. &inferred=0 leaves those out.
// Reads what was collected - no upstream call.
app.get('/api/results', (req, res) => {
    const since = intParam(req.query.since, { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0 });
    const limit = intParam(req.query.limit, { min: 1, max: 5000, fallback: 500 });
    const sportId = intParam(req.query.sport, { min: 1, max: Number.MAX_SAFE_INTEGER, fallback: null });
    const inferred = req.query.inferred === undefined || req.query.inferred === '' ? true : flagParam(req.query.inferred);
    if ([since, limit, sportId].some(Number.isNaN) || inferred === null) {
        return res.status(400).json({ error: 'since must be a whole number (next of the previous answer), sport a sport id (football: 6046), limit 1-5000, inferred 1 or 0' });
    }
    if (sportNotRead(res, sportId)) return;
    if (!config.RESULTS_ENABLED) return res.status(404).json({ error: 'results are off (RESULTS_ENABLED=off)' });
    const page = results.read({ since, limit, sportId, inferred, names: latestNames });
    res.json({ ...page, lastUpdateAt: iso(results.lastUpdateAt) });
});

/** A time query parameter: null when absent, epoch ms from an ISO 8601 time or from epoch ms (12-14 digits), else NaN. */
function timeParam(value) {
    if (value === undefined || value === '') return null;
    if (typeof value !== 'string') return NaN;
    if (/^\d+$/.test(value)) return /^\d{12,14}$/.test(value) ? Number(value) : NaN; // epoch seconds would read as 1970
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : NaN;
}

const parsedBodies = new WeakMap(); // cache entry -> its JSON, so a list of several MB is not parsed again for every request
/** A cached answer's JSON, kept as long as the entry: for the match lists, which many requests read. */
function entryJson(entry) {
    if (!parsedBodies.has(entry)) parsedBodies.set(entry, JSON.parse(entry.body.toString('utf8')));
    return parsedBodies.get(entry);
}
/** An answer's JSON, not kept: for answers read into something smaller (names) or read once (prices) - kept parsed for as
 * long as the cache keeps them (an hour, during a pause), price answers of 100-200 KB each would hold a lot of memory. */
const parseBody = (entry) => JSON.parse(entry.body.toString('utf8'));

/** One answer for several cached ones: X-Cache STALE if any is, else MISS, else COALESCED, else HIT; the oldest copy's time. */
function combined(answers) {
    const states = new Set(answers.map((a) => a.state));
    return {
        state: ['STALE', 'MISS', 'COALESCED'].find((state) => states.has(state)) || 'HIT',
        storedAt: answers.length ? Math.min(...answers.map((a) => a.entry.storedAt)) : null,
        staleReason: answers.find((a) => a.staleReason)?.staleReason ?? null,
        via: answers.find((a) => a.entry.via)?.entry.via ?? null,
    };
}

/** X-Cache, X-Stale-Reason and X-Proxy for an answer made of cached ones (combined). */
function sendCacheHeaders(res, info) {
    res.set('X-Cache', info.state);
    if (info.staleReason) res.set('X-Stale-Reason', staleReasonHeader(info.staleReason));
    if (PROXY_MODE !== 'direct' && info.via) res.set('X-Proxy', info.via);
}

/** The site's pre-match lists that hold the sports read (SPORTS - football's alone by default: matches.js matchListPaths). */
const MATCH_LISTS = matchListPaths(config.SPORTS);
/** Those lists, through the cache, in the site's order (football's, then every other sport's). */
const prematchLists = ({ fresh = false, deadline }) => Promise.all(MATCH_LISTS.map((path) => cachedApi(resolveApiUrl(path), { fresh, deadline })));
/** What SPORTS reads, for errors and the log: "football", "sport 48242", "sports 6046, 48242" or "every sport". */
const SPORTS_READ = config.SPORTS === null ? 'every sport'
    : config.SPORTS.length > 1 ? `sports ${config.SPORTS.join(', ')}` : config.SPORTS[0] === FOOTBALL ? 'football' : `sport ${config.SPORTS[0]}`;
/** A sport asked for that mr-r does not read: answers 400 and returns true. */
function sportNotRead(res, sportId) {
    if (sportId === null || isReadSport(sportId, config.SPORTS)) return false;
    res.status(400).json({ error: `mr-r reads only ${SPORTS_READ} (SPORTS): sport ${sportId} is in no answer` });
    return true;
}

// The site's name lists (matches.js): what each one is read into, once per cached copy - the team names are 157 KB.
const NAME_LISTS = [
    { key: 'sports', path: SPORT_NAMES_PATH, read: namesOf },
    { key: 'countryNames', path: COUNTRY_NAMES_PATH, read: namesOf },
    { key: 'leagues', path: LEAGUE_NAMES_PATH, read: namesOf },
    { key: 'teams', path: TEAM_NAMES_PATH, read: namesOf },
    { key: 'countryList', path: COUNTRIES_PATH, read: (body) => body },
    { key: 'catalogue', path: LEAGUES_PATH, read: leagueCatalogue },
];
const nameListOf = new WeakMap(); // cache entry of a name list -> what it was read into
// The names last read, for GET /api/results (which asks the site for nothing): the refresher reads them every
// RESULTS_REFRESH_MINUTES, /api/matches and /api/leagues whenever they are asked.
let latestNames = {};

/**
 * The site's names, through the cache (each list kept an hour, CACHE_RULES): { sports, countries, leagues, teams,
 * catalogue, countrySequences } - Maps, as matches.js namedEvent and leaguesOf (and top.js rankLeagues) take them. Sport names the session pages taught results.js
 * stand in for missing ones. A list the site does not give (upstream trouble, an answer that is no list) is logged and
 * stands in with what it gave last (empty if never): names are a nicety, never a reason to fail.
 */
async function siteNames(deadline) {
    const answers = await Promise.allSettled(NAME_LISTS.map(({ path }) => cachedApi(resolveApiUrl(path), { deadline })));
    const lists = {};
    NAME_LISTS.forEach(({ key, path, read }, i) => {
        const answer = answers[i];
        try {
            if (answer.status === 'rejected') throw answer.reason;
            if (!nameListOf.has(answer.value.entry)) nameListOf.set(answer.value.entry, read(parseBody(answer.value.entry)));
            lists[key] = nameListOf.get(answer.value.entry);
        } catch (err) {
            logEvery(10 * 60_000, `names-${path}`, logWarn, `[names] no names from ${path}: ${err.message}`);
            lists[key] = null;
        }
    });
    const countries = lists.countryList || lists.countryNames ? countriesOf(lists.countryList, null) : latestNames.countries ?? new Map();
    for (const [id, name] of lists.countryNames ?? []) countries.set(id, name); // AD018's display names win
    const names = {
        sports: new Map([...results.sports, ...(lists.sports ?? latestNames.sports ?? [])]),
        countries,
        leagues: lists.leagues ?? latestNames.leagues ?? new Map(),
        teams: lists.teams ?? latestNames.teams ?? new Map(),
        catalogue: lists.catalogue ?? latestNames.catalogue ?? new Map(),
        countrySequences: lists.countryList ? sequencesOf(lists.countryList) : latestNames.countrySequences ?? new Map(),
    };
    latestNames = names;
    return names;
}

/** The pre-match lists merged (matches.js mergeLists), the sports read only: { merged, list } - `list` for the cache headers (combined). */
async function mergedPrematch({ fresh, deadline }) {
    const lists = await prematchLists({ fresh, deadline });
    try {
        return { merged: mergeLists(lists.map((answer) => entryJson(answer.entry)), config.SPORTS), list: combined(lists) };
    } catch (err) {
        throw new HttpError(502, `${err.message} - the site's lists: ${MATCH_LISTS.map((path) => `/api/fetch?endpoint=${path}`).join(', ')}`);
    }
}

// GET /api/leagues?sport=<id>&country=<id>&all=1   -> the leagues with upcoming matches (matches.js leaguesOf):
// { updatedAt, total, leagues: [{ id, name, sportId, sport, countryId, country, matches, nextKickoff }] }, by sport,
// then country, then league name. From the same cached lists as /api/matches, with the site's league and country
// names. &all=1 adds every other league the site knows (its league catalogue, /pc/AD024) with matches 0 - which sport
// and country they belong to the site does not say (null), so a sport or country asked for leaves them out, and so does
// SPORTS unless it is all (only the sports read are in any answer).
app.get('/api/leagues', async (req, res) => {
    if (!config.MATCHES_ENABLED) return res.status(404).json({ error: 'upcoming matches and leagues are off (MATCHES_ENABLED=off)' });
    const [sportId, countryId] = ['sport', 'country'].map((name) => intParam(req.query[name], { min: 1, max: Number.MAX_SAFE_INTEGER, fallback: null }));
    const all = flagParam(req.query.all);
    if ([sportId, countryId].some(Number.isNaN) || all === null) {
        return res.status(400).json({ error: 'sport and country must be ids (football: 6046), all 1 or 0' });
    }
    if (sportNotRead(res, sportId)) return;
    const deadline = Date.now() + REQUEST_TIMEOUT_MS;
    try {
        const names = siteNames(deadline);
        const { merged, list } = await mergedPrematch({ fresh: wantsFresh(req), deadline });
        const leagues = leaguesOf(merged, await names, { all: all && config.SPORTS === null, sportId, countryId });
        sendCacheHeaders(res, list);
        res.json({ updatedAt: iso(list.storedAt), total: leagues.length, leagues });
    } catch (err) {
        sendError(res, err);
    }
});

// GET /api/matches?sport=<id>&league=<id>&country=<id>&from=<time>&to=<time>&limit=&offset=   -> meribets' upcoming
// matches (matches.js), by kickoff: { updatedAt, total, offset, more, sports, matches }, each with its country and its
// league and team names as the site shows them. Every match unless a limit is given (limit=1-MAX_MATCHES). The site's
// pre-match lists of the sports read (SPORTS: football's alone by default; all: football's and the rest), each asked
// for at most once a minute (CACHE_RULES), merged; the filters pick from them. Times: ISO 8601 or epoch milliseconds.
// &odds=1 adds each match's main markets as GET /api/odds gives them (`markets`, [] without prices; &lines=all for every
// line, not only the main one) and `oddsUpdatedAt`, for at most MAX_ODDS_MATCHES matches: limit then defaults to 20.
app.get('/api/matches', async (req, res) => {
    if (!config.MATCHES_ENABLED) return res.status(404).json({ error: 'upcoming matches are off (MATCHES_ENABLED=off)' });
    const withOdds = flagParam(req.query.odds);
    const lines = linesParam(req.query.lines, 'main');
    if (withOdds === null || !lines) return res.status(400).json({ error: 'odds must be 1 or 0, lines main or all' });
    if (withOdds && !config.ODDS_ENABLED) return oddsOff(res);
    const [sportId, leagueId, countryId] = ['sport', 'league', 'country']
        .map((name) => intParam(req.query[name], { min: 1, max: Number.MAX_SAFE_INTEGER, fallback: null }));
    const limit = intParam(req.query.limit, withOdds ? { min: 1, max: MAX_ODDS_MATCHES, fallback: 20 } : { min: 1, max: MAX_MATCHES, fallback: Infinity });
    const offset = intParam(req.query.offset, { min: 0, max: 1_000_000, fallback: 0 });
    if ([sportId, leagueId, countryId, limit, offset].some(Number.isNaN)) {
        return res.status(400).json({
            error: `sport, league and country must be ids (football: 6046), limit 1-${withOdds ? `${MAX_ODDS_MATCHES} with odds=1` : MAX_MATCHES}, offset 0 or more`,
        });
    }
    if (sportNotRead(res, sportId)) return;
    const fromMs = timeParam(req.query.from);
    const toMs = timeParam(req.query.to);
    if (Number.isNaN(fromMs) || Number.isNaN(toMs)) {
        return res.status(400).json({ error: 'from and to must be times: ISO 8601 (2026-12-12T18:00:00Z) or epoch milliseconds' });
    }
    const deadline = Date.now() + REQUEST_TIMEOUT_MS;
    try {
        // Names are a nicety: without them (upstream trouble) the matches still come, with the list's own names.
        const names = siteNames(deadline);
        const { merged, list } = await mergedPrematch({ fresh: wantsFresh(req), deadline });
        const page = upcomingMatches(merged, { names: await names, sportId, leagueId, countryId, fromMs, toMs, limit, offset });
        let odds = null;
        if (withOdds && page.matches.length) {
            const [answer, names] = await Promise.all([
                mainOdds(page.matches.map((m) => m.id), { deadline, fresh: wantsFresh(req) }), marketNames(deadline),
            ]);
            for (const m of page.matches) {
                m.markets = eventMarkets(answer.byEvent.get(m.id), { marketNames: names, home: m.home, away: m.away, lines });
            }
            odds = answer;
        }
        sendCacheHeaders(res, list);
        if (odds) res.set('X-Odds-Cache', odds.state);
        res.json({ updatedAt: iso(list.storedAt), ...(withOdds ? { oddsUpdatedAt: iso(odds?.storedAt) } : {}), ...page });
    } catch (err) {
        sendError(res, err);
    }
});

// ---------------------------------------------------------------------------
// Results refresher: the session page loads only the match lists of the pages it shows, and the proxy's own reads are
// mostly answered from its cache, which the page never sees. So that every match has its names when it ends, the site's
// pre-match lists, its live list and its name lists are read every RESULTS_REFRESH_MINUTES (jittered) and handed to
// results.js - through the cache, so the site gets no more calls than /api/matches would make.
// ---------------------------------------------------------------------------

const REFRESH_WAIT_MS = 5_000; // how often to look again while no session page is up or the 403/429 gate is closed
const refresher = { runs: 0, running: false, lastRunAt: 0, lastOkAt: 0, lastError: null, nextAt: 0, lists: 0 };

/** One refresh: the lists' events into results.js, and the names for GET /api/results. Never throws. */
async function refreshResults() {
    const deadline = Date.now() + REQUEST_TIMEOUT_MS;
    const sources = [
        ...MATCH_LISTS.map((path) => ({ path, read: cachedApi(resolveApiUrl(path), { deadline }) })),
        // POSTed as the site's live page asks for it, and maybe answered encrypted: fetchApi decrypts it. Left to the live
        // poller (startLivePoller) while that runs.
        ...(config.RESULTS_LIVE_MS ? [] : [{ path: LIVE_LIST_PATH, read: postToSite(LIVE_LIST_PATH, {}, { deadline }) }]),
    ];
    const names = siteNames(deadline).catch(() => null);
    const answers = await Promise.allSettled(sources.map((source) => source.read));
    const failed = [];
    let taken = 0;
    answers.forEach((answer, i) => {
        const { path } = sources[i];
        try {
            if (answer.status === 'rejected') throw answer.reason;
            if (results.takeApi(path, entryJson(answer.value.entry))) taken++;
            else failed.push(`${path}: no match list`);
        } catch (err) {
            failed.push(`${path}: ${err.message}`);
        }
    });
    await names;
    refresher.runs++;
    refresher.lastRunAt = Date.now();
    refresher.lists = taken;
    // A football list answered with no list (the site offers no football) is no failure while the others came.
    refresher.lastError = taken ? null : { at: refresher.lastRunAt, message: failed.join('; ') };
    if (taken) refresher.lastOkAt = refresher.lastRunAt;
    else logEvery(10 * 60_000, 'results-refresh', logWarn, `[results] refresh read no match list: ${failed.join('; ')}`);
    if (process.env.DEBUG_RESULTS) log(`[results] refresh: ${taken} lists, ${results.events.size} events known${failed.length ? ` (${failed.join('; ')})` : ''}`);
}

/** The results refresher: its first run once a session page is up, then every RESULTS_REFRESH_MINUTES ±20%, never two at once. */
function startResultsRefresher() {
    if (!config.RESULTS_ENABLED || !config.RESULTS_REFRESH_MS) return;
    const schedule = (ms) => {
        if (pool.shuttingDown) return;
        refresher.nextAt = Date.now() + ms;
        refreshTimer = setTimeout(tick, ms);
        refreshTimer.unref();
    };
    const tick = async () => {
        if (!hasLiveSession(primaryRoute()) || !backoff.check().open || network.down) return schedule(REFRESH_WAIT_MS);
        refresher.running = true;
        try {
            await refreshResults();
        } catch (err) {
            logEvery(10 * 60_000, 'results-refresh-crash', logError, '[results] refresh failed:', err.message);
        } finally {
            refresher.running = false;
        }
        return schedule(Math.round(config.RESULTS_REFRESH_MS * (0.8 + Math.random() * 0.4)));
    };
    loops.push({
        name: 'results refresher',
        order: 1,
        wake: (ms) => {
            if (refresher.running) return;
            clearTimeout(refreshTimer);
            schedule(ms);
        },
    });
    schedule(REFRESH_WAIT_MS);
}

// The live poller: the live list (every live match) every RESULTS_LIVE_SECONDS, so results.js knows which matches are live
// and finds the ones that end while the session page's socket is not listening (a restart, a rebuilt session, a pause).
// One POST a minute, through the same cache and pacing as every call. It never gives up: after a failure it waits longer
// (up to 2 minutes) and goes on; while the 403/429 gate is closed, the site cannot be reached or no session page is up, it
// only looks again - and it runs at once when the site can be reached again after an outage (afterOutage).
const livePoll = { runs: 0, running: false, lastRunAt: 0, lastOkAt: 0, failuresInARow: 0, lastError: null, nextAt: 0 };
let liveTimer = null;

async function pollLive() {
    const deadline = Date.now() + REQUEST_TIMEOUT_MS;
    const { entry, state } = await postToSite(LIVE_LIST_PATH, {}, { deadline });
    if (state === 'STALE') throw new Error('only an old copy of the live list (the site is not answering)'); // would make matches look live
    if (!results.takeApi(LIVE_LIST_PATH, entryJson(entry))) throw new Error('the site answered no match list');
}

function startLivePoller() {
    if (!config.RESULTS_ENABLED || !config.RESULTS_LIVE_MS) return;
    const schedule = (ms) => {
        if (pool.shuttingDown) return;
        livePoll.nextAt = Date.now() + ms;
        liveTimer = setTimeout(tick, ms);
        liveTimer.unref();
    };
    const tick = async () => {
        if (!hasLiveSession(primaryRoute()) || !backoff.check().open || network.down) return schedule(REFRESH_WAIT_MS);
        livePoll.running = true;
        livePoll.runs++;
        livePoll.lastRunAt = Date.now();
        try {
            await pollLive();
            livePoll.failuresInARow = 0;
            livePoll.lastError = null;
            livePoll.lastOkAt = livePoll.lastRunAt;
            socketStillAnnounces();
            // Matches are live but the session page's socket announces nothing: its subscription may have died. The results
            // then come from the live list alone (inferred) - worth saying, since the session itself looks healthy.
            const quietMs = Date.now() - (results.lastUpdateAt || startedAt);
            if (results.live.size >= 3 && quietMs > 10 * 60_000) {
                logEvery(30 * 60_000, 'results-quiet', logWarn, `[results] the session page's socket announced no live update for ${Math.round(quietMs / 60_000)} min `
                    + `while ${results.live.size} matches are live: finished matches are found from the live list only (inferred) until it does`);
            }
        } catch (err) {
            livePoll.failuresInARow++;
            livePoll.lastError = { at: Date.now(), message: err.message };
            logEvery(10 * 60_000, 'results-live', logWarn, `[results] live list not read (${livePoll.failuresInARow} in a row, trying again later): ${err.message}`);
        } finally {
            livePoll.running = false;
        }
        const wait = Math.min(config.RESULTS_LIVE_MS * 2 ** Math.min(livePoll.failuresInARow, 6), Math.max(config.RESULTS_LIVE_MS, 2 * 60_000));
        return schedule(Math.round(wait * (0.85 + Math.random() * 0.3)));
    };
    loops.push({
        name: 'live poller',
        order: 0,
        wake: (ms) => {
            if (livePoll.running) return;
            livePoll.failuresInARow = 0; // the outage's failures: the next wait is the usual one again
            clearTimeout(liveTimer);
            schedule(ms);
        },
    });
    schedule(REFRESH_WAIT_MS);
}

// Score changes the live list shows while the session page's socket announces nothing at all for two of its reads: the socket
// is up (WS_STALE_SEC sees data on it) but its subscription is gone - the site may have dropped it when the socket reconnected.
// A fresh page subscribes again - at most every SILENT_SOCKET_REBUILD_MS, and twice as long after each rebuild that did not
// help (up to an hour): a page that never gets live updates (TARGET_THEN_PATHS without /sport/live) is not reloaded for ever.
const SILENT_SOCKET_CHANGES = 3;
const SILENT_SOCKET_REBUILD_MS = 15 * 60_000;

/** After a live list was read: rebuilds the session page when its socket announced none of the score changes the list showed. */
function socketStillAnnounces() {
    const route = primaryRoute();
    if (!hasLiveSession(route)) return;
    if (route.silentRebuilds && results.lastUpdateAt > route.silentRebuildAt) route.silentRebuilds = 0; // the last one helped
    if (results.unannounced < SILENT_SOCKET_CHANGES) return;
    const now = Date.now();
    const quietMs = now - Math.max(results.lastUpdateAt, route.session.createdAt);
    const spacingMs = Math.min(SILENT_SOCKET_REBUILD_MS * 2 ** (route.silentRebuilds || 0), 60 * 60_000);
    if (quietMs < 2 * config.RESULTS_LIVE_MS || now - (route.silentRebuildAt || 0) < spacingMs) return;
    route.silentRebuildAt = now;
    route.silentRebuilds = (route.silentRebuilds || 0) + 1;
    logWarn(`[results] the live list showed ${results.unannounced} score changes that the session page's socket did not announce (nothing from it `
        + `for ${duration(quietMs)}) - rebuilding the session page, so that it subscribes again${route.silentRebuilds > 1
            ? ` (${route.silentRebuilds} times in a row: if it never helps, the page may not be one that gets live updates - TARGET_THEN_PATHS)` : ''}`);
    refreshRoute(route, `its socket announced none of ${results.unannounced} score changes`).catch(() => {});
}

// Results are saved soon after one is made or changed (2 s later, once for several), not only every RESULTS_SAVE_MS: a match
// that ends is announced once, and a crash must not lose it.
let resultsSoonTimer = null;
results.onChange = () => {
    if (resultsSoonTimer || pool.shuttingDown) return;
    resultsSoonTimer = setTimeout(() => {
        resultsSoonTimer = null;
        saveResults();
    }, 2_000);
    resultsSoonTimer.unref();
};

// ---------------------------------------------------------------------------
// Odds (odds.js): what the site's own pages ask for, its POSTs encrypted the way it encrypts them
// ---------------------------------------------------------------------------

const MAX_ODDS_MATCHES = 50; // matches one call may ask prices for: five POSTs to the site, paced like any other
const MAX_MATCHES = 10_000; // the largest ?limit= of GET /api/matches; without one, every match comes
const oddsOff = (res) => res.status(404).json({ error: 'odds are off (ODDS_ENABLED=off)' });
/** ?lines=: main or all, `fallback` when absent, null for anything else. */
const linesParam = (value, fallback) => (value === undefined || value === '' ? fallback : value === 'main' || value === 'all' ? value : null);
/** A 1/0 query parameter: false when absent, null for anything else. */
const flagParam = (value) => (value === undefined || value === '' || value === '0' ? false : value === '1' ? true : null);

const keysOf = new WeakMap(); // cache entry of KEYS_PATH -> its key, IV and switch
/** The key the site's POSTs are encrypted with (odds.js parseKeys), through the cache. fetchApi drops it when it fails. */
async function siteKeys(deadline) {
    const url = resolveApiUrl(KEYS_PATH);
    const { entry } = await cachedApi(url, { deadline, request: { text: true } });
    if (!keysOf.has(entry)) {
        try {
            keysOf.set(entry, parseKeys(entry.body.toString('utf8')));
        } catch (err) {
            cacheDelete(url.href);
            throw new HttpError(502, err.message);
        }
    }
    return keysOf.get(entry);
}

/** `value` POSTed to `path` as the site does it - its form, encrypted, with the session's cookies - through the cache. */
async function postToSite(path, value, { deadline, fresh = false }) {
    const keys = await siteKeys(deadline);
    const request = { method: 'POST', form: formEncode(value), body: requestBody(value, keys), contentType: FORM_TYPE, credentials: 'include', keys };
    return cachedApi(resolveApiUrl(path), { fresh, deadline, request });
}

/** A GET whose answer the site may send encrypted, through the cache. */
async function getFromSite(path, { deadline, fresh = false }) {
    return cachedApi(resolveApiUrl(path), { fresh, deadline, request: { keys: await siteKeys(deadline) } });
}

function readPrices(entry, path) {
    try {
        return oddsByEvent(parseBody(entry));
    } catch (err) {
        cacheDelete(resolveApiUrl(KEYS_PATH).href); // the site may have failed to read the form: a new key, maybe
        throw new HttpError(502, `${err.message} - the site's answer to ${path}`);
    }
}

/** The main markets' prices of upcoming matches `ids`, POSTed BATCH at a time (/pc/AD028): { byEvent, ...combined }. */
async function mainOdds(ids, { deadline, fresh = false }) {
    const sorted = [...new Set(ids)].sort((a, b) => a - b); // the same matches make the same calls, which the cache knows
    const batches = [];
    for (let i = 0; i < sorted.length; i += BATCH) batches.push(sorted.slice(i, i + BATCH));
    const answers = await Promise.all(batches.map((batch) => postToSite(MAIN_ODDS_PATH, batch, { deadline, fresh })));
    const byEvent = new Map();
    for (const answer of answers) for (const [id, prices] of readPrices(answer.entry, MAIN_ODDS_PATH)) byEvent.set(id, prices);
    return { byEvent, ...combined(answers) };
}

const marketNamesByEntry = new WeakMap(); // cache entry of MARKET_NAMES_PATH -> Map(market id -> name)
/** Market names; none (no upstream answer) leaves the names null - the prices come anyway. */
async function marketNames(deadline) {
    try {
        const { entry } = await cachedApi(resolveApiUrl(MARKET_NAMES_PATH), { deadline });
        if (!marketNamesByEntry.has(entry)) marketNamesByEntry.set(entry, marketNamesOf(parseBody(entry)));
        return marketNamesByEntry.get(entry);
    } catch (err) {
        logEvery(10 * 60_000, 'odds-names', logWarn, `[odds] no market names (${MARKET_NAMES_PATH}): ${err.message}`);
        return new Map();
    }
}

const eventsOf = new WeakMap(); // cache entry of a match list -> Map(id -> matches.js listEvent), null for no list
/** A cached match list's matches of the sports read (SPORTS) by id - null when the site's answer is no list. */
function eventsById(entry) {
    if (!eventsOf.has(entry)) {
        let byId = new Map();
        try {
            for (const raw of listEvents(entryJson(entry))) {
                const e = listEvent(raw);
                if (e && isReadSport(e.sportId, config.SPORTS)) byId.set(e.id, e);
            }
        } catch {
            byId = null; // not JSON, or not a list (Status other than 1)
        }
        eventsOf.set(entry, byId);
    }
    return eventsOf.get(entry);
}

/**
 * Upcoming matches by id, from the site's pre-match lists merged as its pages merge them (one it answers with no list,
 * as it might football's while it offers no football, is left out) - null when they can't be had: then which matches
 * are upcoming is not known, and teams read "Team 1" / "Team 2".
 */
async function upcomingById(deadline) {
    try {
        const lists = (await prematchLists({ deadline })).map((answer) => eventsById(answer.entry)).filter(Boolean);
        if (!lists.length) throw new Error('the site answered no match list');
        return lists.length === 1 ? lists[0] : new Map(lists.flatMap((byId) => [...byId]));
    } catch (err) {
        logEvery(10 * 60_000, 'odds-upcoming', logWarn, `[odds] no upcoming lists for match names: ${err.message}`);
        return null;
    }
}

/** Live matches by id, from the site's live list - null when it can't be had. */
async function liveById(deadline) {
    try {
        const byId = eventsById((await postToSite(LIVE_LIST_PATH, {}, { deadline })).entry);
        if (!byId) throw new Error('the site answered no match list');
        return byId;
    } catch (err) {
        logEvery(10 * 60_000, 'odds-live', logWarn, `[odds] no live list for match names: ${err.message}`);
        return null;
    }
}

const matchView = (id, e) => ({
    id, sportId: e?.sportId ?? null, leagueId: e?.leagueId ?? null, league: e?.league ?? null, countryId: e?.countryId ?? null,
    home: e?.home ?? null, away: e?.away ?? null, kickoff: iso(e?.kickoffMs),
});

// GET /api/odds?ids=<id>,<id>,...&lines=main|all   -> the main markets of up to MAX_ODDS_MATCHES upcoming matches, as the
// site's match lists show them (POST /pc/AD028, BATCH matches a call): { updatedAt, matches: [{ id, sportId, leagueId,
// league, countryId, home, away, kickoff, markets }], missing } - `missing`: the ids the site has no prices for (not
// upcoming, or none yet), and - reading only some sports (SPORTS) - those that are no upcoming match of theirs, which the
// site is not asked for. A market: { id, name, lines: [{ line, main, selections: [{ id, typeId, name, price, open }] }] },
// only its main line unless lines=all. Prices are kept 30s (CACHE_RULES); &fresh=1 asks again.
app.get('/api/odds', async (req, res) => {
    if (!config.ODDS_ENABLED) return oddsOff(res);
    const raw = typeof req.query.ids === 'string' ? req.query.ids.split(',').map((v) => v.trim()).filter(Boolean) : [];
    const ids = [...new Set(raw.map((v) => intParam(v, { min: 1, max: Number.MAX_SAFE_INTEGER, fallback: NaN })))];
    const lines = linesParam(req.query.lines, 'main');
    if (!ids.length || ids.length > MAX_ODDS_MATCHES || ids.some(Number.isNaN) || !lines) {
        return res.status(400).json({ error: `ids must be 1-${MAX_ODDS_MATCHES} match ids, comma-separated (GET /api/matches lists them); lines main or all` });
    }
    const deadline = Date.now() + REQUEST_TIMEOUT_MS;
    try {
        const upcomingRead = upcomingById(deadline);
        // Without the lists (upstream trouble) which sport a match is can't be told: then every id is asked for.
        const asked = config.SPORTS === null ? ids : await upcomingRead.then((byId) => (byId ? ids.filter((id) => byId.has(id)) : ids));
        const [odds, names, upcoming] = await Promise.all([
            asked.length ? mainOdds(asked, { deadline, fresh: wantsFresh(req) }) : null, marketNames(deadline), upcomingRead,
        ]);
        const matches = [];
        const missing = [];
        for (const id of ids) {
            const prices = odds?.byEvent.get(id);
            if (!prices?.length) {
                missing.push(id);
                continue;
            }
            const e = upcoming?.get(id);
            matches.push({ ...matchView(id, e), markets: eventMarkets(prices, { marketNames: names, home: e?.home, away: e?.away, lines }) });
        }
        if (odds) sendCacheHeaders(res, odds);
        res.json({ updatedAt: iso(odds?.storedAt), matches, missing });
    } catch (err) {
        sendError(res, err);
    }
});

// GET /api/odds/<id>?lines=all|main&live=1|0   -> every market of one match: { updatedAt, live, match, markets }. An
// upcoming match is asked for by POST /pc/AD029, a live one by GET /lc/AD029/<id> (kept 5s); which one it is comes from
// the match lists (live=1 / live=0 says it instead). 404 when the site's lists, all of them read, have it as neither -
// reading only some sports (SPORTS), as neither of theirs: then the lists are read whatever live says.
app.get('/api/odds/:id', async (req, res) => {
    if (!config.ODDS_ENABLED) return oddsOff(res);
    const id = intParam(req.params.id, { min: 1, max: Number.MAX_SAFE_INTEGER, fallback: NaN });
    const lines = linesParam(req.query.lines, 'all');
    const live = req.query.live === undefined || req.query.live === '' ? null : flagParam(req.query.live);
    if (Number.isNaN(id) || !lines || (req.query.live !== undefined && req.query.live !== '' && live === null)) {
        return res.status(400).json({ error: 'the match id must be a whole number (GET /api/matches lists them); lines main or all; live 1 or 0' });
    }
    const deadline = Date.now() + REQUEST_TIMEOUT_MS;
    const fresh = wantsFresh(req);
    try {
        const names = marketNames(deadline);
        const bySport = config.SPORTS !== null; // which sport the match is comes from the lists
        const upcoming = live === true && !bySport ? null : await upcomingById(deadline);
        let match = upcoming?.get(id) ?? null;
        let isLive = live ?? (match ? match.state !== null && match.state !== EVENT_PREMATCH : null);
        if (isLive !== false || (bySport && !match)) { // live, started, or not in the pre-match list: the live list has it, or names it
            const current = await liveById(deadline);
            const liveMatch = current?.get(id) ?? null;
            if (liveMatch) {
                match = liveMatch;
                isLive = live ?? true;
            } else if (!match && upcoming && current) {
                return res.status(404).json({
                    error: `the site lists no upcoming or live match ${id}${bySport ? ` of ${SPORTS_READ} (SPORTS)` : ''} - GET /api/matches lists the upcoming ones`,
                });
            } else if (isLive === null) {
                isLive = false; // a list missing, so it might be in that one: ask as for an upcoming match
            }
        }
        const answer = isLive
            ? await getFromSite(`${LIVE_ALL_ODDS_PATH}/${id}`, { deadline, fresh })
            : await postToSite(ALL_ODDS_PATH, [id], { deadline, fresh });
        const prices = readPrices(answer.entry, isLive ? LIVE_ALL_ODDS_PATH : ALL_ODDS_PATH).get(id) ?? [];
        const markets = eventMarkets(prices, { marketNames: await names, home: match?.home, away: match?.away, lines });
        sendCacheHeaders(res, combined([answer]));
        res.json({ updatedAt: iso(answer.entry.storedAt), live: isLive, match: matchView(id, match), markets });
    } catch (err) {
        sendError(res, err);
    }
});

// ---------------------------------------------------------------------------
// Top feed (top.js; GET /api/top, GET /api/top/leagues): the upcoming matches of the site's best leagues, up to
// TOP_MATCHES, chosen again every TOP_REFRESH_MINUTES from its lists and names (through the cache, like /api/matches),
// and their main odds kept by a background keeper making at most TOP_ODDS_CALLS_PER_MIN price calls a minute, the most
// overdue matches first. Reads are answered from memory: ETags, gzip, and `since` for only what changed.
// ---------------------------------------------------------------------------

const TOP_ODDS = config.TOP_ENABLED && config.ODDS_ENABLED && config.TOP_ODDS_CALLS_PER_MIN > 0;
const TOP_WAIT_MS = 5_000; // how often to look again while no session page is up or upstream is held back
const TOP_SAVE_MS = 5 * 60_000; // TOP_FILE is written at most this often while the feed changes, and on shutdown
const TOP_STALE_MS = Math.max(15 * 60_000, 5 * config.TOP_REFRESH_MS); // no selection for this long: stale, and degraded
const TOP_RETRY_MS = 15_000; // a failed selection is tried again after this, doubling, up to TOP_REFRESH_MINUTES
const TOP_BACKOFF_MAX_MS = 10 * 60_000; // the longest wait of the odds keeper after failed calls in a row
const GZIP_MIN_BYTES = 1024;
const gzipAsync = promisify(zlib.gzip);
const jittered = (ms) => Math.round(ms * (0.8 + Math.random() * 0.4));
const topRun = { runs: 0, running: false, lastRunAt: 0, lastOkAt: 0, lastError: null, nextAt: 0, failuresInARow: 0, last: null };
const topOdds = {
    calls: 0, matches: 0, changed: 0, failures: 0, failuresInARow: 0, running: false, waiting: null, lastCallAt: 0, lastOkAt: 0, lastError: null, nextAt: 0,
};
const topSignals = { sportSequences: new Map(), popular: [] }; // what the site gave last: it stands in when the site gives none
const derivedOf = new WeakMap(); // cache entry -> what the top feed read from it (the sports' order, the popular leagues)
const derived = (entry, read) => {
    if (!derivedOf.has(entry)) derivedOf.set(entry, read(parseBody(entry)));
    return derivedOf.get(entry);
};
let topGzip = { version: -1, bodies: new Map() }; // full reads gzipped, by ETag, for the feed as it is now

/** No selection for TOP_STALE_MS, since the start or the last one: /health reports degraded. */
const topOverdue = (now = Date.now()) => config.TOP_ENABLED && now - (topRun.lastOkAt || startedAt) > TOP_STALE_MS;
/** What /api/top calls stale: no selection in this run yet (the feed empty, or the copy read back from TOP_FILE), or overdue. */
const topStale = (now = Date.now()) => config.TOP_ENABLED && (!topRun.lastOkAt || topOverdue(now));

/**
 * One selection (top.js): the site's upcoming matches kicking off within TOP_DAYS, their leagues ranked, the best
 * TOP_MATCHES of them into the feed. The match lists come through the cache; names, the sports' order and the popular
 * leagues stand in with what the site gave last when it gives none. Throws when there is no match list.
 */
async function refreshTop() {
    const deadline = Date.now() + REQUEST_TIMEOUT_MS;
    const names = siteNames(deadline); // never fails
    const sports = cachedApi(resolveApiUrl(SPORTS_LIST_PATH), { deadline }).then(({ entry }) => derived(entry, sequencesOf)).catch((err) => {
        logEvery(10 * 60_000, 'top-sports', logWarn, `[top] no order of sports from ${SPORTS_LIST_PATH}: ${err.message}`);
        return null;
    });
    const popular = postToSite(POPULAR_LEAGUES_PATH, POPULAR_LEAGUES_FORM, { deadline }).then(({ entry }) => derived(entry, popularLeaguesOf)).catch((err) => {
        logEvery(10 * 60_000, 'top-popular', logWarn, `[top] no popular leagues from ${POPULAR_LEAGUES_PATH}: ${err.message}`);
        return null;
    });
    const { merged, list } = await mergedPrematch({ deadline });
    const [known, sportSequences, popularIds] = await Promise.all([names, sports, popular]);
    if (sportSequences) topSignals.sportSequences = sportSequences;
    if (popularIds) topSignals.popular = popularIds;
    const now = Date.now();
    const events = upcomingEvents(merged).filter((e) => e.kickoffMs !== null && e.kickoffMs > now && e.kickoffMs <= now + config.TOP_DAYS_MS);
    const { ranked, excluded } = rankLeagues(events, {
        names: known, sportSequences: topSignals.sportSequences, countrySequences: known.countrySequences, popular: topSignals.popular,
    }, {
        pinned: config.TOP_LEAGUES, exclude: config.TOP_EXCLUDE_LEAGUES, sports: config.TOP_SPORTS,
        excludeSports: config.TOP_EXCLUDE_SPORTS, excludeEsports: config.TOP_EXCLUDE_ESPORTS,
        excludeSimulated: config.TOP_EXCLUDE_SIMULATED, excludeSpecial: config.TOP_EXCLUDE_SPECIAL, kept: top.leagueIds(),
    });
    const selection = selectTop(ranked, config.TOP_MATCHES);
    top.update({ ...selection, ranked, excluded, names: known, listAt: list.storedAt });
    return {
        upcoming: events.length, leagues: ranked.length + excluded.length, matches: top.entries.size, chosen: selection.chosen.size,
        listState: list.state, staleReason: list.staleReason,
    };
}

/** The selection: its first once a session page is up, then every TOP_REFRESH_MINUTES ±20% - sooner after a failure - one at a time. */
function startTopRefresher() {
    if (!config.TOP_ENABLED) return;
    const schedule = (ms) => {
        if (pool.shuttingDown) return;
        topRun.nextAt = Date.now() + ms;
        topTimer = setTimeout(tick, ms);
        topTimer.unref();
    };
    const tick = async () => {
        if (!hasLiveSession(primaryRoute()) || !backoff.check().open || network.down) return schedule(TOP_WAIT_MS);
        topRun.running = true;
        let ok = false;
        try {
            const r = await refreshTop();
            topRun.last = r;
            // Lists the cache stood in with (upstream unavailable) make a selection, but not a fresh one.
            ok = r.listState !== 'STALE';
            topRun.lastError = ok ? null : { at: Date.now(), message: `the site's lists came from the cache: ${r.staleReason}` };
            if (ok) {
                const first = !topRun.lastOkAt;
                topRun.lastOkAt = Date.now();
                const line = `[top] ${r.matches} matches of ${r.chosen} leagues in the feed (of ${r.upcoming} upcoming matches in ${r.leagues} leagues `
                    + `kicking off within ${config.TOP_DAYS_MS / 86_400_000} days)`;
                logEvery(first ? 0 : 30 * 60_000, 'top-selected', log, line); // the first of the run, then every 30 minutes
            }
        } catch (err) {
            topRun.lastError = { at: Date.now(), message: err.message };
            logEvery(10 * 60_000, 'top-refresh', logWarn, `[top] could not choose the matches: ${err.message}`);
        } finally {
            topRun.running = false;
            topRun.runs++;
            topRun.lastRunAt = Date.now();
        }
        topRun.failuresInARow = ok ? 0 : topRun.failuresInARow + 1;
        return schedule(ok ? jittered(config.TOP_REFRESH_MS) : Math.min(config.TOP_REFRESH_MS, TOP_RETRY_MS * 2 ** (topRun.failuresInARow - 1)));
    };
    loops.push({
        name: 'top refresher',
        order: 2,
        wake: (ms) => {
            if (topRun.running) return;
            topRun.failuresInARow = 0;
            clearTimeout(topTimer);
            schedule(ms);
        },
    });
    schedule(TOP_WAIT_MS);
}

/**
 * One price call for the feed: the main markets of the matches most overdue (top.js due), POSTed as the site's pages
 * POST them - not cached: the feed keeps what it needs of the answer, and the rest (100-200 KB a call) goes. Null when
 * no match is due.
 */
async function keepTopOdds() {
    const ids = top.due(Date.now(), BATCH);
    if (!ids.length) return null;
    const deadline = Date.now() + REQUEST_TIMEOUT_MS;
    const value = [...ids].sort((a, b) => a - b);
    const keys = await siteKeys(deadline);
    const request = { method: 'POST', form: formEncode(value), body: requestBody(value, keys), contentType: FORM_TYPE, credentials: 'include', keys };
    const url = resolveApiUrl(MAIN_ODDS_PATH);
    const t0 = Date.now();
    const entry = await untilDeadline(fetchApi(url, deadline, url.pathname, request), deadline);
    let byEvent;
    try {
        byEvent = oddsByEvent(parseBody(entry));
    } catch (err) {
        top.failed(ids); // the site answered, but not with prices: these matches wait apart, should one of them be the cause
        cacheDelete(resolveApiUrl(KEYS_PATH).href); // it may have failed to read the form: a new key, maybe
        throw new HttpError(502, `${err.message} - the site's answer to ${MAIN_ODDS_PATH}`);
    }
    const changed = top.setOdds(ids, byEvent, { marketNames: await marketNames(deadline), at: entry.storedAt });
    if (process.env.DEBUG_TOP) log(`[top] prices of ${ids.length} matches in ${Date.now() - t0}ms, ${changed} changed`);
    return { ids, changed };
}

/**
 * The odds keeper: a price call every 60/TOP_ODDS_CALLS_PER_MIN seconds (±20%) while matches are due, one at a time.
 * It makes way for the proxy's readers (calls waiting for the pacer), waits while no session page is up or upstream is
 * held back (403/429 backoff, the circuit open), and longer after failed calls in a row.
 */
function startTopOdds() {
    if (!TOP_ODDS) return;
    const everyMs = 60_000 / config.TOP_ODDS_CALLS_PER_MIN;
    const schedule = (ms, waiting) => {
        if (pool.shuttingDown) return;
        topOdds.waiting = waiting;
        topOdds.nextAt = Date.now() + ms;
        topOddsTimer = setTimeout(tick, ms);
        topOddsTimer.unref();
    };
    const tick = async () => {
        if (!hasLiveSession(primaryRoute())) return schedule(TOP_WAIT_MS, 'a session page');
        if (network.down) return schedule(TOP_WAIT_MS, 'the network');
        const gate = backoff.check();
        if (!gate.open) return schedule(Math.max(TOP_WAIT_MS, Math.min(gate.retryInMs, 60_000)), 'the 403/429 backoff');
        if (breaker.state === 'open' && Date.now() < breaker.openUntil) return schedule(Math.max(TOP_WAIT_MS, breaker.openUntil - Date.now()), 'the circuit');
        if (pacer.bucket.waiting > 0) return schedule(jittered(everyMs), "the proxy's readers");
        topOdds.running = true;
        try {
            const done = await keepTopOdds();
            if (!done) return schedule(jittered(everyMs), 'matches due');
            Object.assign(topOdds, { lastCallAt: Date.now(), lastOkAt: Date.now(), failuresInARow: 0, lastError: null });
            topOdds.calls++;
            topOdds.matches += done.ids.length;
            topOdds.changed += done.changed;
            return schedule(jittered(everyMs), null);
        } catch (err) {
            const e = toHttpError(err);
            topOdds.lastError = { at: Date.now(), message: e.message };
            // Held back (the backoff, the circuit, a full queue): no call went out, and none failed.
            if (e.gateClosed || e.status === 503) return schedule(TOP_WAIT_MS, 'upstream');
            topOdds.calls++;
            topOdds.failures++;
            topOdds.failuresInARow++;
            topOdds.lastCallAt = Date.now();
            logEvery(10 * 60_000, 'top-odds', logWarn, `[top] a price call failed (${topOdds.failuresInARow} in a row): ${e.message}`);
            return schedule(Math.min(everyMs * 2 ** topOdds.failuresInARow, TOP_BACKOFF_MAX_MS), 'after failed calls');
        } finally {
            topOdds.running = false;
        }
    };
    loops.push({
        name: 'odds keeper',
        order: 3,
        wake: (ms) => {
            if (topOdds.running) return;
            topOdds.failuresInARow = 0;
            clearTimeout(topOddsTimer);
            schedule(ms, topOdds.waiting);
        },
    });
    schedule(TOP_WAIT_MS, 'a session page');
}

/** TOP_FILE, at most every TOP_SAVE_MS (`force`: now) - when the feed changed. Never throws. */
function saveTop({ force = false } = {}) {
    if (!config.TOP_ENABLED || (!force && Date.now() - top.savedAt < TOP_SAVE_MS)) return;
    try {
        top.save();
    } catch (err) {
        logEvery(10 * 60_000, 'top-save', logError, `[top] could not save ${relative(config.TOP_FILE)}: ${err.message}`);
    }
}

/** JSON text, gzipped when the reader takes gzip and it is worth it; a full read's gzip is kept until the feed changes. */
async function sendJsonText(req, res, text, { etag, keep = false }) {
    res.type('application/json');
    res.vary('Accept-Encoding');
    res.set('ETag', etag);
    if (text.length < GZIP_MIN_BYTES || !/\bgzip\b/i.test(req.get('accept-encoding') || '')) return res.send(text);
    if (topGzip.version !== top.version) topGzip = { version: top.version, bodies: new Map() };
    let body = keep ? topGzip.bodies.get(etag) : null;
    if (!body) {
        body = await gzipAsync(text);
        if (keep && topGzip.bodies.size < 16) topGzip.bodies.set(etag, body);
    }
    res.set('Content-Encoding', 'gzip');
    return res.send(body);
}

const topOff = (res) => res.status(404).json({ error: 'the top feed is off (TOP_ENABLED=off)' });

// GET /api/top?sport=<id>&league=<id>&country=<id>&odds=0|1&order=rank|kickoff&limit=&offset=   -> the top feed (top.js):
// { updatedAt, stale, next, reset, total, offset, more, removed, matches }, the matches in league rank order (or
// by kickoff), each { id, sportId, sport, leagueId, league, countryId, country, homeId, home, awayId, away, kickoff,
// oddsAt, markets } - the main markets, main line only, as GET /api/odds gives them (null: not asked for yet; []: the
// site has none); oddsAt: when the site last confirmed them. odds=0 leaves them out.
// &since=<next of the previous answer>: only what changed since, in the order it changed - matches whose details or
// prices changed, and the ids of the ones that left (`removed`: kicked off, or not chosen any more); `reset: true` means
// start over: the answer then holds every match. Answered from memory, without an upstream call: an ETag (If-None-Match
// -> 304 while nothing changed), gzip for readers that take it.
app.get('/api/top', async (req, res) => {
    if (!config.TOP_ENABLED) return topOff(res);
    const [sportId, leagueId, countryId] = ['sport', 'league', 'country']
        .map((name) => intParam(req.query[name], { min: 1, max: Number.MAX_SAFE_INTEGER, fallback: null }));
    const since = intParam(req.query.since, { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: null });
    const limit = intParam(req.query.limit, { min: 1, max: MAX_MATCHES, fallback: Infinity });
    const offset = intParam(req.query.offset, { min: 0, max: 1_000_000, fallback: 0 });
    const odds = req.query.odds === undefined || req.query.odds === '' ? TOP_ODDS : flagParam(req.query.odds);
    const order = req.query.order === undefined || req.query.order === '' ? 'rank' : ['rank', 'kickoff'].includes(req.query.order) ? req.query.order : null;
    if ([sportId, leagueId, countryId, since, limit, offset].some(Number.isNaN) || odds === null || order === null || (since !== null && offset > 0)) {
        return res.status(400).json({
            error: `sport, league and country must be ids (football: 6046), since a whole number (next of the previous answer), limit 1-${MAX_MATCHES}, `
                + 'offset 0 or more (not with since), odds 1 or 0, order rank or kickoff',
        });
    }
    if (sportNotRead(res, sportId)) return;
    if (odds && !TOP_ODDS) return res.status(404).json({ error: 'the top feed keeps no odds (ODDS_ENABLED=off or TOP_ODDS_CALLS_PER_MIN=0): ask with odds=0' });
    top.expire();
    const stale = topStale();
    // epoch: this run's - versions start over with each run, and an ETag from before a restart must not match.
    const etag = `W/"top-${top.epoch}.${top.version}-${stale ? 1 : 0}-${createHash('sha1').update(req.originalUrl).digest('base64url').slice(0, 12)}"`;
    res.set('ETag', etag);
    if (req.fresh) return res.status(304).end(); // If-None-Match: nothing changed since that read
    try {
        const page = top.read({ since, sportId, leagueId, countryId, odds, order, limit, offset });
        const head = {
            updatedAt: iso(top.updatedAt), stale, next: page.next, reset: page.reset, total: page.total,
            offset: page.offset, more: page.more, removed: page.removed,
        };
        const full = since === null && sportId === null && leagueId === null && countryId === null && offset === 0 && limit === Infinity;
        await sendJsonText(req, res, `${JSON.stringify(head).slice(0, -1)},"matches":${page.json}}`, { etag, keep: full });
    } catch (err) {
        sendError(res, err);
    }
});

// GET /api/top/leagues?all=1   -> how the top feed ranked the leagues (top.js): { updatedAt, listsAt, stale, maxMatches, matches,
// weights, total, leagues: [{ rank, id, name, sportId, sport, countryId, country, tier, reason, score, parts, sequences,
// depth, bets, matches, selected, complete, nextKickoff }] } - the leagues in the feed, best first. all=1 adds the
// leagues that did not fit, then the ones the settings leave out (rank null, excludedBy: TOP_EXCLUDE_LEAGUES,
// TOP_EXCLUDE_SPORTS, TOP_EXCLUDE_SPORTS=esports or TOP_SPORTS).
app.get('/api/top/leagues', (req, res) => {
    if (!config.TOP_ENABLED) return topOff(res);
    const all = flagParam(req.query.all);
    if (all === null) return res.status(400).json({ error: 'all must be 1 or 0' });
    top.expire();
    const leagues = all ? [...top.leagues, ...top.excluded] : top.leagues.filter((l) => l.selected > 0);
    res.json({
        updatedAt: iso(top.selectedAt), listsAt: iso(top.listAt), stale: topStale(), maxMatches: config.TOP_MATCHES, matches: top.entries.size, weights: WEIGHTS,
        total: leagues.length, leagues,
    });
});

// Legacy: GET /fetch?url=https://www.meribets.com/sport/digitain  ->  { status, url, bodySnippet }. Only URLs on TARGET_ORIGIN.
app.get('/fetch', async (req, res) => {
    const targetUrl = req.query.url;
    if (!targetUrl || typeof targetUrl !== 'string') return res.status(400).json({ error: 'Missing ?url= parameter' });
    let parsed;
    try {
        parsed = new URL(targetUrl);
        if (!/^https?:$/.test(parsed.protocol)) throw new Error('bad protocol');
    } catch {
        return res.status(400).json({ error: 'url must be an absolute http(s) URL' });
    }
    if (parsed.origin !== TARGET_ORIGIN) return res.status(400).json({ error: `url must be on ${TARGET_ORIGIN} (TARGET_ORIGIN)` });

    try {
        const { route, via } = chooseRoute();
        const deadline = Date.now() + REQUEST_TIMEOUT_MS;
        const result = await withPage(async (page, remainingMs) => {
            await pacer.pace({ maxWaitMs: Math.max(0, remainingMs - 1000) }).catch((err) => {
                throw err instanceof PacingQueueFull ? new HttpError(503, err.message, {}, retryAfter(err.waitMs)) : err;
            });
            const response = await page.goto(parsed.href, { waitUntil: 'domcontentloaded', timeout: Math.max(1000, deadline - Date.now()) });
            await settle(page, Math.min(SETTLE_MS, deadline - Date.now() - 1000));
            const status = response ? response.status() : 0;
            const html = await page.content();
            return { status, url: targetUrl, bodySnippet: html.substring(0, 3000) };
        }, deadline, route);
        if (PROXY_MODE !== 'direct') res.set('X-Proxy', via);
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
});

// Last resort for anything a route didn't handle itself: JSON instead of an HTML stack trace.
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    logError('[http] unhandled route error:', err.stack || err.message);
    if (!res.headersSent) res.status(500).json({ error: 'internal error' });
});

// ---------------------------------------------------------------------------
// Startup / shutdown
// ---------------------------------------------------------------------------

async function warmProxies(skip) {
    for (const entry of proxyPool.entries) {
        const route = routeFor(entry);
        if (route === skip || proxyPool.isBenched(entry)) continue;
        await getSession(route).catch(() => {}); // failures count toward benching
    }
}

// Express 5 passes listen errors (e.g. EADDRINUSE) to this callback instead of throwing.
server = app.listen(PORT, HOST, async (err) => {
    if (err) {
        logError('=== SERVER ERROR ===', err.message, '| Code:', err.code);
        if (err.code === 'EADDRINUSE') logError(`Port ${PORT} is taken - stop the other process or set PORT=...`);
        return shutdown('listen-error', 1);
    }
    log(`PROXY READY on http://${HOST}:${PORT}${SUPERVISED ? ' (supervised by start.js)' : ''}`);
    log(`[target] sessions load ${TARGET_HOME_URL}; /api/fetch calls ${TARGET_API_BASE} + ?endpoint=`);
    log('  GET /api/fetch?endpoint=/api/...   (&fresh=1 skips the cache)');
    log("  GET /api/ws/messages?since=0   (what the session page's WebSockets receive)");
    if (config.MATCHES_ENABLED) log(`  GET /api/matches?sport=6046${config.ODDS_ENABLED ? '&odds=1' : ''}   (upcoming matches${config.ODDS_ENABLED ? ', with their main odds' : ''})`);
    if (config.MATCHES_ENABLED) log('  GET /api/leagues?sport=6046   (leagues with upcoming matches; &all=1 every league the site knows)');
    if (config.ODDS_ENABLED) log('  GET /api/odds?ids=<id>,<id>   /api/odds/<id>   (main odds of matches, every market of one)');
    if (config.RESULTS_ENABLED) log('  GET /api/results?since=0   (finished matches)');
    if (config.TOP_ENABLED) log(`  GET /api/top   /api/top/leagues   (the best leagues' upcoming matches${TOP_ODDS ? ', with their main odds' : ''}, and how they were ranked)`);
    log('  GET /health   /health/proxies   /session/status   /metrics   /api/observed');
    log(`  GET /fetch?url=${TARGET_HOME_URL}   (legacy, only URLs on ${TARGET_ORIGIN})`);
    for (const warning of config.warnings) logWarn(`[config] ${warning}`);
    if (config.MATCHES_ENABLED || config.ODDS_ENABLED || config.RESULTS_ENABLED || config.TOP_ENABLED) {
        const lists = `the site's list${MATCH_LISTS.length > 1 ? 's' : ''} ${MATCH_LISTS.join(', ')}`;
        log(config.SPORTS === null ? `[sports] every sport (SPORTS=all): ${lists}`
            : `[sports] ${SPORTS_READ} only (SPORTS=${config.SPORTS.join(',')}): ${lists}${MATCH_LISTS.length === 1 && config.SPORTS.includes(FOOTBALL)
                ? " - the other sports' list is never asked for" : ''}; matches of other sports are dropped from the live list, and no answer has one`);
    }
    const seconds = (ms) => (ms >= 3_600_000 ? `${ms / 3_600_000}h` : ms >= 60_000 ? `${ms / 60_000}min` : `${ms / 1000}s`);
    if (CACHE_RULES.length) log(`[cache] cached by rule: ${CACHE_RULES.map((r) => `${r.prefix}* for ${seconds(r.ttlMs)}`).join(', ')}`);
    else log('[cache] no rule for the sports endpoint yet - set CACHE_SPORTS_PREFIX once node scripts/discover.js has found it');
    const [jitterLo, jitterHi] = config.REQUEST_JITTER_MS;
    log(`[pacing] ${jitterLo}-${jitterHi}ms jitter and at least ${config.REQUEST_MIN_INTERVAL_MS}ms between upstream calls; `
        + `403/429 backoff ${config.BLOCK_BACKOFF_STEPS_MS.map((ms) => `${ms / 1000}s`).join(' -> ')} -> pause ${config.BLOCK_PAUSE_MS / 60_000} min`);
    if (cookiesOnDisk) log(`[cookies] read ${relative(cookiesOnDisk.file)} (${cookiesOnDisk.routes.join(', ') || 'empty'})`);
    log(config.NETWORK_CHECK_MS
        ? `[network] ${network.host}:${network.port} checked every ${seconds(config.NETWORK_CHECK_MS)} (NETWORK_CHECK_SEC): while the site cannot be reached, `
            + 'background calls and session rebuilds wait, and everything picks up again the moment it can be'
        : '[network] NETWORK_CHECK_SEC=0: no network check - after an outage, sessions and background calls come back on their own retries only');
    if (config.WS_REOPEN_MS) {
        log(`[session] a session page whose WebSocket closed and that has none open ${seconds(config.WS_REOPEN_MS)} later is rebuilt then (WS_REOPEN_SEC)`
            + `${config.WS_STALE_MS ? `, one whose sockets bring nothing for ${seconds(config.WS_STALE_MS)} too (WS_STALE_SEC)` : ''}`);
    }
    if (config.FEED_ENABLED) {
        log(`[feed] every match of sport${config.FEED_SPORTS.length > 1 ? 's' : ''} ${config.FEED_SPORTS.join(', ')} for the next `
            + `${config.FEED_DAYS} days (markets ${config.FEED_MARKETS.join(', ')}), a new snapshot every ${config.FEED_REFRESH_MS / 1000}s, `
            + "once the session page's socket speaks the site's protocol");
        if (config.TARGET_THEN_PATHS.length) {
            logWarn('[feed] TARGET_THEN_PATHS repeats part of what the feed brings, and the today page answers with the feed\'s own '
                + 'action (subscribeToSports): readers that keep one list per action see its smaller list until the next snapshot - remove them');
        }
        if (SESSION_MAX_AGE_MS < 30 * 60_000) {
            logWarn(`[feed] SESSION_MAX_AGE_MIN=${SESSION_MAX_AGE_MS / 60_000}: the feed renews prices every ${config.FEED_REFRESH_MS / 1000}s, `
                + 'so session pages need not be rebuilt this often - each rebuild loads the page again and makes readers start over (default 60)');
        }
    } else {
        log('[feed] off (FEED_SPORTS=off): only what the session page asks for itself is recorded');
    }
    const listed = (items) => (items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}` : items.join(''));
    if (config.RESULTS_ENABLED) {
        log(`[results] finished matches from the session page's socket, kept ${config.RESULTS_KEEP_MS / 3_600_000}h in `
            + `${relative(config.RESULTS_FILE)}${resultsOnDisk ? ` (${resultsOnDisk.results} read back, ${resultsOnDisk.live} live matches tracked${
                resultsOnDisk.file === config.RESULTS_FILE ? '' : `, from ${relative(resultsOnDisk.file)}`})` : ''}: GET /api/results?since=0`);
        const noResults = listed([config.TOP_EXCLUDE_SPECIAL ? "the site's copies of leagues for special markets (their score counts corners or cards)" : null,
            config.TOP_EXCLUDE_SIMULATED ? 'simulated leagues' : null, config.TOP_EXCLUDE_ESPORTS ? 'e-sports' : null].filter(Boolean));
        if (noResults) log(`[results] no result is given for ${noResults}: no real matches (TOP_EXCLUDE_LEAGUES, TOP_EXCLUDE_SPORTS)`);
        if (config.RESULTS_LIVE_MS) {
            log(`[results] the live list is read every ${config.RESULTS_LIVE_MS / 1000} s (RESULTS_LIVE_SECONDS)${config.RESULTS_INFER_MS === null
                ? ' to track the live matches; a match that leaves it is not taken for finished (RESULTS_INFER_MINUTES=off)'
                : `: a live match that leaves it, ${config.RESULTS_INFER_MS / 60_000} min or more after its kickoff, is a result marked inferred `
                    + '(RESULTS_INFER_MINUTES), which the socket\'s message replaces if it comes - unless the socket covers that match and has '
                    + 'listened since it was last live: then the socket\'s message is waited for (up to 90 min), not guessed; and while the '
                    + `socket is down, it is waited for ${duration(results.gapWaitMs)} to come back`}`);
        } else {
            logWarn('[results] RESULTS_LIVE_SECONDS=0: the live list is read only every RESULTS_REFRESH_MINUTES, so matches that end while the socket is down are found late');
        }
        log(config.RESULTS_REFRESH_MS
            ? `[results] the site's match and name lists are read every ${config.RESULTS_REFRESH_MS / 60_000} min (RESULTS_REFRESH_MINUTES), so that results get their names`
            : '[results] RESULTS_REFRESH_MINUTES=0: results get the names of the lists the session pages and /api/matches load, only');
    }
    if (config.TOP_ENABLED) {
        const topLeftOut = listed([config.TOP_EXCLUDE_ESPORTS ? 'e-sports' : null, config.TOP_EXCLUDE_SPORTS.length ? `sports ${config.TOP_EXCLUDE_SPORTS.join(', ')}` : null]
            .filter(Boolean));
        const leaguesLeftOut = listed([config.TOP_EXCLUDE_SIMULATED ? 'simulated leagues' : null,
            config.TOP_EXCLUDE_SPECIAL ? "the site's copies of leagues for special markets" : null,
            config.TOP_EXCLUDE_LEAGUES.length ? `leagues ${config.TOP_EXCLUDE_LEAGUES.join(', ')}` : null].filter(Boolean));
        const leftOut = [topLeftOut && `${topLeftOut} (TOP_EXCLUDE_SPORTS)`, leaguesLeftOut && `${leaguesLeftOut} (TOP_EXCLUDE_LEAGUES)`].filter(Boolean).join(', ');
        log(`[top] up to ${config.TOP_MATCHES} matches of the best leagues, kicking off within ${config.TOP_DAYS_MS / 86_400_000} days, chosen again every `
            + `${config.TOP_REFRESH_MS / 60_000} min (TOP_REFRESH_MINUTES)${config.TOP_LEAGUES.length ? `, leagues ${config.TOP_LEAGUES.join(', ')} first` : ''}`
            + `${leftOut ? `, leaving out ${leftOut}` : ''}; `
            + `kept in ${relative(config.TOP_FILE)}${topOnDisk ? ` (${topOnDisk.matches} matches read back, saved ${topOnDisk.savedAt})` : ''}`);
        log(TOP_ODDS
            ? `[top] their main odds: at most ${config.TOP_ODDS_CALLS_PER_MIN} price calls a minute (TOP_ODDS_CALLS_PER_MIN), ten matches a call, `
                + `each match again after ${[2, 5, 15, 30, 60].map((min) => min * config.TOP_ODDS_AGE_SCALE).join('/')} min (an hour / 6 hours / a day / 3 days / later before kickoff)`
            : `[top] without odds (${config.ODDS_ENABLED ? 'TOP_ODDS_CALLS_PER_MIN=0' : 'ODDS_ENABLED=off'})`);
    }
    network.start();
    orphanSweep = killOrphanedChrome(); // must finish before our own Chrome starts, or it would match it
    await orphanSweep;
    const first = primaryRoute();
    getSession(first).catch((e) => logError('[startup] first session failed - the watchdog keeps retrying:', e.message));
    if (PROXY_MODE !== 'direct' && config.PROXY_WARM_ON_START) warmProxies(first);
    startWatchdog();
    startFeed();
    startResultsRefresher();
    startLivePoller();
    startTopRefresher();
    startTopOdds();
    cookieTimer = setInterval(() => saveCookies('periodic save').catch(() => {}), config.COOKIE_SAVE_INTERVAL_MS);
    cookieTimer.unref();
    if (config.RESULTS_ENABLED) {
        resultsTimer = setInterval(saveResults, RESULTS_SAVE_MS);
        resultsTimer.unref();
    }
    if (config.TOP_ENABLED) {
        topSaveTimer = setInterval(saveTop, 60_000);
        topSaveTimer.unref();
    }
});

function saveResults() {
    try {
        results.save();
    } catch (err) {
        logEvery(10 * 60_000, 'results-save', logError, `[results] could not save ${relative(config.RESULTS_FILE)}: ${err.message}`);
    }
}

async function shutdown(reason, code = 0) {
    if (pool.shuttingDown) return;
    pool.shuttingDown = true;
    log(`[${reason}] shutting down`);
    network.stop();
    clearTimeout(watchdogTimer);
    clearTimeout(feedTimer);
    clearTimeout(refreshTimer);
    clearTimeout(liveTimer);
    clearTimeout(resultsSoonTimer);
    clearTimeout(topTimer);
    clearTimeout(topOddsTimer);
    clearInterval(cookieTimer);
    clearInterval(resultsTimer);
    clearInterval(topSaveTimer);
    if (config.RESULTS_ENABLED) saveResults();
    saveTop({ force: true });
    server?.close();
    if (pool.everWarm) {
        await withTimeout(saveCookies('shutdown'), 5_000, 'timed out').catch((e) => logError('[cookies] save on shutdown failed:', e.message));
    }
    await Promise.race([Promise.allSettled([...pool.browsers].map(closeBrowser)), sleep(15_000)]);
    process.exit(code);
}
