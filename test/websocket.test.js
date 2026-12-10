import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { decodeFrame, socketLabel, SocketLog } from '../websocket.js';

const binary = (...parts) => ({ opcode: 2, payloadData: Buffer.concat(parts.map((p) => Buffer.from(p))).toString('base64') });
const json = { events: { a: { id: 'a', odds: [1.5, 3.2] } } };
const text = JSON.stringify(json);

test('text frames: JSON is passed through as is, anything else stays text', () => {
    assert.deepEqual(decodeFrame({ opcode: 1, payloadData: text }), { kind: 'json', body: text, bytes: text.length });
    assert.equal(decodeFrame({ opcode: 1, payloadData: 'hello' }).kind, 'text');
    assert.equal(decodeFrame({ opcode: 1, payloadData: '' }).kind, 'text');
});

test('binary frames: gzip (also after a flag byte), zlib, and UTF-8 after a flag byte', () => {
    const gzip = zlib.gzipSync(text);
    for (const frame of [binary([1], gzip), binary(gzip), binary(zlib.deflateSync(text)), binary([0], text), binary(text)]) {
        assert.deepEqual(decodeFrame(frame), { kind: 'json', body: text, bytes: text.length });
    }
});

test('binary frames that cannot be decoded are kept as base64', () => {
    const raw = Buffer.from([0xff, 0xfe, 0x80, 0x81, 0x00]);
    assert.deepEqual(decodeFrame(binary(raw)), { kind: 'binary', body: raw.toString('base64'), bytes: raw.length });
});

test('a message that decompresses beyond 16 MB is not decompressed', () => {
    const bomb = zlib.gzipSync(Buffer.alloc(17 * 1024 * 1024));
    assert.equal(decodeFrame(binary([1], bomb)).kind, 'binary');
});

test('frames without data are ignored', () => {
    assert.equal(decodeFrame({ opcode: 8, payloadData: '' }), null);
    assert.equal(decodeFrame(), null);
});

test('socket addresses lose their query string', () => {
    assert.equal(socketLabel('wss://sp.example.com/uws-player?compress=1&token=secret'), 'wss://sp.example.com/uws-player');
    assert.equal(socketLabel('ws://127.0.0.1:9911/feed'), 'ws://127.0.0.1:9911/feed');
    assert.equal(socketLabel('not a url?x=1'), 'not a url');
});

const entries = (page) => JSON.parse(page.json);

test('the log numbers entries and reads them from a cursor', () => {
    const log = new SocketLog({ maxBytes: 1024 * 1024 });
    log.opened('s1', 'wss://feed.example/ws?token=x');
    log.received('s1', { opcode: 1, payloadData: text });
    log.received('s1', { opcode: 1, payloadData: 'plain' });
    log.received('s1', binary([0xff, 0xfe]));
    log.closed('s1');

    const all = log.read();
    assert.deepEqual({ oldest: all.oldest, next: all.next, gap: all.gap, more: all.more, count: all.count }, { oldest: 1, next: 5, gap: false, more: false, count: 5 });
    const [opened, message, plain, raw, closed] = entries(all);
    assert.deepEqual([opened.seq, opened.socket, opened.event], [1, 'wss://feed.example/ws', 'opened']);
    assert.deepEqual(message.data, json);
    assert.equal(plain.text, 'plain');
    assert.equal(raw.base64, Buffer.from([0xff, 0xfe]).toString('base64'));
    assert.equal(closed.event, 'closed');
    assert.ok(!Number.isNaN(Date.parse(message.at)));

    const rest = log.read({ since: 2 });
    assert.deepEqual(entries(rest).map((e) => e.seq), [3, 4, 5]);
    const page = log.read({ since: 1, limit: 2 });
    assert.deepEqual([entries(page).map((e) => e.seq), page.next, page.more], [[2, 3], 3, true]);
    assert.deepEqual(log.read({ since: 5 }).count, 0);
});

test('the oldest entries are dropped beyond maxBytes, the newest always kept, and readers told about the gap', () => {
    const log = new SocketLog({ maxBytes: 300 });
    log.opened('s', 'ws://x/feed');
    for (let i = 0; i < 10; i++) log.received('s', { opcode: 1, payloadData: JSON.stringify({ i, pad: 'x'.repeat(40) }) });
    assert.ok(log.bytes <= 300 && log.dropped > 0);
    const page = log.read();
    assert.equal(page.gap, true);
    assert.equal(entries(page).at(-1).data.i, 9);
    assert.equal(log.read({ since: page.oldest - 1 }).gap, false);

    log.received('s', { opcode: 1, payloadData: JSON.stringify({ big: 'y'.repeat(1000) }) });
    assert.equal(log.entries.length, 1); // larger than maxBytes on its own, still kept
    assert.equal(entries(log.read({ since: log.seq - 1 }))[0].data.big.length, 1000);
});

test('the socket filter skips entries but still moves the cursor', () => {
    const log = new SocketLog({ maxBytes: 1024 * 1024 });
    log.opened('a', 'ws://x/odds');
    log.opened('b', 'ws://x/chat');
    log.received('a', { opcode: 1, payloadData: '{"n":1}' });
    log.received('b', { opcode: 1, payloadData: '{"n":2}' });
    const page = log.read({ socket: '/odds' });
    assert.deepEqual(entries(page).map((e) => e.seq), [1, 3]);
    assert.equal(page.next, 4);
});

test('frames of a socket opened before recording started are kept as "unknown"', () => {
    const log = new SocketLog({ maxBytes: 1024 });
    log.received('late', { opcode: 1, payloadData: '{"ok":true}' });
    assert.equal(entries(log.read())[0].socket, 'unknown');
});

test('summary: open sockets, last activity, messages, buffer', () => {
    const log = new SocketLog({ maxBytes: 1024 * 1024 });
    log.opened('a', 'ws://x/odds?t=1');
    log.received('a', { opcode: 1, payloadData: '{}' });
    log.opened('b', 'ws://x/old');
    log.closed('b');
    const { lastActivityAt, ...rest } = log.summary();
    assert.deepEqual(rest, { open: ['ws://x/odds'], messages: 1, lastSeq: 4, kept: 4, bufferMb: 0, dropped: 0 });
    assert.ok(Math.abs(Date.now() - lastActivityAt) < 1000);
});

test('activity: a socket opening or a message counts, a socket closing does not', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
    const log = new SocketLog({ maxBytes: 1024 * 1024 });
    assert.equal(log.lastActivityAt, 0);
    log.opened('a', 'ws://x/feed');
    assert.equal(log.lastActivityAt, 1_000);
    t.mock.timers.tick(5_000);
    log.received('a', { opcode: 1, payloadData: '{"n":1}' });
    assert.equal(log.lastActivityAt, 6_000);
    t.mock.timers.tick(5_000);
    log.received('a', { opcode: 8, payloadData: '' }); // no data
    log.closed('a');
    assert.equal(log.lastActivityAt, 6_000);
});
