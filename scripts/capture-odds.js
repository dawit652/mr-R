// Records what serving meribets' odds needs, from one visit of its sportsbook in Chrome. Run it where meribets answers
// (it refuses some regions) - next to a running proxy or not:
//
//   node scripts/capture-odds.js          about 2 minutes, headless
//   node scripts/capture-odds.js --show   in a visible Chrome window
//
// meribets asks for prices by POST with encrypted bodies (/pc/AD028 main prices, /pc/AD029 all of a match's markets,
// /lc/... the same for live matches; key and IV from /dc/font/circlesvg - deploy/README.md), so the proxy cannot ask for
// them until that request is understood. This loads the pre-match page, scrolls it, opens a match's markets, moves on to
// the live page by its link and opens a live match's markets, and records - sending nothing of its own:
//   - every call to the API host: request headers (cookies and tokens masked) and body, and its answer - whole for the
//     price and key calls, shortened for the others
//   - what the page passes to Web Crypto (importKey, encrypt, decrypt) and to a global CryptoJS, if it uses either
//   - the site's scripts that name the key or price calls, whole, and the code around AES in the others
//   - the socket's messages: how many of each kind, a few examples, and every request the page sent on it
// into captures/odds-<time>/ (capture.json, summary.txt, scripts/). Nothing leaves this machine: the summary says how to
// pass the folder on. Saved cookies of the proxy are used as discover.js does, and none are written.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import puppeteer from 'puppeteer';
import { config, ROOT } from '../config/env.js';
import { CookieStore, isExpired } from '../persist.js';
import { cookieForHosts, targetHosts } from '../target.js';

const { TARGET_HOME_URL, TARGET_API_BASE, TARGET_THEN_PATHS, CHROME_PATH, CHROME_EXTRA_ARGS, REQUEST_TIMEOUT_MS } = config;

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
    console.log('usage: node scripts/capture-odds.js [--show]');
    process.exit(0);
}
const SHOW = args.includes('--show');

