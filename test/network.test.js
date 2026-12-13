import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { NetworkWatch, describeConnectError, tcpProbe } from '../network.js';

/** A watch whose checks answer what `outcomes` says next (true / false), on a clock the test moves. */
function watchWith({ failuresToDown = 2, everyMs = 30_000 } = {}) {
    const clock = { t: 1_000_000 };
    const outcomes = [];
    const events = [];
    const w = new NetworkWatch({
        host: 'api.example.test', port: 443, everyMs, failuresToDown, now: () => clock.t,
        probe: async () => {
            const ok = outcomes.shift();
            return ok ? { ok: true, ms: 12 } : { ok: false, ms: 5, error: 'ECONNREFUSED: connection refused' };
        },
    });
    w.onDown = (info) => events.push(['down', info]);
    w.onUp = (info) => events.push(['up', info]);
    const step = async (ok, advanceMs = 5_000) => {
        clock.t += advanceMs;
        outcomes.push(ok);
        return w.check();
    };
    return { w, clock, events, step };
}

test('a check that works makes it "up"; two failed in a row make it "down", from the first of them', async () => {
    const { w, events, step } = watchWith();
    assert.equal(w.state, 'unknown');
    assert.equal(await step(true), true);
    assert.equal(w.state, 'up');
    const firstFailAt = w.now() + 5_000;
    assert.equal(await step(false), false);
    assert.equal(w.state, 'up', 'one failed check is not an outage');
    assert.equal(events.length, 0);
    await step(false);
    assert.equal(w.state, 'down');
    assert.equal(w.down, true);
    assert.deepEqual(events, [['down', { since: firstFailAt, error: 'ECONNREFUSED: connection refused' }]]);
    await step(false);
    assert.equal(events.length, 1, 'onDown once per outage');
    assert.equal(w.snapshot().downForSec, 10);
});

test('back up: onUp with how long it was down, counted as an outage', async () => {
    const { w, events, step } = watchWith();
    await step(true);
    const since = w.now() + 5_000;
    await step(false);
    await step(false);
    await step(false, 60_000);
    await step(true, 30_000);
    assert.equal(w.state, 'up');
    assert.deepEqual(events.at(-1), ['up', { since, downMs: 95_000, how: 'check', atStart: false }]);
    const snap = w.snapshot();
    assert.equal(snap.outages, 1);
    assert.equal(snap.lastOutage.sec, 95);
    assert.equal(snap.lastOutage.endedBy, 'check');
    assert.equal(snap.downSince, null);
    assert.equal(snap.failuresInARow, 0);
    assert.equal(snap.failures, 3);
});

test('a start without the site in reach is no outage (the checks may never work here) - but its end wakes everything', async () => {
    const { w, events, step } = watchWith();
    for (let i = 0; i < 5; i++) await step(false);
    assert.equal(w.state, 'unknown', 'never "down" before a check has worked in this run');
    assert.equal(w.down, false);
    assert.equal(events.length, 0);
    assert.equal(w.snapshot().checksBelieved, false);
    await step(true);
    assert.equal(w.state, 'up');
    assert.equal(events.length, 1);
    assert.equal(events[0][0], 'up');
    assert.equal(events[0][1].atStart, true);
    assert.equal(events[0][1].downMs, 25_000);
    assert.equal(w.snapshot().outages, 0);
    assert.equal(w.snapshot().checksBelieved, true);
});

test('the checks fail from the start but the site answers: a check that works later wakes nothing', async () => {
    const { w, events, step } = watchWith();
    for (let i = 0; i < 3; i++) await step(false);
    w.sawTraffic('a session page loaded');
    await step(true);
    assert.equal(w.state, 'up');
    assert.equal(events.length, 0);
});

test('one failed check at the start, then a good one: nothing to wake', async () => {
    const { events, step } = watchWith();
    await step(false);
    await step(true);
    assert.equal(events.length, 0);
});

test('the site answers while the checks say down: they are wrong here, and not believed until one works', async () => {
    const { w, events, step } = watchWith();
    await step(true);
    await step(false);
    await step(false);
    assert.equal(w.state, 'down');
    w.sawTraffic('a session page loaded');
    assert.equal(w.state, 'unknown');
    assert.equal(w.down, false);
    assert.equal(events.at(-1)[0], 'up');
    assert.equal(events.at(-1)[1].how, 'a session page loaded');
    for (let i = 0; i < 4; i++) await step(false);
    assert.equal(w.state, 'unknown', 'failing checks no longer say down');
    await step(true);
    assert.equal(w.state, 'up');
    assert.equal(events.filter(([kind]) => kind === 'up').length, 1, 'no second onUp: the site was reached all along');
    await step(false);
    await step(false);
    assert.equal(w.state, 'down', 'believed again once a check worked');
});

