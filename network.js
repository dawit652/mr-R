// Whether the site can be reached from this server at all, so that the proxy recovers by itself after its network (or the
// site) goes down: while the site cannot be reached, background calls and session rebuilds wait instead of failing over and
// over (and a new browser being launched over failures that are not Chrome's), and the moment it can be reached again,
// everything picks up at once rather than after the longest of its backoffs (proxy.js: network.onDown, network.onUp).
//
// A check is a TCP connection to the API's host and port - its name lookup included - closed as soon as it is made: no
// request is sent, so the site sees no call. Checks run every `everyMs`, sooner after a failed one and every `downEveryMs`
// while the site cannot be reached, and at once when the proxy sees a sign of trouble (check(): a socket of the session
// page closed, a warmup failed). "down" takes `failuresToDown` failed checks in a row, and only once a check has worked
// in this run: a server that reaches the site only through its proxies is never taken for one that lost its network. A
// session page that loads (sawTraffic) outranks the checks: one while they say "down" means they are wrong on this server,
// and they are not believed again until one works. (A single API answer is no such proof: Chrome may serve one from its
// own cache while the network is down.)

import net from 'node:net';

const WORDS = {
    ENOTFOUND: 'its name does not resolve',
    EAI_AGAIN: 'the name lookup got no answer',
    ECONNREFUSED: 'connection refused',
    ECONNRESET: 'connection reset',
    ETIMEDOUT: 'connection timed out',
    EHOSTUNREACH: 'host unreachable',
    ENETUNREACH: 'network unreachable',
    ENETDOWN: 'network down',
    EADDRNOTAVAIL: 'no local address to connect from',
};

/** An error of net.connect in a few words, without the addresses its message carries. */
export function describeConnectError(err) {
    const code = err?.code;
    if (!code) return String(err?.message || err || 'failed').replace(/\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g, '').trim() || 'failed';
    return WORDS[code] ? `${code}: ${WORDS[code]}` : code;
}

/** One TCP connection to host:port, closed at once: resolves { ok, ms, error }. Never rejects. */
export function tcpProbe(host, port, timeoutMs) {
    return new Promise((resolve) => {
        const t0 = Date.now();
        let finished = false;
        let socket = null;
        const finish = (error) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            socket?.destroy();
            resolve({ ok: !error, ms: Date.now() - t0, error: error || null });
        };
        const timer = setTimeout(() => finish(`no connection within ${Math.round(timeoutMs / 100) / 10}s`), timeoutMs);
        try {
            socket = net.connect({ host, port });
            socket.once('connect', () => finish(null));
            socket.once('error', (err) => finish(describeConnectError(err)));
        } catch (err) {
            finish(describeConnectError(err));
        }
    });
}

export class NetworkWatch {
    /**
     * host, port: where to connect. everyMs: between checks while the site can be reached (0: no checks - the watch is off,
     * says "up" to every check() and never "down"). downEveryMs: after a failed check, and while down. failuresToDown:
     * failed checks in a row that make "down". probe(host, port, timeoutMs): tcpProbe unless a test passes its own.
     */
    constructor({ host, port, everyMs = 30_000, downEveryMs = 5_000, timeoutMs = 5_000, failuresToDown = 2, probe = tcpProbe, now = Date.now }) {
        this.host = host;
        this.port = port;
        this.everyMs = everyMs;
        this.downEveryMs = everyMs ? Math.min(downEveryMs, everyMs) : downEveryMs;
        this.timeoutMs = timeoutMs;
        this.failuresToDown = failuresToDown;
        this.probe = probe;
        this.now = now;
        this.state = 'unknown';  // unknown (no check has worked yet, or the checks are not believed) | up | down
        this.everOk = false;     // a check has worked in this run (and the site did not answer while they failed since)
        this.reached = false;    // the site was reached in this run: by a check, or by a page of its that loaded
        this.checks = 0;
        this.failures = 0;
        this.failuresInARow = 0;
        this.firstFailAt = 0;    // the first failed check of the current run of failures
        this.lastOkAt = 0;
        this.lastFailAt = 0;
        this.lastError = null;
        this.lastMs = null;      // how long the last check took
        this.downSince = 0;
        this.outages = 0;
        this.lastOutage = null;  // { from, to, ms, how }
        this.lastTrafficAt = 0;
        this.lastTrialAt = 0;    // proxy.js: its last try of the site while the checks said down
        this.running = null;     // the check under way, shared by every caller
        this.timer = null;
        this.stopped = true;
        this.onDown = null;      // ({ since, error }) when the site cannot be reached any more
        this.onUp = null;        // ({ since, downMs, how, atStart }) when it can be reached again after it could not
    }

