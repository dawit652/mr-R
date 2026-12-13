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
//
// The socket alone misses matches: one that ends while no session page is up - a restart, a crash, a rebuilt session, a
// 403/429 pause - is never announced again. So the live list (/lc/AD009, every live match, polled about once a minute) is
// tracked too, saved with the results: a live match that leaves it, once `inferAfterMs` after its kickoff and in two lists
// at least `confirmMs` apart, may be a finished match - kept with the score it last showed and `inferred: true`. The
// socket's own message, if it ever comes, replaces that with the real one (and counts whether the guess was right).
//
// But matches leave the live list before they end, too (13 Dec 2026, on the site: 24 of the 26 guesses the socket later
// answered had the wrong score - the matches played on). So no guess is made while the socket can still say how a match
// ended: when it has spoken of that match (a live update, AI 2 - the site sends them for every live match, subscribed or
// not) and has listened without a gap since the match was last seen live, the match is `held` - its end is the socket's
// to announce. A gap is a long silence (SOCKET_GAP_MS), or proxy.js telling of one (socketGap: the socket that brings the
// updates closed, the network went, the page broke), and every start: what ended in it was never announced. In a gap, a
// match that leaves the list waits `gapWaitMs` for the socket to come back; once it listens again, it has `resumeGraceMs`
// to speak of the match (one that plays on is spoken of again, and held), and what it says nothing of is guessed. A match
// held HOLD_MAX_MS with no word is guessed after all, and a guess whose match shows up live again - in the list, or in the
// socket's updates - is withdrawn.
//
// Not every disappearance is a finish (a suspended or abandoned match leaves the list too), which is why such a result says
// so, with when its score was last seen (`scoreSeenAt`): readers that want only the sure ones ask for inferred=0.
//
// Not every match the site lists is a real one. Its copies of leagues for special markets ("Premier League - Cards and
// Corners") have the real match's teams and kickoff, and their score - with its halves and FT, like any other - counts
// corners or cards ("2:2 (1H 0:1, 2H 2:1)" at 78', 12 Dec 2026). A reader that finds a match's result by its teams and
// kickoff, as Nahubet does when it compares two boards, would take that count for the score. So the results of what the
// top feed leaves out as no real match (`leftOut`, top.js notRealMatch: those copies, simulated leagues, e-sports) are
// kept but never shown, and never guessed.
//
// The live list also shows when the socket has gone deaf: score changes in it that no ReceiveEventUpdates announced
// (`unannounced`) mean a socket still open but no longer subscribed - proxy.js then rebuilds the session page.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { EVENT_FINISHED, EVENT_LIVE, listEvent, namedEvent, sportNamesOf } from './matches.js';

