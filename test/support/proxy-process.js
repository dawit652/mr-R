// Starts proxy.js (or start.js) as a child process for `node test.js --mock`, with a clean environment - and ends the
// Chrome it starts along with it.
//
// kill() is a hard kill (SIGKILL): the crash scenarios need one - no shutdown, no last save. But Puppeteer starts Chrome
// in a process group of its own, so on Linux and macOS a Chrome outlives the proxy killed that way, with its zygotes, GPU
// process, renderers and crash handlers (145 processes after one full mock run, 13 Dec 2026), and so does the profile
// folder Puppeteer made for it (puppeteer_dev_chrome_profile-* in the temp folder), which only a clean close removes. So
// kill() also ends that Chrome: the browser process proxy.js marks with its port (INSTANCE_MARKER there) and its process
// group - its crash handlers then exit by themselves - and removes its profile folder. killAll() does it for every
// instance still running: test.js calls it when a run ends, fails or is interrupted. (On Windows taskkill /T ends the
// whole tree, Chrome included.)
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const live = new Set(); // instances started and neither killed nor stopped yet
const PROFILE_PREFIX = 'puppeteer_dev_chrome_profile-';

/** The mark proxy.js puts on its Chrome's command line (INSTANCE_MARKER there): one per port. */
export const chromeMarker = (port) => `--mr-hulu1-proxy=port${String(port).padStart(5, '0')}`;

/** Every process as ps lists it: [{ pid, pgid, args }]; none on Windows. */
function processes() {
    if (process.platform === 'win32') return [];
    try {
        return execFileSync('ps', ['-eo', 'pid=,pgid=,args='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
            .split('\n')
            .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
            .filter(Boolean)
            .map(([, pid, pgid, args]) => ({ pid: Number(pid), pgid: Number(pgid), args }));
    } catch {
        return [];
    }
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The Chrome browser processes of instances on `ports` (one or a list): Puppeteer's Chrome, with the mark of one. */
export function chromeOf(ports, all = processes()) {
    const marks = [ports].flat().map(chromeMarker);
    return all.filter((p) => p.pid !== process.pid && p.args.includes('--user-data-dir=') && marks.some((mark) => p.args.includes(mark)));
}

/** The profile folders Puppeteer made in the temp folder that exist now. */
export function chromeProfiles() {
    try {
        return fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(PROFILE_PREFIX)).map((name) => path.join(os.tmpdir(), name));
    } catch {
        return [];
    }
}

/**
 * The pids of Chrome's crash handlers (chrome_crashpad_handler) running now. Nothing on their command line says whose
 * they are, and they exit by themselves within seconds of their Chrome: a run waits for the ones that came during it.
 */
export function crashHandlers() {
    return processes().filter((p) => p.args.includes('chrome_crashpad_handler')).map((p) => p.pid);
}

/** The profile folders made since `before` (a Set of chromeProfiles() then) that no running Chrome uses: left behind. */
export function profilesLeft(before) {
    const all = processes();
    return chromeProfiles().filter((dir) => !before.has(dir) && !all.some((p) => p.args.includes(`--user-data-dir=${dir}`)));
}

/**
 * Ends the Chrome of instances on `ports` - each browser process with its process group, which takes its helpers along -
 * and removes the profile folders Puppeteer made for them. Returns how many browsers it ended. Never for a port an
 * instance still runs on: its Chrome would go too.
 */
export function killChrome(ports) {
    const all = processes();
    const browsers = chromeOf(ports, all);
    if (!browsers.length) return 0;
    const own = all.find((p) => p.pid === process.pid)?.pgid;
    // Puppeteer's Chrome leads a process group of its own; never this process's (a Chrome not started apart)
    const groups = new Set(browsers.filter((p) => p.pgid === p.pid && p.pgid !== own).map((p) => p.pgid));
    for (const p of browsers) {
        try { process.kill(groups.has(p.pgid) ? -p.pgid : p.pid, 'SIGKILL'); } catch { /* already gone */ }
    }
    const pids = new Set(browsers.map((p) => p.pid));
    const running = () => processes().some((p) => (pids.has(p.pid) || groups.has(p.pgid)) && !p.args.includes('<defunct>'));
    for (let waited = 0; waited < 5000 && running(); waited += 50) sleepSync(50);
    for (const p of browsers) {
        const dir = /--user-data-dir=(\S+)/.exec(p.args)?.[1];
        if (dir && path.dirname(dir) === os.tmpdir() && path.basename(dir).startsWith(PROFILE_PREFIX)) {
            try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* reported by the run's check */ }
        }
    }
    return browsers.length;
}

/** Kills every instance still running, and so their Chrome (test.js: when a run ends, fails or is interrupted). */
export function killAll() {
    for (const instance of [...live]) instance.kill();
}

// Settings from the developer's shell or proxy.env must not leak into test instances. WARMUP_URL / API_ORIGIN
// are earlier names: the proxy refuses to start while they're set.
const SETTINGS = [
    'PORT', 'HOST', 'PROXY_TOKEN', 'TARGET_ORIGIN', 'TARGET_HOME_PATH', 'TARGET_API_BASE', 'WARMUP_URL', 'API_ORIGIN',
    'TARGET_THEN_PATHS', 'TARGET_THEN_WAIT_SEC', 'PAGE_VIEWPORT',
    'FEED_SPORTS', 'FEED_MARKETS', 'FEED_DAYS', 'FEED_REFRESH_SEC', 'FEED_TIMEOUT_SEC', 'FEED_STALE_MIN', 'FEED_SOCKET_URL',
    'RESULTS_ENABLED', 'RESULTS_KEEP_HOURS', 'RESULTS_FILE', 'RESULTS_REFRESH_MINUTES', 'RESULTS_LIVE_SECONDS', 'RESULTS_INFER_MINUTES', 'SPORTS', 'MATCHES_ENABLED', 'ODDS_ENABLED',
    'TOP_ENABLED', 'TOP_MATCHES', 'TOP_DAYS', 'TOP_LEAGUES', 'TOP_EXCLUDE_LEAGUES', 'TOP_SPORTS', 'TOP_EXCLUDE_SPORTS', 'TOP_REFRESH_MINUTES',
    'TOP_ODDS_CALLS_PER_MIN', 'TOP_ODDS_AGE_SCALE', 'TOP_FILE',
    'CHROME_EXTRA_ARGS', 'TIMEOUT_MS', 'MAX_PAGES', 'MAX_QUEUE',
    'REQUEST_JITTER_MS', 'REQUEST_MIN_INTERVAL_MS', 'BREAKER_THRESHOLD', 'BREAKER_OPEN_MS', 'BLOCK_BACKOFF_STEPS_MS',
    'BLOCK_PAUSE_MS', 'BLOCK_RESET_AFTER_OK', 'PAUSE_STALE_MAX_MIN', 'BLOCK_WARN_PCT', 'BLOCK_WARN_WINDOW_MIN',
    'BLOCK_WARN_MIN_SAMPLES', 'PROXY_MODE', 'PROXY_FILE', 'PROXY_BENCH_MINUTES', 'PROXY_FAIL_THRESHOLD',
    'PROXY_WARM_ON_START', 'SESSION_MAX_AGE_MIN', 'BROWSER_MAX_AGE_H', 'WATCHDOG_INTERVAL_MS', 'PROBE_TIMEOUT_MS',
    'CACHE_MAX_MB', 'CACHE_TTL_SCALE', 'CACHE_SPORTS_PREFIX', 'CACHE_SPORTS_TTL_MS', 'CACHE_SPORTS_STALE_MS', 'WS_BUFFER_MB', 'WS_STALE_SEC',
    'WS_REOPEN_SEC', 'NETWORK_CHECK_SEC',
    'STATE_DIR', 'COOKIES_FILE', 'COOKIE_SAVE_INTERVAL_MIN', 'LOG_DIR',
    'UPSTREAM_RPS', 'UPSTREAM_BURST', 'PROXY_ENV_FILE', 'SUPERVISOR_CHECK_MS', 'SUPERVISOR_GRACE_MS',
];

// The shell's own proxy (http_proxy, HTTPS_PROXY, ALL_PROXY, NO_PROXY in any case) neither: Chrome on Linux follows it,
// and test instances only talk to the mock servers on this machine. Chrome sends a ws:// socket through the HTTPS
// proxy, so where only https_proxy is set (a sandbox's egress proxy, say) the page loads directly but its socket goes
// to that proxy, which refuses meribets.test with 403 - read as the site refusing, and every route backs off.
const SHELL_PROXY = /^(https?|all|no)_proxy$/i;

/** process.env without those settings, plus `extra`. */
export const cleanEnv = (extra = {}) => ({
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !SETTINGS.includes(key) && !SHELL_PROXY.test(key))),
    ...extra,
});