    get enabled() {
        return this.everyMs > 0;
    }

    get down() {
        return this.state === 'down';
    }

    /** Whether a failed check means anything: one has worked in this run, and the site did not answer while they failed since. */
    get believed() {
        return this.enabled && this.everOk;
    }

    /** Checks at once, then every everyMs. */
    start() {
        if (!this.enabled) return;
        this.stopped = false;
        this.schedule(0);
    }

    stop() {
        this.stopped = true;
        clearTimeout(this.timer);
        this.timer = null;
    }

    schedule(ms) {
        clearTimeout(this.timer);
        this.timer = null;
        if (this.stopped) return;
        this.timer = setTimeout(() => {
            this.timer = null;
            this.check();
        }, ms);
        this.timer.unref?.();
    }

    /** Checks now - or joins the check under way. Resolves true when the site could be reached (always, when off). */
    check() {
        if (!this.enabled) return Promise.resolve(true);
        if (this.running) return this.running;
        this.running = (async () => {
            let result;
            try {
                result = await this.probe(this.host, this.port, this.timeoutMs);
            } catch (err) {
                result = { ok: false, error: describeConnectError(err) };
            }
            this.running = null;
            this.record(result);
            this.schedule(this.failuresInARow ? this.downEveryMs : this.everyMs);
            return Boolean(result.ok);
        })();
        return this.running;
    }

    /** The outcome of one check: { ok, ms, error }. */
    record({ ok, ms = null, error = null }) {
        const at = this.now();
        this.checks++;
        this.lastMs = ms;
        if (ok) {
            const wasDown = this.state === 'down';
            // Started without the site in reach: no outage seen, but everything waiting on its retries goes on now as well.
            const atStart = !wasDown && !this.reached && this.failuresInARow >= this.failuresToDown;
            const since = this.downSince || this.firstFailAt;
            this.state = 'up';
            this.everOk = true;
            this.reached = true;
            this.failuresInARow = 0;
            this.firstFailAt = 0;
            this.lastOkAt = at;
            if (wasDown || atStart) this.recovered(since, at, 'check', atStart);
            return;
        }
        this.failures++;
        this.failuresInARow++;
        if (this.failuresInARow === 1) this.firstFailAt = at;
        this.lastFailAt = at;
        this.lastError = error || 'failed';
        if (this.state === 'up' && this.failuresInARow >= this.failuresToDown) {
            this.state = 'down';
            this.downSince = this.firstFailAt;
            this.call(this.onDown, { since: this.downSince, error: this.lastError });
        }
    }

    /** The site answered (a session page loaded): while the checks say down, they are wrong here - not believed until one works. */
    sawTraffic(how = 'the site answered') {
        const at = this.now();
        this.lastTrafficAt = at;
        this.reached = true;
        if (this.state !== 'down') return;
        const since = this.downSince;
        this.state = 'unknown';
        this.everOk = false; // "down" again only after a check has worked
        this.recovered(since, at, how, false);
    }

    recovered(since, at, how, atStart) {
        const downMs = since ? Math.max(0, at - since) : 0;
        if (!atStart) {
            this.outages++;
            this.lastOutage = { from: since, to: at, ms: downMs, how };
        }
        this.downSince = 0;
        this.call(this.onUp, { since, downMs, how, atStart });
    }

    call(fn, info) {
        try {
            fn?.(info);
        } catch { /* a handler's trouble is its own; the watch goes on */ }
    }

    snapshot() {
        const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
        const now = this.now();
        return {
            enabled: this.enabled,
            state: this.state,
            target: `${this.host}:${this.port}`,
            everySec: this.everyMs / 1000,
            checks: this.checks,
            failures: this.failures,
            failuresInARow: this.failuresInARow,
            lastOkAt: iso(this.lastOkAt),
            lastFailAt: iso(this.lastFailAt),
            lastError: this.lastError,
            lastMs: this.lastMs,
            downSince: iso(this.downSince),
            downForSec: this.downSince ? Math.round((now - this.downSince) / 1000) : null,
            outages: this.outages,
            lastOutage: this.lastOutage && {
                from: iso(this.lastOutage.from), to: iso(this.lastOutage.to), sec: Math.round(this.lastOutage.ms / 1000), endedBy: this.lastOutage.how,
            },
            // false: no check has worked in this run (or the site answered while they failed) - they cannot say "down"
            checksBelieved: this.everOk,
        };
    }
}