const API_ORIGIN = new URL(TARGET_API_BASE).origin;
const KEY_CALL = /\/(?:pc|lc)\/AD02[89]\b|\/dc\//i;     // the price and key calls: request and answer kept whole
const SCRIPT_MARKERS = ['circlesvg', 'AD028', 'AD029'];  // a script naming one of these is kept whole
const CODE_MARKERS = ['AES', 'CBC', 'Pkcs7', 'importKey', 'enc.Utf8', 'enc.Base64', 'enc.Hex', '.encrypt('];
const WHOLE_MAX = 4 * 1024 * 1024;   // longest body kept whole
const SHORT_MAX = 2_000;             // the start kept of other answers
const WHOLE_PER_PATH = 4;            // calls per path whose bodies are kept; later ones keep their sizes
const MAX_CONTEXTS = 120;
// As proxy.js's SENSITIVE_HEADER, and Set-Cookie
const SENSITIVE_HEADER = /^(cookie|set-cookie|authorization|x-.*token.*|x-.*auth.*)$/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;
const isChallengeTitle = (title) => /just a moment|attention required|checking your browser/i.test(title || ''); // as proxy.js
const settle = (page) => page.waitForNetworkIdle({ idleTime: 500, concurrency: 2, timeout: 10_000 }).catch(() => {});
const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}... (${text.length} characters in all)` : text);

const kindOf = (v) => (Array.isArray(v) ? `array(${v.length})` : v === null ? 'null' : typeof v === 'object' ? `object(${Object.keys(v).length})` : typeof v);
/** Shape of a JSON value, one level deep (as discover.js). */
function shapeOf(json) {
    const keys = (entries, show) => entries.slice(0, 12).map(show).join(', ') + (entries.length > 12 ? `, +${entries.length - 12} more` : '');
    if (Array.isArray(json)) {
        const item = json.find((x) => x && typeof x === 'object' && !Array.isArray(x));
        return `array(${json.length})${item ? ` of { ${keys(Object.keys(item), (k) => k)} }` : ''}`;
    }
    if (json && typeof json === 'object') return `object { ${keys(Object.entries(json), ([k, v]) => `${k}: ${kindOf(v)}`)} }`;
    return kindOf(json);
}

// Query values that may be credentials: by name, or by length (a token's, a signature's) - in socket and call addresses.
const SENSITIVE_PARAM = /^(access_token|token|tkn|jwt|id|key|k|sig|signature|auth|session|sid)$/i;
const maskUrl = (address) => String(address).replace(/([?&])([^=&#]+)=([^&#]*)/g,
    (all, sep, name, value) => (SENSITIVE_PARAM.test(name) || value.length >= 24 ? `${sep}${name}=<masked>` : all));

const maskHeaders = (headers) => Object.fromEntries(Object.entries(headers ?? {})
    .filter(([name]) => !name.startsWith(':'))
    .map(([name, value]) => [name, SENSITIVE_HEADER.test(name) ? `<${String(value).length} characters>` : value]));

/** A body as text when it is UTF-8, else as base64; at most `max` characters of either. */
function bodyOf(buffer, max) {
    try {
        return { text: clip(new TextDecoder('utf-8', { fatal: true }).decode(buffer), max) };
    } catch {
        return { base64: clip(Buffer.from(buffer).toString('base64'), max) };
    }
}

/** SignalR's JSON protocol: records ending in 0x1E. The records of a text frame (none for anything else). */
function signalrRecords(text) {
    if (typeof text !== 'string' || !text.includes('\x1e')) return [];
    return text.split('\x1e').filter(Boolean).map((record) => {
        try { return JSON.parse(record); } catch { return null; }
    }).filter((r) => r && typeof r === 'object');
}

/** An argument as the site sends it: base64 gzip ("H4sI...") unpacked - JSON parsed - anything else as it is. */
function unpack(value) {
    if (typeof value !== 'string' || !value.startsWith('H4sI')) return value;
    try {
        const text = zlib.gunzipSync(Buffer.from(value, 'base64'), { maxOutputLength: 64 * 1024 * 1024 }).toString('utf8');
        try { return JSON.parse(text); } catch { return text; }
    } catch {
        return value;
    }
}

/** Pieces of `code` around each marker (at most `per` of each), merged where they overlap. */
function contextsOf(code, markers, { radius = 1500, per = 4 } = {}) {
    const spans = [];
    for (const marker of markers) {
        for (let from = 0, n = 0; n < per; n++) {
            const at = code.indexOf(marker, from);
            if (at === -1) break;
            spans.push({ start: Math.max(0, at - radius), end: Math.min(code.length, at + marker.length + radius), markers: new Set([marker]) });
            from = at + marker.length;
        }
    }
    spans.sort((a, b) => a.start - b.start);
    const merged = [];
    for (const s of spans) {
        const last = merged.at(-1);
        if (last && s.start <= last.end) {
            last.end = Math.max(last.end, s.end);
            for (const m of s.markers) last.markers.add(m);
        } else {
            merged.push(s);
        }
    }
    return merged.map((s) => ({ at: s.start, markers: [...s.markers], code: code.slice(s.start, s.end) }));
}

/** The proxy's saved cookies (direct route) that belong to the target, minus expired ones - as discover.js. */
function savedCookies() {
    const store = new CookieStore({ file: config.COOKIES_FILE, logger: { info() {}, warn() {} } });
    if (!store.load()) return [];
    const hosts = targetHosts(config);
    return (store.routes.direct?.cookies ?? []).filter((c) => !isExpired(c) && cookieForHosts(c, hosts));
}

// ---------------------------------------------------------------------------
// In the page, before its own scripts: what it hands to Web Crypto and to a global CryptoJS goes to __oddsCrypto
// (exposed by Puppeteer, so it outlives navigations). Self-contained: Puppeteer sends this function's source.
// ---------------------------------------------------------------------------

function hookCrypto() {
    const out = (entry) => { try { window.__oddsCrypto?.(entry); } catch { /* the capture's own trouble never breaks the page */ } };
    const bytes = (v) => (v instanceof ArrayBuffer ? new Uint8Array(v) : ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : null);
    const hex = (v) => { const b = bytes(v); return b ? Array.from(b.slice(0, 8192), (x) => x.toString(16).padStart(2, '0')).join('') : null; };
    const text = (v) => { try { const b = bytes(v); return b ? new TextDecoder('utf-8', { fatal: true }).decode(b.slice(0, 65536)) : null; } catch { return null; } };
    const algorithm = (a) => {
        if (typeof a === 'string') return { name: a };
        const o = { name: a?.name ?? null };
        for (const k of ['iv', 'counter', 'salt', 'info']) if (a?.[k]) o[k] = hex(a[k]);
        for (const k of ['length', 'tagLength', 'iterations']) if (a?.[k] !== undefined) o[k] = a[k];
        if (a?.hash) o.hash = a.hash.name ?? a.hash;
        return o;
    };
    const keyIds = new WeakMap();
    let keys = 0;
    const subtle = globalThis.SubtleCrypto?.prototype;
    if (subtle) {
        const wrap = (name, describe) => {
            const original = subtle[name];
            if (typeof original !== 'function') return;
            subtle[name] = function hooked(...callArgs) {
                const entry = { at: Date.now(), call: `crypto.subtle.${name}` };
                try { Object.assign(entry, describe(callArgs)); } catch { /* described as far as it went */ }
                const result = original.apply(this, callArgs);
                result.then((value) => {
                    try {
                        if (value instanceof ArrayBuffer) {
                            entry.output = hex(value);
                            entry.outputText = text(value);
                        } else if (value && typeof value === 'object' && (name === 'importKey' || name === 'deriveKey' || name === 'generateKey')) {
                            keyIds.set(value, ++keys);
                            entry.keyId = keys;
                        }
                    } catch { /* the output stays unrecorded */ }
                    out(entry);
                }, (err) => out({ ...entry, error: String(err) }));
                return result;
            };
        };
        wrap('importKey', ([format, keyData, alg, , usages]) => ({
            format, keyData: format === 'jwk' ? JSON.stringify(keyData) : hex(keyData), algorithm: algorithm(alg), usages,
        }));
        wrap('encrypt', ([alg, key, data]) => ({ algorithm: algorithm(alg), keyId: keyIds.get(key) ?? null, input: hex(data), inputText: text(data) }));
        wrap('decrypt', ([alg, key, data]) => ({ algorithm: algorithm(alg), keyId: keyIds.get(key) ?? null, input: hex(data) }));
        wrap('digest', ([alg, data]) => ({ algorithm: algorithm(alg), inputText: text(data) }));
    }

    // CryptoJS (crypto-js), when a script puts it on window: its AES calls with their key, IV, mode and padding.
    const hookCryptoJs = (C) => {
        const aes = C?.AES;
        if (!aes || aes.__oddsHooked) return;
        aes.__oddsHooked = true;
        const show = (v) => { try { return typeof v === 'string' ? v : v?.toString?.(C.enc.Hex); } catch { return null; } };
        const named = (value, family) => Object.entries(C[family] ?? {}).find(([, v]) => v === value)?.[0] ?? null;
        for (const name of ['encrypt', 'decrypt']) {
            const original = aes[name];
            aes[name] = function hooked(message, key, cfg) {
                const result = original.call(this, message, key, cfg);
                try {
                    out({
                        at: Date.now(), call: `CryptoJS.AES.${name}`,
                        message: typeof message === 'string' ? message.slice(0, 65536) : message?.toString?.(name === 'encrypt' ? C.enc.Utf8 : undefined)?.slice(0, 65536),
                        key: show(key), iv: show(cfg?.iv), mode: named(cfg?.mode, 'mode'), padding: named(cfg?.padding, 'pad'),
                        output: name === 'encrypt' ? String(result).slice(0, 65536) : (() => { try { return result.toString(C.enc.Utf8).slice(0, 65536); } catch { return null; } })(),
                    });
                } catch { /* recorded as far as it went */ }
                return result;
            };
        }
    };
    let cryptoJs;
    try {
        Object.defineProperty(window, 'CryptoJS', {
            configurable: true,
            get: () => cryptoJs,
            set: (value) => { cryptoJs = value; try { hookCryptoJs(value); } catch { /* left unhooked */ } },
        });
    } catch { /* the page defined it first */ }
}

// ---------------------------------------------------------------------------
// The visit
// ---------------------------------------------------------------------------

async function visit(browser, outDir) {
    const started = Date.now();
    const seconds = () => Math.round((Date.now() - started) / 1000);
    const page = await browser.newPage();
    const userAgent = (await browser.userAgent()).replace('HeadlessChrome', 'Chrome'); // as proxy.js
    await page.setUserAgent(userAgent);
    if (config.PAGE_VIEWPORT) await page.setViewport(config.PAGE_VIEWPORT);
    const result = {
        startedAt: new Date(started).toISOString(), target: TARGET_HOME_URL, apiBase: TARGET_API_BASE,
        chrome: await browser.version(), userAgent, steps: [], calls: [], crypto: [], cryptoJsOnWindow: null,
        sockets: [], received: {}, receivedOther: { count: 0, example: null }, sent: [], scripts: [], contexts: [],
        storage: null, cookieNames: [], pageErrors: [],
    };
    const step = (name, note = '', extra = {}) => {
        const s = { at: seconds(), step: name, url: page.url(), note, ...extra };
        result.steps.push(s);
        console.log(`  [${s.at}s] ${name}${note ? ` - ${note}` : ''}`);
    };

    await page.exposeFunction('__oddsCrypto', (entry) => { if (result.crypto.length < 500) result.crypto.push(entry); });
    await page.evaluateOnNewDocument(hookCrypto);
    page.on('pageerror', (err) => { if (result.pageErrors.length < 20) result.pageErrors.push(String(err.message ?? err).slice(0, 500)); });
    const cookies = savedCookies();
    if (cookies.length) await browser.defaultBrowserContext().setCookie(...cookies);

    // The socket, through a DevTools session of its own (as proxy.js and discover.js).
    const cdp = await page.createCDPSession();
    cdp.on('Network.webSocketCreated', ({ url }) => {
        result.sockets.push({ at: seconds(), url: maskUrl(url) });
    });
    cdp.on('Network.webSocketFrameReceived', ({ response }) => {
        const records = signalrRecords(response?.payloadData);
        if (!records.length) {
            result.receivedOther.count++;
            result.receivedOther.example ??= clip(String(response?.payloadData ?? ''), 2000);
            return;
        }
        for (const r of records) {
            if (r.type !== 1 || typeof r.target !== 'string') continue;
            const seen = result.received[r.target] ??= { count: 0, examples: [] };
            seen.count++;
            if (seen.examples.length < 3) seen.examples.push(clip(JSON.stringify((r.arguments ?? []).map(unpack)), 20_000));
        }
    });
    cdp.on('Network.webSocketFrameSent', ({ response }) => {
        for (const r of signalrRecords(response?.payloadData)) {
            if (r.type !== 6 && result.sent.length < 100) result.sent.push(clip(JSON.stringify(r), 4000)); // 6: ping
        }
    });
    await cdp.send('Network.enable');

    // Calls and scripts, as they finish.
    const perPath = new Map();
    const pending = new Set();
    let lastEvents = []; // matches of the latest match list, to find one on the page
    const track = (promise) => {
        pending.add(promise);
        promise.catch(() => {}).finally(() => pending.delete(promise));
    };
    const recordCall = async (req, res, error = null) => {
        let url;
        try { url = new URL(req.url()); } catch { return; }
        const type = req.resourceType();
        if (type === 'script' || type === 'document') {
            await takeScript(req, res, url);
            return;
        }
        if (type !== 'xhr' && type !== 'fetch') return;
        const api = url.origin === API_ORIGIN || KEY_CALL.test(url.pathname);
        const key = `${req.method()} ${url.origin}${url.pathname}`;
        const n = (perPath.get(key) ?? 0) + 1;
        perPath.set(key, n);
        const call = {
            at: seconds(), method: req.method(), url: maskUrl(url.origin === API_ORIGIN ? url.pathname + url.search : url.href),
            type, status: res?.status() ?? null, ...(error ? { error } : {}),
        };
        if (!api) {
            if (n <= 2) result.calls.push(call); // another host: only that it was called
            return;
        }
        const keep = n <= WHOLE_PER_PATH;
        call.requestHeaders = maskHeaders(req.headers());
        let body = req.postData();
        if (body === undefined && req.hasPostData?.()) body = await req.fetchPostData().catch(() => undefined);
        if (body !== undefined) {
            call.requestBytes = Buffer.byteLength(body);
            if (keep) call.requestBody = clip(body, WHOLE_MAX); // every POST body to the API: the encrypted samples
        }
        if (res) {
            call.responseHeaders = maskHeaders(res.headers());
            const buffer = await res.buffer().catch(() => null);
            if (buffer) {
                call.responseBytes = buffer.length;
                let json;
                try { json = JSON.parse(buffer.toString('utf8')); } catch { /* not JSON */ }
                if (json !== undefined) {
                    call.shape = shapeOf(json);
                    if (/\/AD009\b/.test(url.pathname) && json?.Data && typeof json.Data === 'object') {
                        const events = (Array.isArray(json.Data) ? json.Data : Object.values(json.Data)).filter((e) => e?.AQ && e?.AR && e.AJ !== true);
                        if (events.length) lastEvents = events.slice(0, 30).map((e) => ({ id: e.AA, home: String(e.AQ), away: String(e.AR) }));
                    }
                }
                if (keep) Object.assign(call, { response: bodyOf(buffer, KEY_CALL.test(url.pathname) ? WHOLE_MAX : SHORT_MAX) });
            }
        }
        result.calls.push(call);
    };
    const takeScript = async (req, res, url) => {
        if (!res || res.status() < 200 || res.status() >= 300) return;
        const code = await res.text().catch(() => null);
        if (!code) return;
        const found = SCRIPT_MARKERS.filter((m) => code.includes(m));
        const entry = { url: `${url.origin}${url.pathname}`, type: req.resourceType(), bytes: Buffer.byteLength(code), markers: found };
        if (found.length) {
            const name = `${url.hostname}${url.pathname}`.replace(/[^\w.-]+/g, '_').slice(-120) + (req.resourceType() === 'document' ? '.html' : '');
            fs.writeFileSync(path.join(outDir, 'scripts', name), code);
            entry.savedAs = `scripts/${name}`;
        } else {
            const contexts = contextsOf(code, CODE_MARKERS);
            if (!contexts.length) return;
            entry.contexts = contexts.length;
            for (const c of contexts.slice(0, 20)) if (result.contexts.length < MAX_CONTEXTS) result.contexts.push({ url: entry.url, ...c });
        }
        result.scripts.push(entry);
    };
    page.on('requestfinished', (req) => track(recordCall(req, req.response())));
    page.on('requestfailed', (req) => track(recordCall(req, null, req.failure()?.errorText ?? 'failed')));
    const calls = (pattern) => result.calls.filter((c) => pattern.test(c.url)).length;

    /** Opens one match's markets: a "+N" button if the page shows one, else a click on a team of the latest list. */
    const openMarkets = async (label) => {
        const before = calls(/\/AD029\b/);
        const clicked = await page.evaluate((teams) => {
            const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
            const describe = (el, how) => ({ how, tag: el.tagName, text: el.textContent.trim().slice(0, 60), className: String(el.className).slice(0, 100) });
            const leaves = [...document.querySelectorAll('body *')].filter((el) => el.children.length === 0 && visible(el));
            const plus = leaves.find((el) => /^\+\s?\d{1,4}$/.test(el.textContent.trim()));
            if (plus) {
                plus.scrollIntoView({ block: 'center' });
                plus.click();
                return describe(plus, 'a "+N" button');
            }
            for (const { home } of teams) {
                const team = leaves.find((el) => el.textContent.trim() === home);
                if (team) {
                    team.scrollIntoView({ block: 'center' });
                    (team.closest('a, button, [role="button"]') ?? team).click();
                    return describe(team, 'a team name');
                }
            }
            return null;
        }, lastEvents).catch((err) => ({ error: err.message }));
        step('open a match', clicked?.how ? `${label}: clicked ${clicked.how} ("${clicked.text}")` : `${label}: found nothing to click`, { clicked });
        await sleep(8_000);
        const asked = calls(/\/AD029\b/) > before;
        step('markets', `${label}: ${asked ? 'the page asked for all markets (AD029)' : 'no AD029 call followed'}`);
    };

    /** As proxy.js's TARGET_THEN_PATHS: by the page's own link when it shows one, else through the app's router. */
    const moveTo = async (target) => {
        await page.waitForFunction((p) => [...document.querySelectorAll('a[href]')].some((a) => a.getAttribute('href') === p),
            { timeout: 30_000, polling: 250 }, target).catch(() => {});
        const how = await page.evaluate((p) => {
            const link = [...document.querySelectorAll('a[href]')].find((a) => a.getAttribute('href') === p);
            if (link) {
                link.click();
                return 'its link';
            }
            history.pushState({}, '', p);
            dispatchEvent(new PopStateEvent('popstate', { state: {} }));
            return 'the router';
        }, target).catch((err) => `nothing (${err.message})`);
        await sleep(3_000);
        step('move on', `to ${target} by ${how}, now at ${await page.evaluate(() => location.pathname).catch(() => '?')}`);
    };

    step('load', TARGET_HOME_URL);
    let response;
    try {
        response = await page.goto(TARGET_HOME_URL, { waitUntil: 'domcontentloaded', timeout: REQUEST_TIMEOUT_MS });
    } catch (err) {
        throw new Error(`could not load ${TARGET_HOME_URL}: ${err.message}`);
    }
    if (/\/blocked\.html/i.test(page.url())) {
        throw new Error(`the site sent this machine to ${page.url()}: it refuses this location ("due to regional legal restrictions") - `
            + 'run this where the proxy works');
    }
    if (isChallengeTitle(await page.title().catch(() => ''))) {
        step('challenge', 'waiting up to 30s for it to clear');
        for (const until = Date.now() + 30_000; Date.now() < until && isChallengeTitle(await page.title().catch(() => '')); await sleep(1000));
    }
    await settle(page);
    step('loaded', `HTTP ${response?.status() ?? '-'}, "${await page.title().catch(() => '')}" - waiting 15s for prices`);
    await sleep(15_000);
    step('scroll', 'down the list, to load more matches and their prices');
    for (let i = 0; i < 6; i++) {
        await page.evaluate(() => window.scrollBy(0, Math.round(window.innerHeight * 0.9))).catch(() => {});
        await sleep(2_000);
    }
    await openMarkets('pre-match');
    for (const target of TARGET_THEN_PATHS) await moveTo(target);
    step('listen', 'on the live page for 20s: live prices and their changes');
    await sleep(20_000);
    await openMarkets('live');

    await Promise.race([Promise.allSettled([...pending]), sleep(15_000)]);
    result.cryptoJsOnWindow = await page.evaluate(() => typeof window.CryptoJS !== 'undefined').catch(() => null);
    // Names and lengths only: where the site keeps things, not what.
    result.storage = await page.evaluate(() => {
        const list = (s) => { try { return Object.keys(s).map((k) => ({ name: k, length: String(s.getItem(k) ?? '').length })); } catch { return []; } };
        return { localStorage: list(localStorage), sessionStorage: list(sessionStorage) };
    }).catch(() => null);
    result.cookieNames = (await page.cookies().catch(() => [])).map((c) => `${c.domain} ${c.name}`);
    result.finishedAt = new Date().toISOString();
    result.seconds = seconds();
    return result;
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

function summarize(result, outDir) {
    const lines = [];
    const add = (line = '') => lines.push(line);
    add(`Captured ${result.target} in ${result.seconds}s -> ${path.relative(ROOT, outDir)}`);
    const api = result.calls.filter((c) => c.requestHeaders);
    const groups = new Map();
    for (const c of api) {
        const key = `${c.method} ${c.url.split('?')[0]}`;
        const g = groups.get(key) ?? { key, count: 0, statuses: new Set(), requestBytes: 0, responseBytes: 0, shape: null };
        g.count++;
        g.statuses.add(c.status ?? c.error);
        g.requestBytes = Math.max(g.requestBytes, c.requestBytes ?? 0);
        g.responseBytes = Math.max(g.responseBytes, c.responseBytes ?? 0);
        g.shape ??= c.shape ?? null;
        groups.set(key, g);
    }
    add();
    add(`Calls to ${API_ORIGIN}: ${api.length} (${groups.size} different)`);
    for (const g of [...groups.values()].sort((a, b) => (KEY_CALL.test(b.key) - KEY_CALL.test(a.key)) || b.count - a.count)) {
        add(`  ${KEY_CALL.test(g.key) ? '*' : ' '} ${g.key}  x${g.count}  [${[...g.statuses].join(',')}]`
            + `${g.requestBytes ? `  sent ${g.requestBytes} B` : ''}  answer ${kb(g.responseBytes)}${g.shape ? `  ${g.shape}` : ''}`);
    }
    const prices = api.filter((c) => /\/AD02[89]\b/.test(c.url));
    const key = api.filter((c) => /\/dc\//i.test(c.url));
    add(prices.length ? `  (* kept whole: ${prices.length} price call(s), ${key.length} key call(s))`
        : '  No price call (AD028/AD029) seen - the page may not have shown prices: try again with --show and look');
    add();
    const byCall = result.crypto.reduce((m, e) => m.set(e.call, (m.get(e.call) ?? 0) + 1), new Map());
    add(result.crypto.length ? `Encryption the page asked the browser for: ${[...byCall].map(([c, n]) => `${c} x${n}`).join(', ')}`
        : `No Web Crypto${result.cryptoJsOnWindow ? '' : ' or global CryptoJS'} calls: whatever the site encrypts, its own code does it (scripts below)`);
    add();
    const whole = result.scripts.filter((s) => s.savedAs);
    add(whole.length ? `Scripts kept whole: ${whole.map((s) => `${s.savedAs} (${kb(s.bytes)}: ${s.markers.join(', ')})`).join('; ')}`
        : 'No script names circlesvg, AD028 or AD029');
    add(`Code around ${CODE_MARKERS.join(' / ')} in other scripts: ${result.contexts.length} piece(s)`);
    add();
    add(`Sockets: ${result.sockets.map((s) => s.url).join(', ') || 'none'}`);
    const received = Object.entries(result.received).sort((a, b) => b[1].count - a[1].count);
    if (received.length) add(`  received: ${received.map(([t, { count }]) => `${t} x${count}`).join(', ')}`);
    if (result.receivedOther.count) add(`  other messages: ${result.receivedOther.count}`);
    const sentTargets = result.sent.map((s) => {
        try {
            const r = JSON.parse(s);
            return r.target ?? (r.protocol ? '(handshake)' : '(no target)');
        } catch {
            return '(long message)';
        }
    });
    if (sentTargets.length) add(`  the page sent: ${[...new Set(sentTargets)].join(', ')}`);
    if (result.pageErrors.length) add(`Page errors: ${result.pageErrors.length} (in capture.json)`);
    add();
    add('Steps:');
    for (const s of result.steps) add(`  [${s.at}s] ${s.step}${s.note ? ` - ${s.note}` : ''}`);
    return lines.join('\n');
}

// ---------------------------------------------------------------------------

async function main() {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const outDir = path.join(ROOT, 'captures', `odds-${stamp}`);
    fs.mkdirSync(path.join(outDir, 'scripts'), { recursive: true });
    console.log(`Capturing what meribets' odds need, from ${TARGET_HOME_URL} (about 2 minutes)...`);
    const browser = await puppeteer.launch({
        headless: !SHOW,
        executablePath: fs.existsSync(CHROME_PATH) ? CHROME_PATH : undefined, // fall back to Puppeteer's Chrome, as proxy.js does
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', ...CHROME_EXTRA_ARGS],
        defaultViewport: SHOW ? null : undefined,
        protocolTimeout: 60_000,
    });
    const interrupted = () => browser.close().finally(() => process.exit(130));
    process.once('SIGINT', interrupted);
    try {
        const result = await visit(browser, outDir);
        fs.writeFileSync(path.join(outDir, 'capture.json'), `${JSON.stringify(result, null, 2)}\n`);
        const summary = summarize(result, outDir);
        fs.writeFileSync(path.join(outDir, 'summary.txt'), `${summary}\n`);
        console.log(`\n${summary}`);
        console.log(`
To pass it on (it stays out of your working branch):
  git switch -c odds-capture
  git add -f captures
  git commit -m "odds capture"
  git push -u origin odds-capture
  git switch -`);
    } finally {
        process.removeListener('SIGINT', interrupted);
        await Promise.race([browser.close().catch(() => {}), sleep(10_000)]);
    }
}

main().then(() => {
    process.exitCode = 0;
}, (err) => {
    console.error(`capture-odds: ${err.message}`);
    process.exitCode = 1;
}).finally(() => setTimeout(() => process.exit(), 5_000).unref()); // in case Chrome leaves a handle open
