// Odds (GET /api/odds, /api/odds/<id>, /api/matches?odds=1): meribets' prices, asked for the way its own pages ask -
// read from the site's scripts and a capture of its calls made on 12 Dec 2026 (scripts/capture-odds.js):
//
//   POST /pc/AD028   [id, ...]                 the main markets of upcoming matches, ten matches a call as the site
//                                              asks: { Data: { <event>: { <market>: [price, ...] } } }
//   POST /pc/AD029   [id]                      every market of an upcoming match: { Data: { <event>: [price, ...] } }
//   GET  /lc/AD029/<id>                        every market of a live match: { Data: [price, ...] }
//   POST /lc/AD009   {}                        the live matches, in the shapes of the pre-match list (matches.js)
//   GET  /pc/AD021/1                           market names (1: English), pre-match and live: { Data: { <market>: name } }
//
// A POST body is the site's form encoding of the value (formEncode, the site's own function rewritten), encrypted with
// AES-CBC under the key and IV that GET /dc/font/circlesvg hands out in an SVG - <circle id="k" data-dx="<base64>">,
// id="iv", and id="epe" with "1" while encryption is on - then base64, sent as application/x-www-form-urlencoded. An
// answer comes back the same way, encrypted, when it carries the header X-Type: Encrypted (the API lets the page read it).
//
// A price, as the site maps its two-letter codes (Event_Odd): AA event, AB selection type (a string: some, players' names,
// pass 2^53), AC market open, AD selection open, AE line, AG decimal price, AI / AJ home / away value, AM point sequence,
// AN sequence (which set or quarter), AO selection id, AP line id (one line of a market: Over and Under 2.5 share it),
// AQ market id, AR extra market, AS handicap, AT the selection's name with placeholders - "W1", "Over ({h})",
// "{t1} ({-h})" - AU order, AW cash-out available. A market id carries the state: 97<1: pre-match | 2: live><base id>.
// The site shows the line whose two outside prices are closest as a market's main line, and so does `main` here.
import { createCipheriv, createDecipheriv } from 'node:crypto';

export const KEYS_PATH = '/dc/font/circlesvg';
export const MAIN_ODDS_PATH = '/pc/AD028';
export const ALL_ODDS_PATH = '/pc/AD029';
export const LIVE_ALL_ODDS_PATH = '/lc/AD029'; // + /<id>
export const LIVE_LIST_PATH = '/lc/AD009';
export const MARKET_NAMES_PATH = '/pc/AD021/1';
export const BATCH = 10; // matches in one /pc/AD028 call, as many as the site puts in one
export const FORM_TYPE = 'application/x-www-form-urlencoded';

const int = (v) => (v !== null && v !== '' && v !== undefined && Number.isSafeInteger(Number(v)) ? Number(v) : null);
const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const num = (v) => (v !== null && v !== '' && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : null);

/** The key, IV and encryption switch from GET /dc/font/circlesvg. Throws when the SVG does not hold them. */
export function parseKeys(svg) {
    const dataOf = (id) => {
        const tag = new RegExp(`<circle\\b[^>]*\\bid\\s*=\\s*["']${id}["'][^>]*>`, 'i').exec(String(svg ?? ''))?.[0];
        return tag ? (/\bdata-dx\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1] ?? null) : null;
    };
    const key = Buffer.from(dataOf('k') || '', 'base64');
    const iv = Buffer.from(dataOf('iv') || '', 'base64');
    if (![16, 24, 32].includes(key.length) || iv.length !== 16) {
        throw new Error(`the site's ${KEYS_PATH} held no AES key and IV (key ${key.length} bytes, IV ${iv.length})`);
    }
    return { key, iv, encrypt: dataOf('epe') === '1' };
}

const algorithm = (keys) => `aes-${keys.key.length * 8}-cbc`;

/** The site's form encoding (its function Du): a=1&b=2, arrays as name[0]=..., objects as name.key=..., null as name=. */
export function formEncode(value, prefix = '') {
    const parts = [];
    for (const [k, v] of Object.entries(value)) {
        const name = prefix ? (Array.isArray(value) ? `${prefix}[${k}]` : `${prefix}.${k}`) : k;
        if (v === null || v === undefined) parts.push(`${encodeURIComponent(name)}=`);
        else if (typeof v === 'object' && !(v instanceof Date)) parts.push(formEncode(v, name));
        else parts.push(`${encodeURIComponent(name)}=${encodeURIComponent(v)}`);
    }
    return parts.join('&');
}

/** A POST body as the site sends it: its form encrypted, in base64 - or, while the site has encryption off, its JSON. */
export function requestBody(value, keys) {
    if (!keys.encrypt) return JSON.stringify(value);
    const cipher = createCipheriv(algorithm(keys), keys.key, keys.iv);
    return Buffer.concat([cipher.update(formEncode(value), 'utf8'), cipher.final()]).toString('base64');
}

/** An answer that came with X-Type: Encrypted, decrypted. Throws when it is not one under these keys. */
export function decryptAnswer(base64, keys) {
    const decipher = createDecipheriv(algorithm(keys), keys.key, keys.iv);
    return Buffer.concat([decipher.update(Buffer.from(String(base64).trim(), 'base64')), decipher.final()]).toString('utf8');
}

/** Market id -> name ("{t1} Total Goals"), from /pc/AD021/<language>; empty for anything else. */
export function marketNamesOf(body) {
    const names = new Map();
    if (body?.Status !== 1 || !body.Data || typeof body.Data !== 'object') return names;
    for (const [id, name] of Object.entries(body.Data)) if (int(id) !== null && text(name)) names.set(int(id), text(name));
    return names;
}