export function killTree(pid) {
    if (!pid) return;
    try {
        if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
        else process.kill(pid, 'SIGKILL');
    } catch { /* already gone */ }
}

/** ipc: true lets stop() shut it down gracefully (what start.js does). */
export function startProcess({ root, script = 'proxy.js', port, env = {}, logFile, ipc = false }) {
    const fd = fs.openSync(logFile, 'a');
    const child = spawn(process.execPath, [path.join(root, script)], {
        cwd: root,
        env: cleanEnv({ PROXY_ENV_FILE: path.join(path.dirname(logFile), 'no-such.env'), PORT: String(port), ...env }),
        stdio: ipc ? ['ignore', fd, fd, 'ipc'] : ['ignore', fd, fd],
    });
    const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
    // Its Chrome is ended by its port - unless another instance runs on that port by then (one that exited by itself
    // can be followed by the next on its port, before the harness kills it).
    const endChrome = () => { if (![...live].some((other) => other.port === port)) killChrome(port); };
    const instance = {
        url: `http://127.0.0.1:${port}`,
        port,
        pid: child.pid,
        exited,
        log: () => fs.readFileSync(logFile, 'utf8'),
        stop: async () => {
            if (child.connected) child.send({ cmd: 'shutdown' });
            const code = await exited;
            if (live.delete(instance)) endChrome(); // a clean shutdown closes it: normally nothing is left
            return code;
        },
        kill: () => {
            if (!live.delete(instance)) return; // killed or stopped already
            killTree(child.pid);
            endChrome();
        },
    };
    live.add(instance);
    return instance;
}
