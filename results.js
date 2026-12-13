// Finished matches (RESULTS_* settings): meribets publishes no results - no page, no API call (12 Dec 2026: none
// among the ~200 API names in its app). What it does send is the live state of every match over the session page's
// socket (wss://api.meribets.com/ws, SignalR), and there a match that ends shows up with its final score:
//
//   {"type":1,"target":"ReceiveEventUpdates","arguments":[[{"AA":31878897,"AB":"3:3","AD":"3:3 (1H 2:2, 2H 1:1, PEN 0:0)",
//     "AE":"93","AF":"FT","AG":"…","AH":false,"AI":3}], false]}
//
// AA is the event id, AB the score, AD the score with its periods, AF the period ("FT" at the end), AH whether bets are
// open and AI the event's state (1 pre-match, 2 live, 3 finished). A finished match comes once or twice and then never
// again (21 ended in 5 minutes of /sport/live, 12 Dec 2026), so they are collected here as they come rather than
// asked for later. Who played comes from the match lists the page loads ({pc,lc}/AD009: AQ home, AR away, AT league,
// AB sport, AF/AG team ids, AI kickoff in ms) and sport names from pc/AD017/<language>. The site keeps no history of
// results: a match that ends while mr-r is not running is never known.
//
// proxy.js feeds this from every session page (their socket messages and their own API answers), reads the site's
// match lists every RESULTS_REFRESH_MINUTES so that every match's names are known before it ends (its own fetches
// are answered from its cache, which the page never sees), and serves it at GET /api/results - with country, league
// and team names as the site shows them (matches.js namedEvent), added when read. Results are kept
// RESULTS_KEEP_HOURS in RESULTS_FILE, so a restart loses none already seen. Only the sports mr-r reads (SPORTS: football
// by default) have results: a match of another sport, once a list shows it, never gets one, and a result whose match no
// list has shown yet waits, unseen, until one does.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { EVENT_FINISHED, listEvent, namedEvent, sportNamesOf } from './matches.js';

export { EVENT_FINISHED };
const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;
const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const int = (v) => (Number.isSafeInteger(Number(v)) && v !== null && v !== '' ? Number(v) : null);

/** The API answers this collects from, by path: match lists ({pc,lc}/AD009[/sport]) and sport names (pc/AD017/<language>). */
export function resultsSourceOf(pathname) {
    if (/^\/(pc|lc)\/AD009(\/\d+)?$/.test(pathname)) return 'events';
    if (/^\/pc\/AD017\/\d+$/.test(pathname)) return 'sports';
    return null;
}

/** A SignalR argument as sent: the value itself, or - when the message's last argument is `true` - base64 gzip of its JSON. */
export function unpackArgument(value, compressed) {
    if (!compressed || typeof value !== 'string') return value;
    const json = zlib.gunzipSync(Buffer.from(value, 'base64'), { maxOutputLength: MAX_UNPACKED_BYTES }).toString('utf8');
    return JSON.parse(json);
}

/** "3:2 (1S 29:27, 2S 21:25, PEN 0:0)" -> { "1S": "29:27", "2S": "21:25", "PEN": "0:0" }; {} without periods. */
export function periodScores(detail) {
    const inner = /\(([^)]*)\)/.exec(detail ?? '')?.[1];
    if (!inner) return {};
    const periods = {};
    for (const part of inner.split(',')) {
        const m = /^\s*(\S+)\s+(\d+\s*:\s*\d+)\s*$/.exec(part);
        if (m) periods[m[1]] = m[2].replace(/\s+/g, '');
    }
    return periods;
}

export class ResultsBook {
    /**
     * keepMs: how long a result (and an event that never finished) is kept, from its kickoff or, without one, from when
     * it was seen. maxEvents bounds the events known from match lists (the oldest kickoffs go first). sports: the sport
     * ids that have results (SPORTS); null: every sport.
     */
    constructor({ keepMs, file = null, maxEvents = 50_000, sports = null, now = Date.now, logger = { info() {}, warn() {} } }) {
        this.keepMs = keepMs;
        this.file = file;
        this.maxEvents = maxEvents;
        this.wanted = sports ? new Set(sports) : null;
        this.now = now;
        this.logger = logger;
        this.events = new Map();   // event id -> listEvent (+ seenAt)
        this.unwanted = new Set(); // ids of events of the other sports, which get no result (bounded like events)
        this.sports = new Map();   // sport id -> name
        this.results = new Map();  // event id -> result
        this.seq = 0;              // number of the newest change to a result
        this.dirty = false;
        this.lastUpdateAt = 0;     // last ReceiveEventUpdates message
        this.lastResultAt = 0;     // last change to a result
        this.lastListAt = 0;       // last match list taken in
        this.errors = 0;
        this.lastError = null;
        this.savedAt = 0;
    }

    // -- input ----------------------------------------------------------------------------------------------------