test('traffic while up changes nothing', async () => {
    const { w, events, step } = watchWith();
    await step(true);
    w.sawTraffic();
    assert.equal(w.state, 'up');
    assert.equal(events.length, 0);
    assert.ok(w.lastTrafficAt > 0);
});

test('callers at the same moment share one check', async () => {
    let probes = 0;
    let release;
    const w = new NetworkWatch({
        host: 'h', port: 1, probe: () => {
            probes++;
            return new Promise((resolve) => { release = () => resolve({ ok: true }); });
        },
    });
    const a = w.check();
    const b = w.check();
    release();
    assert.deepEqual(await Promise.all([a, b]), [true, true]);
    assert.equal(probes, 1);
    w.stop();
});

test('off (everyMs 0): never checks, always reachable, never down', async () => {
    let probes = 0;
    const w = new NetworkWatch({ host: 'h', port: 1, everyMs: 0, probe: async () => { probes++; return { ok: false }; } });
    w.start();
    assert.equal(await w.check(), true);
    assert.equal(probes, 0);
    assert.equal(w.down, false);
    assert.equal(w.snapshot().enabled, false);
});

test('a probe that throws is a failed check; a handler that throws does not stop the watch', async () => {
    const w = new NetworkWatch({ host: 'h', port: 1, failuresToDown: 1, probe: async () => { throw Object.assign(new Error('boom'), { code: 'ENETUNREACH' }); } });
    w.state = 'up';
    w.everOk = true;
    w.onDown = () => { throw new Error('handler trouble'); };
    assert.equal(await w.check(), false);
    assert.equal(w.state, 'down');
    assert.equal(w.lastError, 'ENETUNREACH: network unreachable');
    w.stop();
});

test('after a failed check the next comes sooner, and while down every downEveryMs', async () => {
    const delays = [];
    const outcomes = [true, false, false, true];
    const w = new NetworkWatch({ host: 'h', port: 1, everyMs: 30_000, downEveryMs: 5_000, probe: async () => ({ ok: outcomes.shift() }) });
    w.schedule = (ms) => delays.push(ms); // the timers themselves are not under test
    for (let i = 0; i < 4; i++) await w.check();
    assert.deepEqual(delays, [30_000, 5_000, 5_000, 30_000]);
});

test('describeConnectError: the code in plain words, never an address', () => {
    assert.equal(describeConnectError(Object.assign(new Error('getaddrinfo ENOTFOUND api.example.test'), { code: 'ENOTFOUND' })), 'ENOTFOUND: its name does not resolve');
    assert.equal(describeConnectError(Object.assign(new Error('connect ECONNREFUSED 192.0.2.7:443'), { code: 'ECONNREFUSED' })), 'ECONNREFUSED: connection refused');
    assert.equal(describeConnectError(Object.assign(new Error('x'), { code: 'EWEIRD' })), 'EWEIRD');
    assert.equal(describeConnectError(new Error('connect to 192.0.2.7:443 failed')), 'connect to  failed');
});

test('tcpProbe: a listening port answers, a closed one refuses', async () => {
    const server = net.createServer((socket) => socket.destroy());
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const open = await tcpProbe('127.0.0.1', port, 2_000);
    assert.equal(open.ok, true);
    assert.equal(open.error, null);
    await new Promise((resolve) => server.close(resolve));
    const closed = await tcpProbe('127.0.0.1', port, 2_000);
    assert.equal(closed.ok, false);
    assert.match(closed.error, /^ECONNREFUSED/);
});

test('believed: only once a check has worked, and not after the site answered while they failed', async () => {
    const { w, step } = watchWith();
    assert.equal(w.believed, false);
    await step(false);
    assert.equal(w.believed, false, 'failing from the start (a server that reaches the site through proxies only)');
    await step(true);
    assert.equal(w.believed, true);
    await step(false);
    await step(false);
    w.sawTraffic();
    assert.equal(w.believed, false);
    assert.equal(new NetworkWatch({ host: 'h', port: 1, everyMs: 0 }).believed, false, 'off: never');
});