/**
 * The prices of a price answer ({pc,lc}/AD028, {pc,lc}/AD029) by event: Map(event id -> [price, ...]), whichever form
 * `Data` takes - per event per market, per event, or one event's list. An event asked for and answered with nothing has
 * an empty list, or no entry. Throws on an answer that is not one (Status other than 1).
 */
export function oddsByEvent(body) {
    if (body?.Status !== 1) throw new Error(`the site answered no prices (Status ${JSON.stringify(body?.Status ?? null)})`);
    const byEvent = new Map();
    const add = (eventId, price) => {
        if (eventId === null || !price || typeof price !== 'object') return;
        if (!byEvent.has(eventId)) byEvent.set(eventId, []);
        byEvent.get(eventId).push(price);
    };
    const data = body.Data;
    if (Array.isArray(data)) {
        for (const price of data) add(int(price?.AA), price);
    } else if (data && typeof data === 'object') {
        for (const [key, value] of Object.entries(data)) {
            const eventId = int(key);
            if (eventId === null) continue;
            if (!byEvent.has(eventId)) byEvent.set(eventId, []);
            const prices = Array.isArray(value) ? value : value && typeof value === 'object' ? Object.values(value).flat() : [];
            for (const price of prices) add(eventId, price);
        }
    }
    return byEvent;
}

const ordinal = (n) => {
    const tens = n % 100;
    const suffix = tens >= 11 && tens <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' })[n % 10] || 'th';
    return `${n}${suffix}`;
};
const shown = (v) => String(num(v) + 0); // "2.50" -> "2.5", -0 -> "0"

/**
 * A name with the site's placeholders filled in: {t1} / {t2} the teams ("Team 1" / "Team 2" when not known), {h} / {-h}
 * the handicap or line, {hv} / {av} the home / away value, {sw} which set or quarter ("1st", or "1." where the name has
 * the dot). A placeholder without a value, and any other, is left as sent.
 */
export function fillName(template, { home = null, away = null, handicap = null, homeValue = null, awayValue = null, sequence = 0 } = {}) {
    if (typeof template !== 'string') return null;
    const number = (placeholder, v) => (whole) => (num(v) === null ? whole : shown(placeholder === '{-h}' ? -num(v) : v));
    return template
        .replace(/\{t1\}/g, () => home || 'Team 1')
        .replace(/\{t2\}/g, () => away || 'Team 2')
        .replace(/\{-h\}/g, number('{-h}', handicap))
        .replace(/\{h\}/g, number('{h}', handicap))
        .replace(/\{hv\}/g, number('{hv}', homeValue))
        .replace(/\{av\}/g, number('{av}', awayValue))
        .replace(/\{sw\}(\.?)/g, (whole, dot) => (sequence > 0 ? (dot ? `${sequence}.` : ordinal(sequence)) : whole));
}

/**
 * An event's prices as markets: [{ id, name, sequence?, pointSequence?, extra?, lines: [{ line, main, selections }] }],
 * by market id. A market is one market id for one set / quarter (sequence) - the site's own grouping; its lines go by
 * line value; a line's selections by the site's order: { id, typeId, name, price, open }. `lines: 'main'` keeps each
 * market's main line only. Prices without a market id or a price are skipped.
 */
export function eventMarkets(prices, { marketNames = new Map(), home = null, away = null, lines = 'all' } = {}) {
    const markets = new Map();
    for (const p of prices || []) {
        const id = int(p?.AQ);
        if (id === null || num(p.AG) === null) continue;
        const sequence = int(p.AN) ?? 0;
        const pointSequence = int(p.AM) ?? 0;
        const extra = text(p.AR == null ? null : String(p.AR));
        const key = `${id}|${sequence}|${pointSequence}|${extra ?? ''}`;
        if (!markets.has(key)) markets.set(key, { id, sequence, pointSequence, extra, lines: new Map() });
        const market = markets.get(key);
        const lineKey = String(p.AP ?? '');
        if (!market.lines.has(lineKey)) market.lines.set(lineKey, []);
        market.lines.get(lineKey).push(p);
    }
    const out = [];
    for (const m of markets.values()) {
        const names = { home, away, sequence: m.sequence };
        let main = null;
        let mainGap = Infinity;
        const built = [...m.lines.values()].map((group) => {
            group.sort((a, b) => (num(a.AU) ?? 0) - (num(b.AU) ?? 0));
            const line = {
                line: num(group[0].AE),
                main: false,
                selections: group.map((p) => ({
                    id: text(p.AO == null ? null : String(p.AO)),
                    typeId: text(p.AB == null ? null : String(p.AB)),
                    name: fillName(p.AT, { ...names, handicap: text(String(p.AS ?? '')) ?? p.AE, homeValue: p.AI, awayValue: p.AJ }),
                    price: num(p.AG),
                    open: p.AC !== false && p.AD !== false,
                })),
            };
            const gap = Math.abs(line.selections[0].price - line.selections[line.selections.length - 1].price);
            if (gap < mainGap) [main, mainGap] = [line, gap]; // the first of equal gaps, as the site picks it
            return line;
        });
        if (main) main.main = true;
        built.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
        out.push({
            id: m.id,
            name: fillName(marketNames.get(m.id) ?? null, names),
            ...(m.sequence ? { sequence: m.sequence } : {}),
            ...(m.pointSequence ? { pointSequence: m.pointSequence } : {}),
            ...(m.extra ? { extra: m.extra } : {}),
            lines: lines === 'main' ? built.filter((l) => l.main) : built,
        });
    }
    return out.sort((a, b) => a.id - b.id || (a.sequence ?? 0) - (b.sequence ?? 0) || (a.pointSequence ?? 0) - (b.pointSequence ?? 0)
        || String(a.extra ?? '').localeCompare(String(b.extra ?? '')));
}