    /** One JSON answer of the site's API, by its path (resultsSourceOf). Returns whether it was used. */
    takeApi(pathname, body) {
        const source = resultsSourceOf(pathname);
        if (!source || body?.Status !== 1 || !body.Data || typeof body.Data !== 'object') return false;
        if (source === 'sports') {
            for (const [id, name] of sportNamesOf(body)) this.sports.set(id, name);
            return true;
        }
        this.learnEvents(Array.isArray(body.Data) ? body.Data : Object.values(body.Data));
        return true;
    }

    /** Events of a match list (matches.js reads them): who plays, where and when. Results already kept get the names they were missing. */
    learnEvents(list) {
        const at = this.now();
        this.lastListAt = at;
        for (const raw of list) {
            const info = listEvent(raw);
            if (!info) continue;
            if (!this.wants(info.sportId)) {
                this.unwanted.delete(info.id);
                this.unwanted.add(info.id);
                if (this.results.delete(info.id)) this.dirty = true; // came before its match was known: never shown
                continue;
            }
            const known = this.events.get(info.id);
            this.events.delete(info.id); // re-inserted: the map stays in the order events were last seen
            this.events.set(info.id, { ...known, ...Object.fromEntries(Object.entries(info).filter(([, v]) => v !== null)), seenAt: at });
            const result = this.results.get(info.id);
            if (result && result.home === null && info.home) this.change(result, this.describe(info.id));
        }
        while (this.events.size > this.maxEvents) this.events.delete(this.events.keys().next().value);
        while (this.unwanted.size > this.maxEvents) this.unwanted.delete(this.unwanted.values().next().value);
    }

    /** Whether a match of this sport may have a result: one of the sports read, or a sport not known (yet). */
    wants(sportId) {
        return this.wanted === null || sportId === null || sportId === undefined || this.wanted.has(sportId);
    }

    /** Whether a result is shown: of a sport read (with SPORTS, its sport must be known). */
    shows(r) {
        return this.wanted === null || this.wanted.has(r.sportId);
    }

    /**
     * One SignalR record from the session page's socket (websocket.js passes each record of a frame on its own).
     * Returns how many results it added or changed.
     */
    takeSocket(record) {
        if (record?.type !== 1 || !Array.isArray(record.arguments)) return 0;
        const args = record.arguments;
        const compressed = args[args.length - 1] === true;
        try {
            if (record.target === 'ReceiveEventUpdates') {
                const updates = unpackArgument(args[0], compressed);
                if (!Array.isArray(updates)) return 0;
                this.lastUpdateAt = this.now();
                let changed = 0;
                for (const u of updates) changed += this.update(u) ? 1 : 0;
                return changed;
            }
        } catch (err) {
            this.errors++;
            this.lastError = { at: this.now(), message: `${record.target}: ${err.message}` };
        }
        return 0;
    }

    /** One event's update. Only a finished one (AI 3) makes or changes a result. */
    update(u) {
        const id = int(u?.AA);
        const status = int(u?.AI);
        if (id === null || status !== EVENT_FINISHED || this.unwanted.has(id)) return false;
        const score = text(u.AB);
        if (!score) return false;
        const detail = text(u.AD) ?? score;
        const seen = { score, detail, periods: periodScores(detail), period: text(u.AF) };
        const result = this.results.get(id);
        if (!result) {
            const at = this.now();
            const fresh = {
                id, ...this.describe(id), ...seen, finishedAt: iso(at), corrections: 0, messages: 1, seq: 0, updatedAt: null,
            };
            this.results.set(id, fresh);
            this.change(fresh, {});
            return true;
        }
        result.messages++;
        if (result.score === score && result.detail === detail && result.period === seen.period) return false;
        result.corrections++;
        this.change(result, seen);
        return true;
    }

    /** Names and kickoff of an event, as far as a match list said. */
    describe(id) {
        const e = this.events.get(id);
        return {
            sportId: e?.sportId ?? null,
            sport: (e?.sportId != null && this.sports.get(e.sportId)) || null,
            leagueId: e?.leagueId ?? null,
            league: e?.league ?? null,
            countryId: e?.countryId ?? null,
            homeId: e?.homeId ?? null,
            home: e?.home ?? null,
            awayId: e?.awayId ?? null,
            away: e?.away ?? null,
            kickoff: iso(e?.kickoffMs),
        };
    }

    change(result, fields) {
        Object.assign(result, fields, { seq: ++this.seq, updatedAt: iso(this.now()) });
        this.lastResultAt = this.now();
        this.dirty = true;
    }

    // -- output ---------------------------------------------------------------------------------------------------