export { EVENT_FINISHED };
const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;
const PRUNE_EVERY_MS = 30_000;
const LIVE_MAX_AGE_MS = 12 * 3_600_000; // a tracked live match that never ended in sight is forgotten this long after its kickoff
const RECENT_LIST_MS = 5 * 60_000; // a score change counts as unannounced only against a list read this recently
// No ReceiveEventUpdates for this long: a gap in what the socket heard (with live matches on, the site sends them every
// few seconds), so what ended before is guessed rather than waited for
export const SOCKET_GAP_MS = 3 * 60_000;
// A held match - gone from the live list, the socket listening - with no word from the socket this long after it was last
// seen live is guessed after all: longer than what is left of any match, extra time and penalties included
export const HOLD_MAX_MS = 90 * 60_000;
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
    constructor({
        keepMs, file = null, maxEvents = 50_000, sports = null, inferAfterMs = null, confirmMs = 30_000, resumeGraceMs = 2 * 60_000,
        gapWaitMs = 10 * 60_000, leftOut = null, now = Date.now, logger = { info() {}, warn() {} },
    }) {
        this.keepMs = keepMs;
        this.file = file;
        this.maxEvents = maxEvents;
        this.inferAfterMs = inferAfterMs; // null: a match that leaves the live list is never taken for finished
        this.confirmMs = confirmMs;
        this.resumeGraceMs = resumeGraceMs; // after a gap, the socket listening again: no guess for this long - it may speak of the match
        this.gapWaitMs = gapWaitMs; // in a gap, a match that left the list waits this long for the socket to come back
        // (result or live match) -> why it is no real match (top.js notRealMatch: e-sports, simulated, special markets) or
        // null: its result is never shown, and it is never guessed
        this.leftOut = leftOut;
        this.onChange = null;      // called when a result is made or changed (proxy.js saves it soon after)
        this.live = new Map();     // event id -> the live match as last listed (+ score, seenAt, missingSince): who may have ended
        this.inferred = 0;         // results made from the live list ...
        this.inferredConfirmed = 0; // ... later confirmed by the socket's message ...
        this.inferredWrong = 0;    // ... of which the score was not the final one
        this.withdrawn = 0;        // ... and guesses withdrawn: the match was live again
        this.heard = new Map();    // event id -> { at, score }: the socket's last live update of it - it covers that match
        this.listeningSince = null; // since when the socket has listened without a gap (null: in one - none heard since)
        this.gapAt = now();        // when the gap it is in began (socketGap, or the start: nothing heard yet)
        this.pruneAt = 0;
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
        // Score changes the live list showed since the last ReceiveEventUpdates: a socket that announces none of several has
        // lost its subscription (proxy.js rebuilds the session page then)
        this.unannounced = 0;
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
        const list = Array.isArray(body.Data) ? body.Data : Object.values(body.Data);
        this.learnEvents(list);
        if (/^\/lc\/AD009$/.test(pathname)) this.trackLive(list);
        return true;
    }

    /**
     * The live list as a whole: every live match of the sports read is remembered with its latest score, and one that was
     * listed live and is gone from two lists (`confirmMs` apart), `inferAfterMs` or more after its kickoff, has ended.
     */
    trackLive(list) {
        const at = this.now();
        const listed = new Set();
        for (const raw of list) {
            const info = listEvent(raw);
            if (!info || info.state !== EVENT_LIVE) continue;
            listed.add(info.id);
            if (!this.wants(info.sportId)) continue;
            const result = this.results.get(info.id);
            if (result && result.inferred !== true) continue; // the socket said it ended: the list is behind
            if (result) this.withdraw(info.id, { track: false }); // guessed finished, yet live: the guess goes; tracked again below
            const known = this.live.get(info.id);
            if (!known || known.score !== info.score) this.dirty = true; // what is saved of the live matches: who, and the score
            // A change since a recent list (not one read back from the file hours later) that the socket should have announced
            if (known?.score && info.score && known.score !== info.score && at - known.seenAt <= RECENT_LIST_MS) this.unannounced++;
            this.live.set(info.id, {
                ...known, ...Object.fromEntries(Object.entries(info).filter(([, v]) => v !== null)),
                firstSeenAt: known?.firstSeenAt ?? at, seenAt: at, missingSince: null, held: false,
            });
        }
        for (const [id, e] of this.live) {
            if (listed.has(id)) continue;
            if (this.results.has(id)) {
                this.live.delete(id);
                this.dirty = true;
                continue;
            }
            if (this.leftOut?.(e)) { // no real match (a copy for corners or cards...): its result would never be shown
                this.live.delete(id);
                this.dirty = true;
                continue;
            }
            e.missingSince ??= at;
            const kickoff = e.kickoffMs ?? e.firstSeenAt;
            if (this.inferAfterMs === null || at - e.missingSince < this.confirmMs || at - kickoff < this.inferAfterMs) continue;
            // The socket's own word on the match: it covers it, and its score may be newer than the list's
            const heard = this.heard.get(id);
            const lastLive = Math.max(e.seenAt, heard?.at ?? 0);
            e.held = at - lastLive < HOLD_MAX_MS && this.waitsForSocket(e, heard, lastLive, at);
            if (e.held) continue;
            const fromSocket = Boolean(heard?.score) && heard.at > e.seenAt;
            const score = fromSocket ? heard.score : e.score;
            if (score) this.infer(e, at, score, fromSocket ? heard.at : e.seenAt);
        }
        while (this.live.size > this.maxEvents) this.live.delete(this.live.keys().next().value);
    }

    /** A live match that left the live list: a result with the score it last showed (`seenAt`), marked as a guess. */
    infer(e, at, score, seenAt) {
        const result = {
            id: e.id, ...this.describe(e.id, e), score, detail: score, periods: {}, period: null, finishedAt: iso(at),
            corrections: 0, messages: 0, seq: 0, updatedAt: null, inferred: true, scoreSeenAt: iso(seenAt),
        };
        this.results.set(e.id, result);
        this.live.delete(e.id);
        this.inferred++;
        this.change(result, {});
    }

    /**
     * A guess the match proved wrong: it is live again. The result goes (a reader that took it gets the real one, by the
     * same id, when the match ends), and the match is tracked again - as seen live now (`track`), unless the caller does it.
     */
    withdraw(id, { track = true } = {}) {
        const r = this.results.get(id);
        if (r?.inferred !== true) return false;
        this.results.delete(id);
        if (track) {
            const at = this.now();
            this.live.set(id, {
                ...this.events.get(id), id, sportId: r.sportId, leagueId: r.leagueId, countryId: r.countryId, homeId: r.homeId,
                awayId: r.awayId, home: r.home, away: r.away, league: r.league, kickoffMs: Date.parse(r.kickoff ?? '') || null,
                score: r.score, firstSeenAt: at, seenAt: at, missingSince: null, held: false,
            });
        }
        this.withdrawn++;
        this.dirty = true;
        this.onChange?.();
        return true;
    }

    /**
     * Whether a match gone from the live list (`e`) is the socket's to announce, not guessed yet. While the socket listens:
     * if it covers the match (`heard`) and has listened since the match was last live - it would have said had the match
     * ended - or if it has only just begun to listen again after a gap (resumeGraceMs: it may yet speak of the match). In a
     * gap: for gapWaitMs from the gap's start or the match's leaving the list, whichever is later - the socket is usually
     * back by then, and the rules above decide.
     */
    waitsForSocket(e, heard, lastLive, at) {
        const gap = this.gapSince(at);
        if (gap !== null) return at - Math.max(gap, e.missingSince) < this.gapWaitMs;
        return (Boolean(heard) && this.listeningSince <= lastLive) || at - this.listeningSince < this.resumeGraceMs;
    }

    /**
     * When the gap the socket is in began - null while it listens: updates coming, none missing for SOCKET_GAP_MS since
     * listeningSince. A match that ended in a gap was never announced.
     */
    gapSince(at = this.now()) {
        if (this.listeningSince === null) return this.gapAt; // socketGap(), or the start: nothing heard since
        return at - this.lastUpdateAt > SOCKET_GAP_MS ? this.lastUpdateAt : null; // or silent since its last update
    }

    /**
     * A gap in what the socket hears, as proxy.js knows of one: the socket that brings the updates closed, the network went,
     * the session page broke. Matches that leave the live list wait for it to come back (gapWaitMs), then the rules of
     * waitsForSocket decide; the next update ends the gap.
     */
    socketGap() {
        if (this.listeningSince === null) return; // in one already: it began earlier
        this.gapAt = this.gapSince() ?? this.now();
        this.listeningSince = null;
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

    /**
     * Whether a result is shown: of a sport read (with SPORTS, its sport must be known), and of a real match - not left out
     * (`leftOut`: a copy of a league for special markets, whose score counts corners or cards; a simulated league; e-sports).
     */
    shows(r) {
        return this.ofSportRead(r) && !this.leftOut?.(r);
    }

    /** Whether a result is of a sport read (with SPORTS, its sport must be known). */
    ofSportRead(r) {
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
                const at = this.now();
                if (this.listeningSince === null || at - this.lastUpdateAt > SOCKET_GAP_MS) this.listeningSince = at; // after a gap
                this.lastUpdateAt = at;
                this.unannounced = 0;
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

    /**
     * One event's update. Only a finished one (AI 3) makes or changes a result; a live one (AI 2) says the socket covers
     * the match - and that it has not ended, should it have been guessed finished.
     */
    update(u) {
        const id = int(u?.AA);
        const status = int(u?.AI);
        if (id === null || this.unwanted.has(id)) return false;
        if (status === EVENT_LIVE) return this.heardLive(id, text(u.AB));
        if (status !== EVENT_FINISHED) return false;
        const score = text(u.AB);
        if (!score) return false;
        const detail = text(u.AD) ?? score;
        const seen = { score, detail, periods: periodScores(detail), period: text(u.AF) };
        const known = this.live.get(id);
        this.live.delete(id); // announced: no need to wait for it to leave the live list
        this.heard.delete(id);
        const result = this.results.get(id);
        if (!result) {
            const at = this.now();
            const fresh = {
                id, ...this.describe(id, known), ...seen, finishedAt: iso(at), corrections: 0, messages: 1, seq: 0, updatedAt: null,
            };
            this.results.set(id, fresh);
            this.change(fresh, {});
            return true;
        }
        result.messages++;
        if (result.inferred) { // the guess meets the real thing
            this.inferredConfirmed++;
            if (result.score !== score) this.inferredWrong++;
            this.change(result, { ...seen, inferred: false, scoreSeenAt: null });
            return true;
        }
        if (result.score === score && result.detail === detail && result.period === seen.period) return false;
        result.corrections++;
        this.change(result, seen);
        return true;
    }

    /** The socket's live update of a match: remembered (the newest first kept), and a guess that it had ended withdrawn. */
    heardLive(id, score) {
        const known = this.heard.get(id);
        this.heard.delete(id); // re-inserted: the map stays in the order matches were last heard of
        this.heard.set(id, { at: this.now(), score: score ?? known?.score ?? null });
        if (this.heard.size > this.maxEvents) this.heard.delete(this.heard.keys().next().value);
        return this.withdraw(id);
    }

    /** Names and kickoff of an event, as far as a match list said (`fallback`: what else is known of it). */
    describe(id, fallback = null) {
        const e = this.events.get(id) ?? fallback;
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
        this.onChange?.();
    }

    // -- output ---------------------------------------------------------------------------------------------------

    /**
     * Results changed after `since` (a `next` of an earlier answer; 0 for all kept), oldest change first, at most
     * `limit`, optionally of one sport (and only of the sports read), without the inferred ones (inferred false). A result changes when it first comes, when it gets names it was missing and
     * when the site corrects its score: the same `id` then comes again, newer. `next` is what to pass as `since` to
     * continue; `reset` says `since` is beyond anything this book numbered (its file was lost): all kept results follow.
     * `names` ({ sports, countries, leagues, teams }: Maps, each optional, as proxy.js siteNames gives them) adds the
     * country and the league's and teams' names as the site shows them; the names the match lists gave stand in.
     */
    read({ since = 0, limit = 500, sportId = null, inferred = true, names = {} } = {}) {
        this.prune();
        const reset = since > this.seq;
        const from = reset ? 0 : since;
        const changed = [...this.results.values()]
            .filter((r) => r.seq > from && (sportId === null || r.sportId === sportId) && (inferred || r.inferred !== true) && this.shows(r))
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
        const { id, sportId, sport, leagueId, league, countryId, homeId, home, awayId, away, kickoff, inferred, scoreSeenAt, ...rest } = r;
        return {
            id,
            sportId: e.sportId, sport: shown.sport ?? sport ?? null, leagueId: e.leagueId, league: shown.league, countryId: e.countryId,
            country: shown.country, homeId: e.homeId, home: shown.home, awayId: e.awayId, away: shown.away, kickoff: kickoff ?? null, ...rest,
            inferred: inferred === true, scoreSeenAt: scoreSeenAt ?? null,
        };
    }

    /** Results and events older than keepMs (by kickoff, else by when they were seen) are dropped - at most every 30 s, so reads stay cheap. */
    prune({ force = false } = {}) {
        const now = this.now();
        if (!force && now - this.pruneAt < PRUNE_EVERY_MS) return;
        this.pruneAt = now;
        const cutoff = now - this.keepMs;
        for (const [id, e] of this.live) {
            if ((e.kickoffMs ?? e.firstSeenAt) < Math.max(cutoff, now - LIVE_MAX_AGE_MS)) { // never ended in sight
                this.live.delete(id);
                this.dirty = true;
            }
        }
        for (const [id, r] of this.results) {
            const at = Date.parse(r.kickoff ?? r.finishedAt);
            if (at < cutoff) {
                this.results.delete(id);
                this.dirty = true;
            }
        }
        for (const [id, e] of this.events) if ((e.kickoffMs ?? e.seenAt) < cutoff && !this.results.has(id)) this.events.delete(id);
        for (const [id, h] of this.heard) { // in the order last heard of: the oldest first
            if (now - h.at <= LIVE_MAX_AGE_MS) break;
            this.heard.delete(id);
        }
    }

    snapshot({ enabled }) {
        const ofSports = [...this.results.values()].filter((r) => this.ofSportRead(r));
        const leftOut = {}; // why -> how many: kept, never shown - no real matches
        const results = ofSports.filter((r) => {
            const why = this.leftOut?.(r) ?? null;
            if (why) leftOut[why] = (leftOut[why] ?? 0) + 1;
            return !why;
        });
        return {
            enabled,
            results: results.length,
            // Kept but not shown (with SPORTS): no list has shown their match yet, so their sport is not known
            ofUnknownSport: this.results.size - ofSports.length,
            leftOut,
            withoutNames: results.filter((r) => r.home === null).length,
            corrected: results.filter((r) => r.corrections > 0).length,
            lastSeq: this.seq,
            lastResultAt: iso(this.lastResultAt),
            lastUpdateAt: iso(this.lastUpdateAt),
            lastListAt: iso(this.lastListAt),
            knownEvents: this.events.size,
            // The live list tracked: matches live now, results made from it and how many of those the socket confirmed or corrected
            live: { tracked: this.live.size, inferring: this.inferAfterMs !== null, inferred: this.inferred,
                confirmed: this.inferredConfirmed, wrong: this.inferredWrong, waiting: results.filter((r) => r.inferred === true).length,
                unannounced: this.unannounced,
                // Gone from the live list, not guessed: the socket covers them and has listened since - it will say how they ended
                held: [...this.live.values()].filter((e) => e.held && e.missingSince !== null).length,
                withdrawn: this.withdrawn, listening: this.gapSince() === null },
            keepHours: this.keepMs / 3_600_000,
            errors: this.errors,
            lastError: this.lastError && { ...this.lastError, at: iso(this.lastError.at) },
            file: this.file,
            savedAt: iso(this.savedAt),
        };
    }

    // -- file -----------------------------------------------------------------------------------------------------

    /** The file's contents, or the reason it can't be read ('missing' for a file that is not there). */
    readFile(file) {
        try {
            const data = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (!Array.isArray(data?.results)) return { error: 'unexpected format' };
            return { data };
        } catch (err) {
            return { error: err.code === 'ENOENT' ? 'missing' : err.message };
        }
    }

    /**
     * Reads RESULTS_FILE - or, when that is broken or missing, the copy of the file before it (the last save keeps one). Never
     * throws: no usable file means no results yet. The live matches it saved are tracked again, so a match that ended
     * while the proxy was down is found once the live list is read.
     */
    load() {
        if (!this.file) return null;
        let used = this.file;
        let { data, error } = this.readFile(this.file);
        if (!data) {
            if (error !== 'missing') this.logger.warn(`[results] ignoring ${this.file}: ${error}`);
            const backup = this.readFile(`${this.file}.bak`);
            if (!backup.data) return null;
            ({ data } = backup);
            used = `${this.file}.bak`;
            this.logger.warn(`[results] read the copy before it instead: ${used} (saved ${data.savedAt ?? '?'})`);
        }
        for (const r of data.results) if (int(r?.id) !== null && int(r.seq) !== null && this.wants(int(r.sportId))) this.results.set(r.id, r);
        for (const e of Array.isArray(data.live) ? data.live : []) {
            if (int(e?.id) !== null && !this.results.has(e.id) && this.wants(int(e.sportId)) && typeof e.seenAt === 'number') {
                this.live.set(e.id, { ...e, missingSince: null });
            }
        }
        this.seq = Math.max(int(data.seq) ?? 0, ...[...this.results.values()].map((r) => r.seq));
        this.prune({ force: true });
        this.dirty = false;
        return { file: used, results: this.results.size, live: this.live.size };
    }

    /**
     * Writes RESULTS_FILE when something changed (or `force`): to a temporary file, flushed to disk, then renamed over the
     * file - so a crash never leaves half a file - after the file it replaces is kept as RESULTS_FILE.bak, which load() falls
     * back on should the file ever be unreadable.
     */
    save({ force = false } = {}) {
        if (!this.file || (!this.dirty && !force)) return false;
        this.prune({ force: true });
        const at = this.now();
        const body = JSON.stringify({
            savedAt: iso(at), seq: this.seq, results: [...this.results.values()],
            live: [...this.live.values()].map(({ missingSince, held, ...e }) => e),
        });
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        const tmp = `${this.file}.${process.pid}.tmp`;
        const fd = fs.openSync(tmp, 'w');
        try {
            fs.writeSync(fd, body);
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        try {
            fs.renameSync(this.file, `${this.file}.bak`);
        } catch (err) {
            if (err.code !== 'ENOENT') this.logger.warn(`[results] could not keep the last file as ${this.file}.bak: ${err.message}`);
        }
        fs.renameSync(tmp, this.file);
        this.dirty = false;
        this.savedAt = at;
        return true;
    }
}