    /**
     * Results changed after `since` (a `next` of an earlier answer; 0 for all kept), oldest change first, at most
     * `limit`, optionally of one sport (and only of the sports read). A result changes when it first comes, when it gets names it was missing and
     * when the site corrects its score: the same `id` then comes again, newer. `next` is what to pass as `since` to
     * continue; `reset` says `since` is beyond anything this book numbered (its file was lost): all kept results follow.
     * `names` ({ sports, countries, leagues, teams }: Maps, each optional, as proxy.js siteNames gives them) adds the
     * country and the league's and teams' names as the site shows them; the names the match lists gave stand in.
     */
    read({ since = 0, limit = 500, sportId = null, names = {} } = {}) {
        this.prune();
        const reset = since > this.seq;
        const from = reset ? 0 : since;
        const changed = [...this.results.values()]
            .filter((r) => r.seq > from && (sportId === null || r.sportId === sportId) && this.shows(r))
            .sort((a, b) => a.seq - b.seq);
        const results = changed.slice(0, limit).map((r) => this.named(r, names));
        const more = changed.length > results.length;
        return { next: more ? results[results.length - 1].seq : this.seq, reset, more, results };
    }

    /** A result with display names, as read: a copy - what is kept (and saved) holds the names the match lists gave. */
    named(r, names) {
        // Results saved by versions before team ids (homeId/awayId) were kept read like ones without them.
        const e = { sportId: r.sportId ?? null, leagueId: r.leagueId ?? null, countryId: r.countryId ?? null, homeId: r.homeId ?? null,
            awayId: r.awayId ?? null, league: r.league ?? null, home: r.home ?? null, away: r.away ?? null };
        const shown = namedEvent(e, { ...names, sports: names.sports ?? this.sports });
        const { id, sportId, sport, leagueId, league, countryId, homeId, home, awayId, away, kickoff, ...rest } = r;
        return {
            id,
            sportId: e.sportId, sport: shown.sport ?? sport ?? null, leagueId: e.leagueId, league: shown.league, countryId: e.countryId,
            country: shown.country, homeId: e.homeId, home: shown.home, awayId: e.awayId, away: shown.away, kickoff: kickoff ?? null, ...rest,
        };
    }

    /** Results and events older than keepMs (by kickoff, else by when they were seen) are dropped. */
    prune() {
        const cutoff = this.now() - this.keepMs;
        for (const [id, r] of this.results) {
            const at = Date.parse(r.kickoff ?? r.finishedAt);
            if (at < cutoff) {
                this.results.delete(id);
                this.dirty = true;
            }
        }
        for (const [id, e] of this.events) if ((e.kickoffMs ?? e.seenAt) < cutoff && !this.results.has(id)) this.events.delete(id);
    }

    snapshot({ enabled }) {
        const results = [...this.results.values()].filter((r) => this.shows(r));
        return {
            enabled,
            results: results.length,
            // Kept but not shown (with SPORTS): no list has shown their match yet, so their sport is not known
            ofUnknownSport: this.results.size - results.length,
            withoutNames: results.filter((r) => r.home === null).length,
            corrected: results.filter((r) => r.corrections > 0).length,
            lastSeq: this.seq,
            lastResultAt: iso(this.lastResultAt),
            lastUpdateAt: iso(this.lastUpdateAt),
            lastListAt: iso(this.lastListAt),
            knownEvents: this.events.size,
            keepHours: this.keepMs / 3_600_000,
            errors: this.errors,
            lastError: this.lastError && { ...this.lastError, at: iso(this.lastError.at) },
            file: this.file,
            savedAt: iso(this.savedAt),
        };
    }

    // -- file -----------------------------------------------------------------------------------------------------

    /** Reads RESULTS_FILE. Never throws: a missing or broken file means no results yet. */
    load() {
        if (!this.file) return null;
        let data;
        try {
            data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        } catch (err) {
            if (err.code !== 'ENOENT') this.logger.warn(`[results] ignoring ${this.file}: ${err.message}`);
            return null;
        }
        if (!Array.isArray(data?.results)) {
            this.logger.warn(`[results] ignoring ${this.file}: unexpected format`);
            return null;
        }
        for (const r of data.results) if (int(r?.id) !== null && int(r.seq) !== null && this.wants(int(r.sportId))) this.results.set(r.id, r);
        this.seq = Math.max(int(data.seq) ?? 0, ...[...this.results.values()].map((r) => r.seq));
        this.prune();
        this.dirty = false;
        return { file: this.file, results: this.results.size };
    }

    /** Writes RESULTS_FILE when something changed (or `force`), through a temporary file so a crash never leaves half a file. */
    save({ force = false } = {}) {
        if (!this.file || (!this.dirty && !force)) return false;
        this.prune();
        const at = this.now();
        const body = JSON.stringify({ savedAt: iso(at), seq: this.seq, results: [...this.results.values()] });
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        const tmp = `${this.file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, body);
        fs.renameSync(tmp, this.file);
        this.dirty = false;
        this.savedAt = at;
        return true;
    }
}
