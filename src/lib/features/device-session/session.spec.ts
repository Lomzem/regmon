import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	HEADER_CLIENT_ID,
	HEADER_SNAPSHOT_CAPTURED_AT,
	HEADER_SNAPSHOT_SEQ,
	encodeSnapshotBase64,
	encodeSseEvent,
	type StreamEvent
} from '$lib/contracts/device-api';
import { EVENT_MAX_GLOBAL, EVENT_MAX_PER_ADDRESS, EventStore } from './events.svelte';
import { FrameStore } from './frame.svelte';
import { LOG_MAX_LINES, LogStore } from './log.svelte';
import {
	ServerClientError,
	fetchDeviceSnapshot,
	fetchServerHealth,
	openDeviceStream,
	writeNetworkRegister
} from './server-client';
import { createDeviceSession, formatTargetSearch, type DeviceSession } from './session.svelte';
import { formatLifecycleLabel } from './status-labels';
import { formatTimestampMs } from './time';

interface StreamConnection {
	readonly url: URL;
	isClosed(): boolean;
	sendRaw(chunk: string): void;
	sendEvent(event: StreamEvent): void;
	close(): void;
}

interface RecordedWriteRequest {
	readonly body: string;
	readonly clientId: string | null;
	readonly contentType: string | null;
}

interface MockApiServer {
	readonly baseUrl: string;
	readonly snapshotRequests: Array<{ readonly url: URL; readonly ifNoneMatch: string | null }>;
	readonly streamRequests: URL[];
	readonly writeRequests: RecordedWriteRequest[];
	readonly streams: StreamConnection[];
	close(): Promise<void>;
}

interface MockApiHandlers {
	onHealth?: (req: IncomingMessage, res: ServerResponse) => void;
	onSnapshot?: (req: IncomingMessage, url: URL, res: ServerResponse) => void;
	onStream?: (conn: StreamConnection, res: ServerResponse) => void;
	onWrite?: (request: RecordedWriteRequest, res: ServerResponse) => void;
}

function readRequestBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve) => {
		const chunks: Buffer[] = [];
		req.on('data', (chunk: Buffer) => chunks.push(chunk));
		req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
	});
}

async function startMockApiServer(handlers: MockApiHandlers = {}): Promise<MockApiServer> {
	const snapshotRequests: Array<{ readonly url: URL; readonly ifNoneMatch: string | null }> = [];
	const streamRequests: URL[] = [];
	const writeRequests: RecordedWriteRequest[] = [];
	const streams: StreamConnection[] = [];
	const openResponses = new Set<ServerResponse>();

	const server: Server = createServer((req, res) => {
		const url = new URL(req.url ?? '/', 'http://127.0.0.1');
		if (url.pathname === '/api/health') {
			if (handlers.onHealth) {
				handlers.onHealth(req, res);
				return;
			}
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ ok: true, writable: true }));
			return;
		}
		if (url.pathname === '/api/write') {
			void readRequestBody(req).then((body) => {
				const clientHeader = req.headers[HEADER_CLIENT_ID];
				const contentTypeHeader = req.headers['content-type'];
				const recorded: RecordedWriteRequest = {
					body,
					clientId: typeof clientHeader === 'string' ? clientHeader : null,
					contentType: typeof contentTypeHeader === 'string' ? contentTypeHeader : null
				};
				writeRequests.push(recorded);
				if (handlers.onWrite) {
					handlers.onWrite(recorded, res);
					return;
				}
				res.writeHead(404);
				res.end();
			});
			return;
		}
		if (url.pathname === '/api/snapshot') {
			const header = req.headers['if-none-match'];
			snapshotRequests.push({
				url,
				ifNoneMatch: typeof header === 'string' ? header : null
			});
			if (handlers.onSnapshot) {
				handlers.onSnapshot(req, url, res);
				return;
			}
			res.writeHead(404);
			res.end();
			return;
		}
		if (url.pathname === '/api/stream') {
			streamRequests.push(url);
			openResponses.add(res);
			let closed = false;
			res.on('close', () => {
				closed = true;
				openResponses.delete(res);
			});
			const conn: StreamConnection = {
				url,
				isClosed: () => closed,
				sendRaw(chunk: string) {
					if (!res.writableEnded) res.write(chunk);
				},
				sendEvent(event: StreamEvent) {
					if (!res.writableEnded) res.write(encodeSseEvent(event));
				},
				close() {
					if (!res.writableEnded) res.end();
				}
			};
			streams.push(conn);
			if (handlers.onStream) {
				handlers.onStream(conn, res);
				return;
			}
			res.writeHead(200, {
				'Content-Type': 'text/event-stream; charset=utf-8',
				'Cache-Control': 'no-cache'
			});
			return;
		}
		res.writeHead(404);
		res.end();
	});

	await new Promise<void>((resolve) => {
		server.listen(0, '127.0.0.1', () => resolve());
	});
	const address = server.address() as AddressInfo;

	return {
		baseUrl: `http://127.0.0.1:${address.port}`,
		snapshotRequests,
		streamRequests,
		writeRequests,
		streams,
		close: async () => {
			for (const res of openResponses) {
				if (!res.writableEnded) res.end();
			}
			openResponses.clear();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	};
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error('Timed out waiting for condition');
}

/** Polls on the I/O loop, for use while fake timers own `setTimeout`. */
async function waitForIo(predicate: () => boolean, maxTurns = 10_000): Promise<void> {
	for (let turn = 0; turn < maxTurns; turn += 1) {
		if (predicate()) return;
		await new Promise((resolve) => setImmediate(resolve));
	}
	throw new Error('Condition not met on the I/O loop');
}

function makeSnapshot(seed: number): Uint8Array {
	return Uint8Array.from({ length: 256 }, (_, index) => (index + seed) & 0xff);
}

interface RealDeviceStack {
	readonly url: string;
	readonly peerPort: number;
	close(): Promise<void>;
}

/**
 * Starts the real device server and an OGP peer in a Bun child. The peer answers `fpgara` at once
 * and acknowledges each register write after `ackDelayMs`.
 */
function startRealDeviceStack(timeoutMs: number, ackDelayMs: number): Promise<RealDeviceStack> {
	const root = process.cwd();
	const script = `
		import { startDeviceServer } from ${JSON.stringify(resolve(root, 'src/lib/features/device-server/http-server.ts'))};
		import { startMockOgpServer, ackFrame, printFrame, FPGARA_FIXTURE } from ${JSON.stringify(resolve(root, 'tools/ogp-peers.ts'))};
		const peer = startMockOgpServer((command, write) => {
			if (command === 'fpgara') { write(printFrame(1, FPGARA_FIXTURE)); write(ackFrame(1)); return; }
			const match = /^fpgarw 0x([0-9a-f]+) 0x([0-9a-f]+)$/.exec(command);
			if (!match) return;
			setTimeout(() => {
				write(ackFrame(1));
				write(printFrame(1, 'Register 0x' + match[1] + ' = 0x' + match[2]));
			}, ${ackDelayMs});
		});
		const server = startDeviceServer({ host: '127.0.0.1', port: 0, staticDir: null, timeoutMs: ${timeoutMs}, idleTimeoutMs: 30000, force: true, regReadConcurrency: 1, sseHeartbeatMs: 15000, debug: false });
		process.stdout.write(JSON.stringify({ url: server.url, peerPort: peer.port }) + '\\n');
		process.stdin.resume();
		process.stdin.once('end', () => { server.stop(); peer.stop(); process.exit(0); });
	`;
	const child = spawn('bun', ['-e', script], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
	let stderr = '';
	child.stderr.on('data', (chunk: Buffer) => {
		stderr += chunk.toString('utf8');
	});
	const close = (): Promise<void> =>
		new Promise((resolveClose) => {
			if (child.exitCode !== null) return resolveClose();
			child.once('close', () => resolveClose());
			child.stdin.end();
		});
	return new Promise((resolveStack, rejectStack) => {
		let stdout = '';
		child.stdout.on('data', (chunk: Buffer) => {
			stdout += chunk.toString('utf8');
			const newline = stdout.indexOf('\n');
			if (newline === -1) return;
			const ready = JSON.parse(stdout.slice(0, newline)) as { url: string; peerPort: number };
			resolveStack({ ...ready, close });
		});
		child.once('close', (code) =>
			rejectStack(new Error(`device stack exited (${String(code)}): ${stderr}`))
		);
	});
}

const activeServers: MockApiServer[] = [];
const activeSessions: DeviceSession[] = [];
const activeStacks: RealDeviceStack[] = [];
const nativeFetch = globalThis.fetch;

function installRelativeApiFetch(baseUrl: string): void {
	vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
		if (typeof input === 'string' && input.startsWith('/')) {
			return nativeFetch(`${baseUrl}${input}`, init);
		}
		return nativeFetch(input, init);
	});
}

afterEach(async () => {
	vi.useRealTimers();
	while (activeSessions.length > 0) {
		const session = activeSessions.pop();
		if (session) {
			await session.disconnect();
			session.dispose();
		}
	}
	while (activeServers.length > 0) {
		const server = activeServers.pop();
		if (server) await server.close();
	}
	while (activeStacks.length > 0) await activeStacks.pop()?.close();
	vi.unstubAllGlobals();
});

describe('FrameStore unified baseline model', () => {
	it('auto-captures baseline on first commit, tracks persistent diffs, touched state, single-byte patches, and resetBaseline', () => {
		const frame = new FrameStore();
		expect(frame.hasData).toBe(false);
		expect(frame.read(0)).toBeNull();
		expect(frame.readBaseline(0)).toBeNull();
		expect(frame.hasDiff(0)).toBe(false);
		expect(frame.isTouched(0)).toBe(false);
		expect(frame.commitSingleByte(0, 0xaa, 50)).toBeNull();

		const first = makeSnapshot(0);
		expect(frame.commit(first, 100)).toEqual([]);
		expect(frame.hasData).toBe(true);
		expect(frame.revision).toBe(1);
		expect(frame.capturedAt).toBe(100);
		expect(frame.baselineAt).toBe(100);
		expect(frame.diffCount).toBe(0);
		expect(frame.read(4)).toBe(4);
		expect(frame.readBaseline(4)).toBe(4);
		expect(frame.hasDiff(4)).toBe(false);
		expect(frame.isTouched(4)).toBe(false);

		const second = first.slice();
		second[4] = 0xab;
		expect(frame.commit(second, 200)).toEqual([{ address: 4, from: 4, to: 0xab }]);
		expect(frame.revision).toBe(2);
		expect(frame.diffCount).toBe(1);
		expect(frame.read(4)).toBe(0xab);
		expect(frame.readBaseline(4)).toBe(4);
		expect(frame.readChangedAt(4)).toBe(200);
		expect(frame.readChanges(4)).toBe(1);
		expect(frame.readFlashRev(4)).toBe(1);
		expect(frame.hasDiff(4)).toBe(true);
		expect(frame.isTouched(4)).toBe(false);

		// Identical snapshot returns no transitions and preserves baseline, diffCount, and changedAt
		expect(frame.commit(second.slice(), 250)).toEqual([]);
		expect(frame.diffCount).toBe(1);
		expect(frame.hasDiff(4)).toBe(true);
		expect(frame.readChangedAt(4)).toBe(200);
		expect(frame.readChanges(4)).toBe(1);

		// Second register changes; register 4 stays diffing against baseline
		const third = second.slice();
		third[9] = 0xcd;
		expect(frame.commit(third, 300)).toEqual([{ address: 9, from: 9, to: 0xcd }]);
		expect(frame.diffCount).toBe(2);
		expect(frame.hasDiff(4)).toBe(true);
		expect(frame.hasDiff(9)).toBe(true);

		// Register 4 reverts back to baseline: no longer diffing, now marked touched!
		expect(frame.commitSingleByte(4, 4, 350)).toEqual({ address: 4, from: 0xab, to: 4 });
		expect(frame.diffCount).toBe(1);
		expect(frame.hasDiff(4)).toBe(false);
		expect(frame.isTouched(4)).toBe(true);
		expect(frame.readChanges(4)).toBe(2);
		expect(frame.readFlashRev(4)).toBe(2);
		expect(frame.readChangedAt(4)).toBe(350);

		// Reset baseline snapshots current values into baseline and clears diffs/changes/flashRev
		frame.resetBaseline();
		expect(frame.diffCount).toBe(0);
		expect(frame.baselineAt).toBe(350);
		expect(frame.readBaseline(9)).toBe(0xcd);
		expect(frame.hasDiff(9)).toBe(false);
		expect(frame.isTouched(4)).toBe(false);
		expect(frame.readChanges(4)).toBe(0);
		expect(frame.readChangedAt(4)).toBe(0);
		expect(frame.readFlashRev(4)).toBe(0);
		expect(frame.readFlashRev(9)).toBe(0);

		// Bulk commit (> 64 registers) tracks diffs and transitions without firing 256 flash animations
		const bulk = makeSnapshot(0x70);
		const bulkTransitions = frame.commit(bulk, 400);
		expect(bulkTransitions.length).toBeGreaterThan(200);
		expect(frame.diffCount).toBe(bulkTransitions.length);
		expect(frame.readFlashRev(0)).toBe(0);
		expect(frame.readFlashRev(255)).toBe(0);

		frame.reset();
		expect(frame.hasData).toBe(false);
		expect(frame.revision).toBe(0);
		expect(frame.baselineAt).toBe(0);
		expect(frame.capturedAt).toBeNull();
		expect(frame.read(9)).toBeNull();
		expect(frame.readBaseline(9)).toBeNull();
		expect(frame.hasDiff(9)).toBe(false);
	});
});

describe('EventStore dual-index consistency', () => {
	it('maintains global and per-address rings across eviction, formats text, and clears both atomically', () => {
		const events = new EventStore();
		const t0 = 1_700_000_000_000;

		// Record one quiet event on address 0x05
		events.record({ at: t0, address: 0x05, from: 0x01, to: 0x02, cause: 'poll' });

		// Flood global ring past EVENT_MAX_GLOBAL on address 0x10
		for (let index = 0; index < EVENT_MAX_GLOBAL + 20; index += 1) {
			events.record({
				at: t0 + index + 1,
				address: 0x10,
				from: index & 0xff,
				to: (index + 1) & 0xff,
				cause: 'poll'
			});
		}

		expect(events.globalCount).toBe(EVENT_MAX_GLOBAL);
		// Global ring evicted the early 0x05 entry
		expect(events.readGlobal(0)?.address).toBe(0x10);
		expect(events.readGlobal(0)?.seq).toBe(22);

		// Per-address ring for 0x05 still retains its entry!
		expect(events.readHistory(0x05)).toHaveLength(1);
		expect(events.readHistory(0x05)[0]).toMatchObject({ address: 0x05, from: 0x01, to: 0x02 });

		// collectEvents merges globalRing + per-address rings, deduplicates by seq, and sorts ascending
		const allCollected = events.collectEvents();
		expect(allCollected).toHaveLength(EVENT_MAX_GLOBAL + 1);
		expect(allCollected[0]).toMatchObject({ seq: 1, address: 0x05, from: 0x01, to: 0x02 });
		expect(allCollected[1]?.seq).toBe(22);
		expect(allCollected[allCollected.length - 1]?.seq).toBe(EVENT_MAX_GLOBAL + 21);
		for (let i = 1; i < allCollected.length; i += 1) {
			expect(allCollected[i].seq).toBeGreaterThan(allCollected[i - 1].seq);
		}

		const quietOnly = events.collectEvents(new Set([0x05]));
		expect(quietOnly).toHaveLength(1);
		expect(quietOnly[0]).toMatchObject({ seq: 1, address: 0x05 });

		const noisyOnly = events.collectEvents(new Set([0x10]));
		expect(noisyOnly).toHaveLength(EVENT_MAX_GLOBAL);
		expect(noisyOnly[0]?.seq).toBe(22);

		expect(formatLifecycleLabel({ kind: 'live', target: null })).toBe('Connected');

		// Per-address ring for 0x10 retains the newest 16 entries in newest-first order
		const history10 = events.readHistory(0x10);
		expect(history10).toHaveLength(EVENT_MAX_PER_ADDRESS);
		expect(history10[0]?.seq).toBe(EVENT_MAX_GLOBAL + 21);
		expect(history10[EVENT_MAX_PER_ADDRESS - 1]?.seq).toBe(
			EVENT_MAX_GLOBAL + 21 - (EVENT_MAX_PER_ADDRESS - 1)
		);

		const formatted = events.formatAllText((addr) => (addr === 0x10 ? 'CTRL' : null));
		const lines = formatted.split('\n');
		expect(lines).toHaveLength(EVENT_MAX_GLOBAL);
		expect(lines[0]).toContain(`${formatTimestampMs(t0 + 21)}  0x10 CTRL  `);

		const revBeforeClear = events.addressRev[0x05];
		events.clear();
		expect(events.globalCount).toBe(0);
		expect(events.readGlobal(0)).toBeUndefined();
		expect(events.readHistory(0x05)).toEqual([]);
		expect(events.readHistory(0x10)).toEqual([]);
		expect(events.addressRev[0x05]).toBeGreaterThan(revBeforeClear);
		expect(events.formatAllText()).toBe('');

		// recordBatch increments revision once for an entire frame transition batch
		const revBeforeBatch = events.revision;
		const batchEntries = events.recordBatch([
			{ at: t0 + 1, address: 0x01, from: 0x00, to: 0x11, cause: 'poll' },
			{ at: t0 + 1, address: 0x02, from: 0x00, to: 0x22, cause: 'poll' },
			{ at: t0 + 1, address: 0x03, from: 0x00, to: 0x33, cause: 'poll' }
		]);
		expect(batchEntries).toHaveLength(3);
		expect(events.revision).toBe(revBeforeBatch + 1);
		expect(events.globalCount).toBe(3);
		expect(events.readHistory(0x02)[0]).toMatchObject({ address: 0x02, to: 0x22 });
	});
});

describe('LogStore timestamped ring buffer and lazy visibility', () => {
	it('suppresses reactive updates while hidden, captures partial-chunk timestamp on first byte, and formats timestamped text', async () => {
		const log = new LogStore();
		const baseAt = 1_700_000_000_000;
		for (let index = 0; index < LOG_MAX_LINES + 25; index += 1) {
			log.append(`line-${index}\n`, baseAt + index, 'rx');
		}

		expect(log.version).toBe(0);
		expect(log.lineCount).toBe(0);

		log.setVisible(true);
		expect(log.version).toBe(1);
		expect(log.lineCount).toBe(LOG_MAX_LINES);
		expect(log.lineAt(0)).toEqual({ at: baseAt + 25, kind: 'rx', text: 'line-25' });
		expect(log.sliceLines(0, 2).map((entry) => entry.text)).toEqual(['line-25', 'line-26']);
		expect(log.lineAt(LOG_MAX_LINES - 1)?.text).toBe(`line-${LOG_MAX_LINES + 24}`);

		// Partial chunk captures timestamp of first byte
		log.append('part-1', baseAt + 5000, 'rx');
		log.append('-part-2\n', baseAt + 9999, 'rx');
		log.appendLine('fpgarw 0x10 0x01 -> 0x01', baseAt + 10_000, 'tx');
		await Promise.resolve();

		expect(log.version).toBe(2);
		const tail = log.sliceLines(LOG_MAX_LINES - 2, 2);
		expect(tail).toEqual([
			{ at: baseAt + 5000, kind: 'rx', text: 'part-1-part-2' },
			{ at: baseAt + 10_000, kind: 'tx', text: 'fpgarw 0x10 0x01 -> 0x01' }
		]);
		expect(log.text()).toContain(`${formatTimestampMs(baseAt + 5000)}  part-1-part-2`);
		expect(log.text()).toContain(`${formatTimestampMs(baseAt + 10_000)}  fpgarw 0x10 0x01 -> 0x01`);

		log.clear();
		expect(log.lineCount).toBe(0);
		expect(log.lineAt(0)).toBeUndefined();
		expect(log.text()).toBe('');
		log.dispose();
	});
});

describe('server-client HTTP, health, write, and SSE transport', () => {
	it('fetches binary snapshots, handles 304 Not Modified, and decodes JSON errors', async () => {
		const sample = makeSnapshot(7);
		let mode: 'ok' | 'not-modified' | 'error' = 'ok';
		const server = await startMockApiServer({
			onSnapshot: (_req, _url, res) => {
				if (mode === 'not-modified') {
					res.writeHead(304, {
						ETag: '"r1"',
						[HEADER_SNAPSHOT_SEQ]: '4',
						[HEADER_SNAPSHOT_CAPTURED_AT]: '123456'
					});
					res.end();
					return;
				}
				if (mode === 'error') {
					res.writeHead(502, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify({ code: 'incomplete', detail: '5/16', raw: '00: 01\n' }));
					return;
				}
				res.writeHead(200, {
					'Content-Type': 'application/octet-stream',
					ETag: '"r1"',
					[HEADER_SNAPSHOT_SEQ]: '3',
					[HEADER_SNAPSHOT_CAPTURED_AT]: '123000'
				});
				res.end(Buffer.from(sample));
			}
		});
		activeServers.push(server);
		installRelativeApiFetch(server.baseUrl);

		const target = { host: '10.0.0.5', port: 5253, slot: 2 };
		const first = await fetchDeviceSnapshot(target, { fresh: true });
		expect(first.unchanged).toBe(false);
		if (!first.unchanged) {
			expect(first.values).toEqual(sample);
			expect(first.seq).toBe(3);
			expect(first.capturedAt).toBe(123000);
			expect(first.etag).toBe('"r1"');
		}
		expect(server.snapshotRequests[0]?.url.searchParams.get('fresh')).toBe('1');

		mode = 'not-modified';
		const cached = await fetchDeviceSnapshot(target, { etag: '"r1"' });
		expect(cached).toEqual({
			unchanged: true,
			seq: 4,
			capturedAt: 123456,
			etag: '"r1"'
		});
		expect(server.snapshotRequests[1]?.ifNoneMatch).toBe('"r1"');

		mode = 'error';
		const err = await fetchDeviceSnapshot(target).then(
			() => null,
			(cause: unknown) => cause
		);
		expect(err).toBeInstanceOf(ServerClientError);
		expect(err).toMatchObject({ code: 'incomplete', detail: '5/16', raw: '00: 01\n' });
	});

	it('fetches server health and sends POST /api/write with x-regmon-client header', async () => {
		let writeMode: 'ok' | 'readonly' = 'ok';
		const server = await startMockApiServer({
			onHealth: (_req, res) => {
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ ok: true, writable: false }));
			},
			onWrite: (request, res) => {
				if (writeMode === 'readonly') {
					res.writeHead(403, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify({ code: 'read-only' }));
					return;
				}
				const payload = JSON.parse(request.body) as { address: number; value: number };
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(
					JSON.stringify({
						address: payload.address,
						requested: payload.value,
						reported: payload.value,
						seq: 7,
						at: 5000,
						raw: 'Register 0x10 = 0xAB\n'
					})
				);
			}
		});
		activeServers.push(server);
		installRelativeApiFetch(server.baseUrl);

		expect(await fetchServerHealth()).toEqual({ ok: true, writable: false });

		const target = { host: '10.0.0.5', port: 5253, slot: 2 };
		const written = await writeNetworkRegister(target, 0x10, 0xab, 'client-abc');
		expect(written).toEqual({
			address: 0x10,
			requested: 0xab,
			reported: 0xab,
			seq: 7,
			at: 5000,
			raw: 'Register 0x10 = 0xAB\n'
		});
		expect(server.writeRequests[0]?.clientId).toBe('client-abc');
		expect(server.writeRequests[0]?.contentType).toBe('application/json');
		expect(JSON.parse(server.writeRequests[0]?.body ?? '{}')).toEqual({
			host: '10.0.0.5',
			port: 5253,
			slot: 2,
			address: 0x10,
			value: 0xab
		});

		writeMode = 'readonly';
		const writeErr = await writeNetworkRegister(target, 0x10, 0xab, 'client-abc').then(
			() => null,
			(cause: unknown) => cause
		);
		expect(writeErr).toBeInstanceOf(ServerClientError);
		expect(writeErr).toMatchObject({ code: 'read-only' });
	});

	it('parses chunked SSE streams with comments and CRLF, resolves on abort, and rejects on EOF', async () => {
		const sample = makeSnapshot(9);
		const data = encodeSnapshotBase64(sample);
		const server = await startMockApiServer({
			onStream: (conn, res) => {
				res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
				conn.sendRaw(': ping\r\n\r\n');
				const payload = JSON.stringify({ type: 'snapshot', seq: 1, capturedAt: 500, data });
				conn.sendRaw(`event: snapshot\r\ndata: ${payload.slice(0, 40)}`);
				conn.sendRaw(`${payload.slice(40)}\r\n\r\n`);
			}
		});
		activeServers.push(server);
		installRelativeApiFetch(server.baseUrl);

		const events: StreamEvent[] = [];
		const controller = new AbortController();
		const run = openDeviceStream(
			{ host: '10.0.0.5', port: 5253, slot: 2 },
			{
				intervalMs: 250,
				includeRaw: false,
				signal: controller.signal,
				onEvent: (event) => {
					events.push(event);
					controller.abort();
				}
			}
		);
		await expect(run).resolves.toBeUndefined();
		expect(events).toHaveLength(1);
		expect(events[0]?.type).toBe('snapshot');

		const eofController = new AbortController();
		const eofPromise = openDeviceStream(
			{ host: '10.0.0.5', port: 5253, slot: 2 },
			{
				intervalMs: 250,
				includeRaw: false,
				signal: eofController.signal,
				onEvent: () => undefined
			}
		);
		await waitFor(() => server.streams.length === 2);
		server.streams[1]?.close();
		const eofErr = await eofPromise.then(
			() => null,
			(cause: unknown) => cause
		);
		expect(eofErr).toBeInstanceOf(ServerClientError);
		expect(eofErr).toMatchObject({ code: 'disconnected' });
	});
});

describe('DeviceSession network HTTP/SSE lifecycle, disconnected refresh, and register writes', () => {
	it('streams snapshots, handles ticks without redundant commits, records poll transitions, and appends raw logs on error', async () => {
		const snap1 = makeSnapshot(4);
		const snap2 = snap1.slice();
		snap2[0x10] = 0xfe;

		const server = await startMockApiServer({
			onStream: (_conn, res) => {
				res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
			}
		});
		activeServers.push(server);
		installRelativeApiFetch(server.baseUrl);

		const session = createDeviceSession({
			initialMode: 'serial',
			initialHost: '10.0.0.9',
			initialSlot: '4',
			serial: null
		});
		session.initBrowser();
		activeSessions.push(session);
		expect(session.mode).toBe('network');

		session.connect();
		expect(session.lifecycle.kind).toBe('connecting');
		await waitFor(() => server.streams.length === 1);
		expect(server.streamRequests[0]?.searchParams.get('host')).toBe('10.0.0.9');
		expect(server.streamRequests[0]?.searchParams.get('port')).toBe('5253');
		expect(server.streamRequests[0]?.searchParams.get('slot')).toBe('4');
		expect(server.streamRequests[0]?.searchParams.get('raw')).toBe('0');

		server.streams[0]?.sendEvent({
			type: 'snapshot',
			seq: 1,
			capturedAt: 1000,
			data: encodeSnapshotBase64(snap1)
		});
		await waitFor(() => session.lifecycle.kind === 'live');
		expect(session.frame.read(0)).toBe(4);
		expect(session.frame.revision).toBe(1);
		expect(session.events.globalCount).toBe(0);

		server.streams[0]?.sendEvent({ type: 'tick', seq: 2, capturedAt: 1250 });
		await waitFor(() => session.frame.capturedAt === 1250);
		expect(session.frame.revision).toBe(1);
		expect(session.lifecycle.kind).toBe('live');

		server.streams[0]?.sendEvent({
			type: 'snapshot',
			seq: 3,
			capturedAt: 1500,
			data: encodeSnapshotBase64(snap2)
		});
		await waitFor(() => session.frame.read(0x10) === 0xfe);
		expect(session.events.globalCount).toBe(1);
		expect(session.events.readHistory(0x10)[0]).toMatchObject({
			at: 1500,
			address: 0x10,
			from: snap1[0x10],
			to: 0xfe,
			cause: 'poll'
		});

		// resetBaseline clears frame diffs while keeping event history
		session.resetBaseline();
		expect(session.frame.diffCount).toBe(0);
		expect(session.events.globalCount).toBe(1);

		server.streams[0]?.sendEvent({
			type: 'error',
			code: 'incomplete',
			detail: '5/16',
			raw: '00: 04 05\n'
		});
		await waitFor(() => session.lifecycle.kind === 'degraded');
		expect(session.lifecycle).toMatchObject({
			kind: 'degraded',
			error: { code: 'incomplete', detail: '5/16' }
		});
		expect(session.log.lineAt(0)).toMatchObject({ kind: 'err', text: '00: 04 05' });
	});

	it('executes one-shot network refresh while idle or error without opening SSE and resets on target change', async () => {
		const snapA1 = makeSnapshot(0x10);
		const snapA2 = snapA1.slice();
		snapA2[0x02] = 0x99;
		const snapB = makeSnapshot(0x50);
		let failNext = false;
		let callCount = 0;

		const server = await startMockApiServer({
			onSnapshot: (_req, url, res) => {
				callCount += 1;
				if (failNext) {
					failNext = false;
					res.writeHead(502, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify({ code: 'unreachable' }));
					return;
				}
				const slot = url.searchParams.get('slot');
				const bytes = slot === '5' ? snapB : callCount === 1 ? snapA1 : snapA2;
				res.writeHead(200, {
					'Content-Type': 'application/octet-stream',
					ETag: `"e-${callCount}"`,
					[HEADER_SNAPSHOT_SEQ]: String(callCount),
					[HEADER_SNAPSHOT_CAPTURED_AT]: String(1000 * callCount)
				});
				res.end(Buffer.from(bytes));
			}
		});
		activeServers.push(server);
		installRelativeApiFetch(server.baseUrl);

		const session = createDeviceSession({
			initialHost: '10.0.0.10',
			initialSlot: '2',
			serial: null
		});
		session.initBrowser();
		activeSessions.push(session);
		expect(session.lifecycle).toEqual({ kind: 'idle', lastError: null });

		// First one-shot refresh while idle
		session.refresh();
		await waitFor(() => session.frame.read(0) === 0x10 && !session.refreshing);
		expect(server.streamRequests).toHaveLength(0);
		expect(session.lifecycle).toEqual({ kind: 'idle', lastError: null });
		expect(server.snapshotRequests[0]?.url.searchParams.get('fresh')).toBe('1');

		// Error on one-shot refresh puts session in error, then next one-shot refresh recovers back to idle
		failNext = true;
		session.refresh();
		await waitFor(() => session.lifecycle.kind === 'idle' && session.lifecycle.lastError !== null);
		expect(session.refreshing).toBe(false);
		expect(session.lifecycle).toEqual({ kind: 'idle', lastError: { code: 'unreachable' } });

		session.refresh();
		await waitFor(() => session.frame.read(0x02) === 0x99 && !session.refreshing);
		expect(session.lifecycle).toEqual({ kind: 'idle', lastError: null });
		expect(session.events.readHistory(0x02)[0]).toMatchObject({
			address: 0x02,
			from: snapA1[0x02],
			to: 0x99,
			cause: 'poll'
		});

		// Switching slot resets frame & events on next disconnected refresh
		session.setSlot('5');
		session.refresh();
		await waitFor(() => session.frame.read(0) === 0x50 && !session.refreshing);
		expect(session.events.globalCount).toBe(0);
		expect(session.frame.diffCount).toBe(0);
		expect(server.streamRequests).toHaveLength(0);
	});

	it('handles optimistic pending writes, ok/mismatch verdicts with editMask, error rollback, and SSE deduplication', async () => {
		const initial = makeSnapshot(0x10);
		let releaseWrite!: () => void;
		let writeBehavior: 'ok' | 'volatile-ok' | 'mismatch' | 'error' | 'sse-first' = 'ok';

		const server = await startMockApiServer({
			onStream: (conn, res) => {
				res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
				conn.sendEvent({
					type: 'snapshot',
					seq: 1,
					capturedAt: 1000,
					data: encodeSnapshotBase64(initial)
				});
			},
			onWrite: (request, res) => {
				const body = JSON.parse(request.body) as { address: number; value: number };
				if (writeBehavior === 'ok') {
					releaseWrite = () => {
						res.writeHead(200, { 'Content-Type': 'application/json' });
						res.end(
							JSON.stringify({
								address: body.address,
								requested: body.value,
								reported: body.value,
								seq: 2,
								at: 2000,
								raw: `Register 0x${body.address.toString(16)} = 0x${body.value.toString(16)}\n`
							})
						);
					};
					return;
				}
				if (writeBehavior === 'volatile-ok') {
					// Bit 0 (edited) matches requested; bit 7 (volatile, outside editMask) flipped by hardware
					const reported = body.value ^ 0x80;
					res.writeHead(200, { 'Content-Type': 'application/json' });
					res.end(
						JSON.stringify({
							address: body.address,
							requested: body.value,
							reported,
							seq: 3,
							at: 3000,
							raw: 'ok\n'
						})
					);
					return;
				}
				if (writeBehavior === 'mismatch') {
					// Edited bit 0 failed to stick (hardware reports 0 instead of 1)
					const reported = body.value ^ 0x01;
					res.writeHead(200, { 'Content-Type': 'application/json' });
					res.end(
						JSON.stringify({
							address: body.address,
							requested: body.value,
							reported,
							seq: 4,
							at: 4000,
							raw: 'mismatch\n'
						})
					);
					return;
				}
				if (writeBehavior === 'sse-first') {
					releaseWrite = () => {
						res.writeHead(200, { 'Content-Type': 'application/json' });
						res.end(
							JSON.stringify({
								address: body.address,
								requested: body.value,
								reported: body.value,
								seq: 5,
								at: 5000,
								raw: 'ok\n'
							})
						);
					};
					return;
				}
				res.writeHead(504, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ code: 'timeout' }));
			}
		});
		activeServers.push(server);
		installRelativeApiFetch(server.baseUrl);

		const session = createDeviceSession({
			initialHost: '10.0.0.20',
			initialSlot: '1',
			serial: null
		});
		session.initBrowser();
		activeSessions.push(session);

		session.connect();
		await waitFor(() => session.lifecycle.kind === 'live');
		const origByte = session.frame.read(0x04)!;

		// 1. Optimistic pending write + HTTP-first then accompanying SSE deduplication
		const writePromise = session.writeRegister(0x04, 0xaa, 0xff);
		expect(session.hasPendingWrite(0x04)).toBe(true);
		expect(session.getPendingWrite(0x04)).toMatchObject({ value: 0xaa, editMask: 0xff });

		// Duplicate concurrent write to same address is rejected cleanly
		const dupOutcome = await session.writeRegister(0x04, 0xbb, 0xff);
		expect(dupOutcome).toMatchObject({ status: 'error', error: { code: 'busy' } });

		await waitFor(() => server.writeRequests.length === 1);
		releaseWrite();
		const outcome1 = await writePromise;
		expect(outcome1).toEqual({
			status: 'ok',
			address: 0x04,
			requested: 0xaa,
			reported: 0xaa,
			at: 2000
		});
		expect(session.hasPendingWrite(0x04)).toBe(false);
		expect(session.frame.read(0x04)).toBe(0xaa);
		expect(session.frame.readChanges(0x04)).toBe(1);
		expect(session.events.readHistory(0x04)).toHaveLength(1);
		expect(session.events.readHistory(0x04)[0]).toMatchObject({
			address: 0x04,
			from: origByte,
			to: 0xaa,
			requested: 0xaa,
			cause: 'write',
			at: 2000
		});

		// Accompanying forced SSE broadcast with our own clientId must NOT duplicate event or change count
		const afterWrite1 = initial.slice();
		afterWrite1[0x04] = 0xaa;
		server.streams[0]?.sendEvent({
			type: 'snapshot',
			seq: 2,
			capturedAt: 2000,
			data: encodeSnapshotBase64(afterWrite1),
			writes: [
				{
					address: 0x04,
					requested: 0xaa,
					reported: 0xaa,
					at: 2000,
					client: session.clientId
				}
			]
		});
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(session.events.readHistory(0x04)).toHaveLength(1);
		expect(session.frame.readChanges(0x04)).toBe(1);

		// 2. editMask ignores volatile bit 7 while validating edited bit 0 -> OK!
		writeBehavior = 'volatile-ok';
		const outcome2 = await session.writeRegister(0x05, 0x15, 0x01);
		expect(outcome2).toEqual({
			status: 'ok',
			address: 0x05,
			requested: 0x15,
			reported: 0x95,
			at: 3000
		});
		expect(session.frame.read(0x05)).toBe(0x95);
		expect(session.events.readHistory(0x05)[0]).toMatchObject({
			cause: 'write',
			requested: 0x15,
			to: 0x95
		});

		// 3. Edited bit fails to stick -> write-mismatch!
		writeBehavior = 'mismatch';
		const outcome3 = await session.writeRegister(0x06, 0x11, 0x01);
		expect(outcome3).toEqual({
			status: 'mismatch',
			address: 0x06,
			requested: 0x11,
			reported: 0x10,
			at: 4000
		});
		expect(session.getWriteOutcome(0x06)?.status).toBe('mismatch');
		expect(session.events.readHistory(0x06)[0]).toMatchObject({
			cause: 'write-mismatch',
			requested: 0x11,
			to: 0x10
		});

		// 4. SSE-before-HTTP race: SSE arrives first with our clientId, HTTP settles second -> still 1 write event with true `from`
		writeBehavior = 'sse-first';
		const prev07 = session.frame.read(0x07)!;
		const sseFirstPromise = session.writeRegister(0x07, 0x77, 0xff);
		await waitFor(() => server.writeRequests.length === 4);

		const afterSseFirst = afterWrite1.slice();
		afterSseFirst[0x05] = 0x95;
		afterSseFirst[0x06] = 0x10;
		afterSseFirst[0x07] = 0x77;
		server.streams[0]?.sendEvent({
			type: 'snapshot',
			seq: 5,
			capturedAt: 5000,
			data: encodeSnapshotBase64(afterSseFirst),
			writes: [
				{
					address: 0x07,
					requested: 0x77,
					reported: 0x77,
					at: 5000,
					client: session.clientId
				}
			]
		});
		await waitFor(() => session.frame.read(0x07) === 0x77);
		expect(session.events.readHistory(0x07)).toHaveLength(0);

		releaseWrite();
		const outcome4 = await sseFirstPromise;
		expect(outcome4.status).toBe('ok');
		expect(session.events.readHistory(0x07)).toHaveLength(1);
		expect(session.events.readHistory(0x07)[0]).toMatchObject({
			cause: 'write',
			from: prev07,
			to: 0x77
		});
		expect(session.frame.readChanges(0x07)).toBe(1);

		// 5. Coworker remote-write in SSE + unrelated hardware side effect in same snapshot
		const afterCoworker = afterSseFirst.slice();
		const prev08 = afterCoworker[0x08];
		const prev09 = afterCoworker[0x09];
		afterCoworker[0x08] = 0xc3;
		afterCoworker[0x09] = 0xd4;
		server.streams[0]?.sendEvent({
			type: 'snapshot',
			seq: 6,
			capturedAt: 6000,
			data: encodeSnapshotBase64(afterCoworker),
			writes: [
				{
					address: 0x08,
					requested: 0xc3,
					reported: 0xc3,
					at: 6000,
					client: 'coworker-tab'
				}
			]
		});
		await waitFor(() => session.frame.read(0x08) === 0xc3);
		expect(session.events.readHistory(0x08)).toHaveLength(1);
		expect(session.events.readHistory(0x08)[0]).toMatchObject({
			cause: 'remote-write',
			from: prev08,
			to: 0xc3,
			requested: 0xc3,
			at: 6000
		});
		expect(session.events.readHistory(0x09)[0]).toMatchObject({
			cause: 'poll',
			from: prev09,
			to: 0xd4,
			at: 6000
		});
		expect(session.log.text()).toContain('› fpgarw 0x08 0xC3 -> 0xC3');

		// 6. Write error rolls back pending state, preserves byte, logs error & event
		writeBehavior = 'error';
		const beforeErr = session.frame.read(0x0a)!;
		const errOutcome = await session.writeRegister(0x0a, 0xee, 0xff);
		expect(errOutcome).toMatchObject({
			status: 'error',
			address: 0x0a,
			requested: 0xee,
			error: { code: 'timeout' }
		});
		expect(session.hasPendingWrite(0x0a)).toBe(false);
		expect(session.frame.read(0x0a)).toBe(beforeErr);
		expect(session.events.readHistory(0x0a)[0]).toMatchObject({
			cause: 'write-error',
			from: beforeErr,
			to: -1,
			requested: 0xee,
			detail: 'Timeout'
		});
		expect(session.log.text()).toContain('! fpgarw 0x0A 0xEE: Timeout');
	});

	it('probes /api/health on initBrowser and blocks writes when server reports read-only', async () => {
		const server = await startMockApiServer({
			onHealth: (_req, res) => {
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ ok: true, writable: false }));
			}
		});
		activeServers.push(server);
		installRelativeApiFetch(server.baseUrl);

		const session = createDeviceSession({
			initialHost: '10.0.0.21',
			initialSlot: '1',
			serial: null
		});
		session.initBrowser();
		activeSessions.push(session);

		await waitFor(() => session.serverWritable === false);
		const outcome = await session.writeRegister(0x10, 0x01, 0xff);
		expect(outcome).toMatchObject({ status: 'error', error: { code: 'read-only' } });
		expect(server.writeRequests).toHaveLength(0);
	});

	it('refuses writes after disconnect when Host/Port/Slot drifts from loadedTarget and preserves newer SSE bytes over stale write responses', async () => {
		const initial = makeSnapshot(0x10);
		let releaseStaleWrite!: () => void;

		const server = await startMockApiServer({
			onStream: (conn, res) => {
				res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
				conn.sendEvent({
					type: 'snapshot',
					seq: 1,
					capturedAt: 1000,
					data: encodeSnapshotBase64(initial)
				});
			},
			onWrite: (request, res) => {
				const body = JSON.parse(request.body) as { address: number; value: number };
				releaseStaleWrite = () => {
					res.writeHead(200, { 'Content-Type': 'application/json' });
					res.end(
						JSON.stringify({
							address: body.address,
							requested: body.value,
							reported: body.value,
							seq: 2,
							at: 2000,
							raw: 'ok\n'
						})
					);
				};
			}
		});
		activeServers.push(server);
		installRelativeApiFetch(server.baseUrl);

		const session = createDeviceSession({
			initialHost: '10.0.0.20',
			initialSlot: '1',
			serial: null
		});
		session.initBrowser();
		activeSessions.push(session);

		// Part A: Stale HTTP POST /api/write (seq=2, 0xAA) settling after newer SSE (seq=3, 0xBB) must NOT overwrite 0xBB
		session.connect();
		await waitFor(() => session.lifecycle.kind === 'live');
		expect(session.canWriteNetworkTarget).toBe(true);

		const writePromise = session.writeRegister(0x04, 0xaa, 0xff);
		await waitFor(() => server.writeRequests.length === 1);

		const newerSnap = initial.slice();
		newerSnap[0x04] = 0xbb;
		server.streams[0]?.sendEvent({
			type: 'snapshot',
			seq: 3,
			capturedAt: 3000,
			data: encodeSnapshotBase64(newerSnap),
			writes: [
				{
					address: 0x04,
					requested: 0xbb,
					reported: 0xbb,
					at: 3000,
					client: 'coworker-b'
				}
			]
		});
		await waitFor(() => session.frame.read(0x04) === 0xbb);

		releaseStaleWrite();
		const staleOutcome = await writePromise;
		expect(staleOutcome.status).toBe('ok');
		expect(session.frame.read(0x04)).toBe(0xbb);

		// Part B: Disconnect -> change host to 10.0.0.99 -> writeRegister refused & zero fetch calls to 10.0.0.99
		await session.disconnect();
		expect(session.canWriteNetworkTarget).toBe(true);

		session.setHost('10.0.0.99');
		expect(session.canWriteNetworkTarget).toBe(false);

		const writesBefore = server.writeRequests.length;
		const refusedOutcome = await session.writeRegister(0x04, 0xcc, 0xff);
		expect(refusedOutcome).toMatchObject({
			status: 'error',
			address: 0x04,
			requested: 0xcc,
			error: { code: 'invalid-target' }
		});
		expect(server.writeRequests).toHaveLength(writesBefore);
	});

	it('lets a register write in flight across Disconnect settle, and applies its result only to the target still loaded', async () => {
		let releaseWrite: () => void = () => undefined;
		const server = await startMockApiServer({
			onStream: (conn, res) => {
				res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
				conn.sendEvent({
					type: 'snapshot',
					seq: 1,
					capturedAt: 1000,
					data: encodeSnapshotBase64(makeSnapshot(0x10))
				});
			},
			onWrite: (request, res) => {
				const body = JSON.parse(request.body) as { address: number; value: number };
				releaseWrite = () => {
					res.writeHead(200, { 'Content-Type': 'application/json' });
					res.end(
						JSON.stringify({
							address: body.address,
							requested: body.value,
							reported: body.value,
							seq: 2,
							at: 2000,
							raw: 'ok\n'
						})
					);
				};
			}
		});
		activeServers.push(server);
		installRelativeApiFetch(server.baseUrl);

		const serial = {
			getPorts: async () => [],
			requestPort: async () => Promise.reject(new DOMException('cancelled', 'AbortError')),
			addEventListener: () => undefined,
			removeEventListener: () => undefined
		} as unknown as Serial;
		const session = createDeviceSession({ initialHost: '10.0.0.21', initialSlot: '1', serial });
		session.initBrowser();
		activeSessions.push(session);

		session.connect();
		await waitFor(() => session.lifecycle.kind === 'live');
		const write = session.writeRegister(0x04, 0xaa, 0xff);
		await waitFor(() => server.writeRequests.length === 1);

		await session.disconnect();
		expect(session.lifecycle).toEqual({ kind: 'idle', lastError: null });
		expect(session.hasPendingWrite(0x04)).toBe(true);
		const replacement = await session.writeRegister(0x04, 0xcc, 0xff);
		expect(replacement).toMatchObject({ status: 'error', error: { code: 'busy' } });
		expect(server.writeRequests).toHaveLength(1);

		releaseWrite();
		await expect(write).resolves.toMatchObject({ status: 'ok', address: 0x04, reported: 0xaa });
		expect(session.getWriteOutcome(0x04)).toMatchObject({ status: 'ok', reported: 0xaa });
		expect(session.frame.read(0x04)).toBe(0xaa);
		expect(session.hasPendingWrite(0x04)).toBe(false);

		// A write that completes after a transport change has no loaded target to apply to.
		const orphan = session.writeRegister(0x05, 0xbb, 0xff);
		await waitFor(() => server.writeRequests.length === 2);
		session.setMode('serial');
		expect(session.loadedTarget).toBeNull();
		releaseWrite();
		await expect(orphan).resolves.toMatchObject({
			status: 'error',
			error: { code: 'disconnected' }
		});
		expect(session.frame.read(0x05)).toBe(0x15);
		expect(session.getWriteOutcome(0x05)).toBeNull();
		expect(session.hasPendingWrite(0x05)).toBe(false);
	});

	it('gives a register write its own deadline from the advertised write bound, then releases the address', async () => {
		let healthServed = false;
		let answerWrites = false;
		const server = await startMockApiServer({
			onHealth: (_req, res) => {
				res.on('finish', () => {
					healthServed = true;
				});
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ ok: true, writable: true, writeDeadlineMs: 1_900 }));
			},
			onStream: (conn, res) => {
				res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
				conn.sendEvent({
					type: 'snapshot',
					seq: 1,
					capturedAt: 1000,
					data: encodeSnapshotBase64(makeSnapshot(0x10))
				});
			},
			onWrite: (request, res) => {
				if (!answerWrites) return;
				const payload = JSON.parse(request.body) as { address: number; value: number };
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(
					JSON.stringify({
						address: payload.address,
						requested: payload.value,
						reported: payload.value,
						seq: 2,
						at: 2000,
						raw: 'Register 0x04 = 0xBB\n'
					})
				);
			}
		});
		activeServers.push(server);
		installRelativeApiFetch(server.baseUrl);

		const session = createDeviceSession({
			initialHost: '10.0.0.22',
			initialSlot: '1',
			serial: null
		});
		session.initBrowser();
		activeSessions.push(session);
		session.connect();
		await waitFor(() => healthServed && session.lifecycle.kind === 'live');
		await session.disconnect();

		// The advertised bound (1900 ms) plus the 1000 ms transport margin.
		const deadlineMs = 2_900;
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const write = session.writeRegister(0x04, 0xaa, 0xff);
		await waitForIo(() => server.writeRequests.length === 1);

		await vi.advanceTimersByTimeAsync(deadlineMs - 1);
		expect(session.hasPendingWrite(0x04)).toBe(true);
		expect(session.getWriteOutcome(0x04)).toBeNull();

		await vi.advanceTimersByTimeAsync(1);
		await waitForIo(() => !session.hasPendingWrite(0x04));
		await expect(write).resolves.toMatchObject({ status: 'error', error: { code: 'timeout' } });
		expect(session.getWriteOutcome(0x04)).toMatchObject({
			status: 'error',
			error: { code: 'timeout' }
		});
		expect(session.frame.read(0x04)).toBe(0x14);

		// An explicit retry is sent rather than refused as busy; once answered it leaves no timer.
		answerWrites = true;
		const retry = session.writeRegister(0x04, 0xbb, 0xff);
		expect(session.hasPendingWrite(0x04)).toBe(true);
		await expect(retry).resolves.toMatchObject({ status: 'ok', reported: 0xbb });
		expect(server.writeRequests).toHaveLength(2);
		expect(session.hasPendingWrite(0x04)).toBe(false);
		expect(session.frame.read(0x04)).toBe(0xbb);
		expect(vi.getTimerCount()).toBe(0);
		vi.useRealTimers();
	});

	it('settles every queued register write the server accepts within its own bound', async () => {
		// The server's OGP timeout is 1000 ms and the device answers each write after 900 ms, so
		// every write meets the server's bound. Four writes queue behind each other on one target.
		const stack = await startRealDeviceStack(1000, 900);
		activeStacks.push(stack);
		installRelativeApiFetch(stack.url);

		const session = createDeviceSession({
			initialHost: '127.0.0.1',
			initialPort: String(stack.peerPort),
			serial: null
		});
		session.initBrowser();
		activeSessions.push(session);
		session.refresh();
		await waitFor(() => session.loadedTarget !== null && !session.refreshing, 3000);

		const addresses = [0x04, 0x05, 0x06, 0x07];
		const outcomes = await Promise.all(
			addresses.map((address) => session.writeRegister(address, 0xaa, 0xff))
		);

		for (const [index, address] of addresses.entries()) {
			expect(outcomes[index]).toMatchObject({
				status: 'ok',
				address,
				requested: 0xaa,
				reported: 0xaa
			});
			expect(session.frame.read(address)).toBe(0xaa);
			expect(session.hasPendingWrite(address)).toBe(false);
		}
	}, 10_000);

	it('restarts SSE on interval and rawLogEnabled changes without clearing frame or flickering idle', async () => {
		const snap = makeSnapshot(0x12);
		const server = await startMockApiServer({
			onStream: (conn, res) => {
				res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
				conn.sendEvent({
					type: 'snapshot',
					seq: 1,
					capturedAt: 1000,
					data: encodeSnapshotBase64(snap),
					...(conn.url.searchParams.get('raw') === '1' ? { raw: '00: 12 13\n' } : {})
				});
			}
		});
		activeServers.push(server);
		installRelativeApiFetch(server.baseUrl);

		const session = createDeviceSession({
			initialHost: '10.0.0.11',
			initialSlot: '3',
			serial: null
		});
		session.initBrowser();
		activeSessions.push(session);

		session.connect();
		await waitFor(() => session.lifecycle.kind === 'live');
		expect(session.frame.read(0)).toBe(0x12);

		session.setIntervalMs(100);
		expect(session.lifecycle.kind).toBe('live');
		expect(session.frame.read(0)).toBe(0x12);
		await waitFor(() => server.streamRequests.length === 2);
		expect(server.streamRequests[1]?.searchParams.get('interval')).toBe('100');

		session.setRawLogEnabled(true);
		expect(session.lifecycle.kind).toBe('live');
		expect(session.frame.read(0)).toBe(0x12);
		await waitFor(() => server.streamRequests.length === 3);
		expect(server.streamRequests[2]?.searchParams.get('raw')).toBe('1');
		await waitFor(() => session.log.lineAt(0)?.text === '00: 12 13');
		expect(session.log.lineAt(0)).toEqual({ at: 1000, kind: 'rx', text: '00: 12 13' });
	});

	it('auto-connects from URL search params and formats shareable target search strings', async () => {
		const snap = makeSnapshot(0x55);
		const server = await startMockApiServer({
			onStream: (conn, res) => {
				res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
				conn.sendEvent({
					type: 'snapshot',
					seq: 1,
					capturedAt: 1000,
					data: encodeSnapshotBase64(snap)
				});
			}
		});
		activeServers.push(server);
		installRelativeApiFetch(server.baseUrl);

		expect(formatTargetSearch({ host: 'frame.lab', port: 5253, slot: 3 })).toBe(
			'?host=frame.lab&slot=3'
		);
		expect(formatTargetSearch({ host: 'frame.lab', port: 6001, slot: 3 })).toBe(
			'?host=frame.lab&port=6001&slot=3'
		);

		vi.stubGlobal('window', {
			location: { search: '?host=frame.lab&port=6001&slot=7', pathname: '/', hash: '' },
			history: { state: null, replaceState: () => undefined }
		});

		const session = createDeviceSession({ serial: null });
		activeSessions.push(session);
		session.initBrowser();

		expect(session.autoConnect).toBe(true);
		expect(session.host).toBe('frame.lab');
		expect(session.port).toBe('6001');
		expect(session.slot).toBe('7');
		expect(session.lifecycle.kind).toBe('connecting');

		await waitFor(() => session.lifecycle.kind === 'live');
		expect(server.streamRequests[0]?.searchParams.get('host')).toBe('frame.lab');
		expect(server.streamRequests[0]?.searchParams.get('port')).toBe('6001');
		expect(server.streamRequests[0]?.searchParams.get('slot')).toBe('7');
		expect(session.frame.read(0)).toBe(0x55);
	});

	it('discards delayed HTTP refresh responses when newer SSE events or higher seq have arrived', async () => {
		const snap1 = makeSnapshot(0x10);
		const snap2 = makeSnapshot(0x20);
		const snap3 = makeSnapshot(0x30);
		let releaseRefresh!: () => void;
		let snapshotMode: 'hold-old' | 'older-seq' | 'newer-seq' = 'hold-old';

		const server = await startMockApiServer({
			onStream: (conn, res) => {
				res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
				conn.sendEvent({
					type: 'snapshot',
					seq: 1,
					capturedAt: 1000,
					data: encodeSnapshotBase64(snap1)
				});
			},
			onSnapshot: (_req, _url, res) => {
				if (snapshotMode === 'hold-old') {
					releaseRefresh = () => {
						res.writeHead(200, {
							'Content-Type': 'application/octet-stream',
							ETag: '"s-old"',
							[HEADER_SNAPSHOT_SEQ]: '1',
							[HEADER_SNAPSHOT_CAPTURED_AT]: '1000'
						});
						res.end(Buffer.from(snap1));
					};
					return;
				}
				const isOlder = snapshotMode === 'older-seq';
				res.writeHead(200, {
					'Content-Type': 'application/octet-stream',
					ETag: isOlder ? '"s-1"' : '"s-3"',
					[HEADER_SNAPSHOT_SEQ]: isOlder ? '1' : '3',
					[HEADER_SNAPSHOT_CAPTURED_AT]: isOlder ? '1000' : '3000'
				});
				res.end(Buffer.from(isOlder ? snap1 : snap3));
			}
		});
		activeServers.push(server);
		installRelativeApiFetch(server.baseUrl);

		const session = createDeviceSession({
			initialHost: '10.0.0.12',
			initialSlot: '2',
			serial: null
		});
		session.initBrowser();
		activeSessions.push(session);

		session.connect();
		await waitFor(() => session.lifecycle.kind === 'live');
		expect(session.frame.read(0)).toBe(0x10);

		// Start slow HTTP refresh while SSE advances to seq 2
		session.refresh();
		await waitFor(() => server.snapshotRequests.length === 1);
		server.streams[0]?.sendEvent({
			type: 'snapshot',
			seq: 2,
			capturedAt: 2000,
			data: encodeSnapshotBase64(snap2)
		});
		await waitFor(() => session.frame.read(0) === 0x20);

		releaseRefresh();
		await waitFor(() => !session.refreshing);
		expect(session.frame.read(0)).toBe(0x20);

		// Older seq is ignored while newer seq is applied
		snapshotMode = 'older-seq';
		session.refresh();
		await waitFor(() => server.snapshotRequests.length === 2 && !session.refreshing);
		expect(session.frame.read(0)).toBe(0x20);

		snapshotMode = 'newer-seq';
		session.refresh();
		await waitFor(() => session.frame.read(0) === 0x30 && !session.refreshing);
		expect(session.frame.read(0)).toBe(0x30);
	});

	it('restarts the active network stream when interval or rawLogEnabled changes during connecting', async () => {
		const server = await startMockApiServer({
			onStream: (_conn, res) => {
				res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
			}
		});
		activeServers.push(server);
		installRelativeApiFetch(server.baseUrl);

		const session = createDeviceSession({
			initialHost: '10.0.0.13',
			initialSlot: '4',
			serial: null
		});
		session.initBrowser();
		activeSessions.push(session);

		session.connect();
		expect(session.lifecycle.kind).toBe('connecting');
		await waitFor(() => server.streamRequests.length === 1);

		session.setIntervalMs(100);
		await waitFor(() => server.streamRequests.length === 2);
		expect(server.streamRequests[1]?.searchParams.get('interval')).toBe('100');

		session.setRawLogEnabled(true);
		await waitFor(() => server.streamRequests.length === 3);
		expect(server.streamRequests[2]?.searchParams.get('raw')).toBe('1');
	});

	it('commits A again on manual refresh after SSE moves frame from A to B', async () => {
		const snapA = makeSnapshot(0x11);
		const snapB = makeSnapshot(0x22);
		let snapshotCall = 0;

		const server = await startMockApiServer({
			onStream: (conn, res) => {
				res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
				conn.sendEvent({
					type: 'snapshot',
					seq: 1,
					capturedAt: 1000,
					data: encodeSnapshotBase64(snapA)
				});
			},
			onSnapshot: (req, _url, res) => {
				snapshotCall += 1;
				const seq = snapshotCall === 1 ? '2' : '4';
				const capturedAt = snapshotCall === 1 ? '2000' : '4000';
				if (req.headers['if-none-match'] === '"etag-a"') {
					res.writeHead(304, {
						ETag: '"etag-a"',
						[HEADER_SNAPSHOT_SEQ]: seq,
						[HEADER_SNAPSHOT_CAPTURED_AT]: capturedAt
					});
					res.end();
					return;
				}
				res.writeHead(200, {
					'Content-Type': 'application/octet-stream',
					ETag: '"etag-a"',
					[HEADER_SNAPSHOT_SEQ]: seq,
					[HEADER_SNAPSHOT_CAPTURED_AT]: capturedAt
				});
				res.end(Buffer.from(snapA));
			}
		});
		activeServers.push(server);
		installRelativeApiFetch(server.baseUrl);

		const session = createDeviceSession({
			initialHost: '10.0.0.14',
			initialSlot: '2',
			serial: null
		});
		session.initBrowser();
		activeSessions.push(session);

		session.connect();
		await waitFor(() => session.lifecycle.kind === 'live');
		expect(session.frame.read(0)).toBe(0x11);

		// Manual refresh stores ETag for A
		session.refresh();
		await waitFor(() => session.frame.capturedAt === 2000 && !session.refreshing);

		// SSE updates frame to B
		server.streams[0]?.sendEvent({
			type: 'snapshot',
			seq: 3,
			capturedAt: 3000,
			data: encodeSnapshotBase64(snapB)
		});
		await waitFor(() => session.frame.read(0) === 0x22);

		// Hardware returns to A; manual refresh must not stay stuck on B via stale 304
		session.refresh();
		await waitFor(() => session.frame.capturedAt === 4000 && !session.refreshing);
		expect(server.snapshotRequests[1]?.ifNoneMatch).toBeNull();
		expect(session.frame.read(0)).toBe(0x11);
	});

	it('does not let a delayed HTTP refresh overwrite SSE error or stream EOF back to connected', async () => {
		const snap1 = makeSnapshot(0x10);
		const snapRefresh = makeSnapshot(0x44);
		const pendingReleases: Array<() => void> = [];

		const server = await startMockApiServer({
			onStream: (conn, res) => {
				res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
				conn.sendEvent({
					type: 'snapshot',
					seq: 1,
					capturedAt: 1000,
					data: encodeSnapshotBase64(snap1)
				});
			},
			onSnapshot: (_req, _url, res) => {
				pendingReleases.push(() => {
					res.writeHead(200, {
						'Content-Type': 'application/octet-stream',
						ETag: '"s-late"',
						[HEADER_SNAPSHOT_SEQ]: '10',
						[HEADER_SNAPSHOT_CAPTURED_AT]: '9000'
					});
					res.end(Buffer.from(snapRefresh));
				});
			}
		});
		activeServers.push(server);
		installRelativeApiFetch(server.baseUrl);

		const session = createDeviceSession({
			initialHost: '10.0.0.15',
			initialSlot: '2',
			serial: null
		});
		session.initBrowser();
		activeSessions.push(session);

		session.connect();
		await waitFor(() => session.lifecycle.kind === 'live');

		// Delayed HTTP refresh started before SSE error event
		session.refresh();
		await waitFor(() => pendingReleases.length === 1);
		server.streams[0]?.sendEvent({ type: 'error', code: 'unreachable' });
		await waitFor(() => session.lifecycle.kind === 'degraded');

		pendingReleases.shift()?.();
		await waitFor(() => !session.refreshing);
		expect(session.lifecycle).toMatchObject({ kind: 'degraded', error: { code: 'unreachable' } });
		expect(session.frame.read(0)).toBe(0x10);

		// Delayed HTTP refresh started before unexpected SSE stream EOF. The snapshot fetch ignores
		// the abort, so only the session's staleness guard can keep its late result out.
		const relativeFetch = globalThis.fetch;
		let resolveLateRefresh: (response: Response) => void = () => undefined;
		let lateBodyRead = false;
		vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
			if (typeof input === 'string' && input.startsWith('/api/snapshot')) {
				return new Promise<Response>((resolve) => {
					resolveLateRefresh = resolve;
				});
			}
			return relativeFetch(input, init);
		});
		await session.disconnect();
		session.connect();
		await waitFor(() => server.streams.length === 2 && session.lifecycle.kind === 'live');
		session.refresh();
		server.streams[1]?.close();
		await waitFor(() => session.lifecycle.kind === 'idle');

		const late = new Response(Buffer.from(snapRefresh), {
			headers: { [HEADER_SNAPSHOT_SEQ]: '10', [HEADER_SNAPSHOT_CAPTURED_AT]: '9000' }
		});
		const readBody = late.arrayBuffer.bind(late);
		late.arrayBuffer = () => {
			lateBodyRead = true;
			return readBody();
		};
		resolveLateRefresh(late);
		await waitFor(() => lateBodyRead);
		// The remaining steps of the refresh callback are microtasks; one macrotask drains them.
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(session.refreshing).toBe(false);
		expect(session.lifecycle).toEqual({ kind: 'idle', lastError: { code: 'disconnected' } });
		expect(session.frame.read(0)).toBe(0x10);
		expect(session.frame.capturedAt).not.toBe(9000);
	});

	it('restarts an active SSE stream on interval and rawLogEnabled changes while in error state', async () => {
		const snap = makeSnapshot(0x31);
		const server = await startMockApiServer({
			onStream: (_conn, res) => {
				res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
			}
		});
		activeServers.push(server);
		installRelativeApiFetch(server.baseUrl);

		const session = createDeviceSession({
			initialHost: '10.0.0.16',
			initialSlot: '3',
			serial: null
		});
		session.initBrowser();
		activeSessions.push(session);

		session.connect();
		await waitFor(() => server.streams.length === 1);
		server.streams[0]?.sendEvent({
			type: 'snapshot',
			seq: 1,
			capturedAt: 1000,
			data: encodeSnapshotBase64(snap)
		});
		await waitFor(() => session.lifecycle.kind === 'live');

		server.streams[0]?.sendEvent({ type: 'error', code: 'incomplete', detail: '4/16' });
		await waitFor(() => session.lifecycle.kind === 'degraded');
		expect(server.streams[0]?.isClosed()).toBe(false);
		expect(session.controls).toEqual({
			locked: true,
			action: { kind: 'disconnect', enabled: true },
			canRefresh: true
		});

		session.setIntervalMs(100);
		await waitFor(() => server.streamRequests.length === 2);
		expect(server.streamRequests[1]?.searchParams.get('interval')).toBe('100');

		session.setRawLogEnabled(true);
		await waitFor(() => server.streamRequests.length === 3);
		expect(server.streamRequests[2]?.searchParams.get('raw')).toBe('1');

		await session.disconnect();
		await expect.poll(() => server.streams[2]?.isClosed(), { timeout: 1500 }).toBe(true);
		expect(session.controls.locked).toBe(false);
	});

	it.each([
		[
			'a device error',
			(conn?: StreamConnection) => conn?.sendEvent({ type: 'error', code: 'timeout' }),
			{ code: 'timeout' }
		],
		[
			'an undecodable SSE payload',
			(conn?: StreamConnection) => conn?.sendRaw('event: snapshot\ndata: not-json\n\n'),
			{ code: 'protocol' }
		]
	] as const)(
		'ends a network attempt on %s before its first frame and closes the stream at the server',
		async (_case, fail, lastError) => {
			const server = await startMockApiServer({
				onStream: (_conn, res) => {
					res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
				}
			});
			activeServers.push(server);
			installRelativeApiFetch(server.baseUrl);

			const session = createDeviceSession({
				initialHost: '10.0.0.30',
				initialSlot: '1',
				serial: null
			});
			session.initBrowser();
			activeSessions.push(session);

			session.connect();
			await waitFor(() => server.streams.length === 1);
			fail(server.streams[0]);
			await expect.poll(() => server.streams[0]?.isClosed(), { timeout: 1500 }).toBe(true);
			expect(session.lifecycle).toEqual({ kind: 'idle', lastError });
			expect(session.controls).toEqual({
				locked: false,
				action: { kind: 'retry', enabled: true },
				canRefresh: true
			});
		}
	);

	it.each([
		['host', (session: DeviceSession) => session.setHost('10.0.0.42')],
		['slot', (session: DeviceSession) => session.setSlot('5')],
		['port', (session: DeviceSession) => session.setPort('6001')],
		['transport', (session: DeviceSession) => session.setMode('serial')]
	])('abandons a pending disconnected refresh when the %s is edited', async (_field, edit) => {
		const pending: Array<{ readonly aborted: () => boolean; readonly release: () => void }> = [];
		const server = await startMockApiServer({
			onSnapshot: (_req, _url, res) => {
				let aborted = false;
				res.on('close', () => {
					if (!res.writableEnded) aborted = true;
				});
				pending.push({
					aborted: () => aborted,
					release: () => {
						res.writeHead(200, {
							'Content-Type': 'application/octet-stream',
							ETag: '"s-stale"',
							[HEADER_SNAPSHOT_SEQ]: '1',
							[HEADER_SNAPSHOT_CAPTURED_AT]: '1000'
						});
						res.end(Buffer.from(makeSnapshot(0x70)));
					}
				});
			}
		});
		activeServers.push(server);
		installRelativeApiFetch(server.baseUrl);

		const serial = {
			getPorts: async () => [],
			requestPort: async () => Promise.reject(new DOMException('cancelled', 'AbortError')),
			addEventListener: () => undefined,
			removeEventListener: () => undefined
		} as unknown as Serial;
		const session = createDeviceSession({ initialHost: '10.0.0.41', initialSlot: '2', serial });
		session.initBrowser();
		activeSessions.push(session);

		session.refresh();
		await waitFor(() => pending.length === 1);
		edit(session);
		await expect.poll(() => pending[0]?.aborted(), { timeout: 1500 }).toBe(true);
		pending[0]?.release();
		expect(session.refreshing).toBe(false);
		expect(session.frame.hasData).toBe(false);
		expect(session.loadedTarget).toBeNull();
	});
});

function makeSerialDumpBytes(seed: number): Uint8Array {
	const text = Array.from({ length: 16 }, (_, row) => {
		const offset = row * 16;
		const bytes = Array.from({ length: 16 }, (_, col) =>
			((offset + col + seed) & 0xff).toString(16).padStart(2, '0')
		).join(' ');
		return `${offset.toString(16).padStart(2, '0')}: ${bytes}\r\n`;
	}).join('');
	return new TextEncoder().encode(text);
}

function makeFakeSerialPort(seed: number): SerialPort {
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	const readable = new ReadableStream<Uint8Array>({
		start(next) {
			controller = next;
		}
	});
	const writable = new WritableStream<Uint8Array>({
		write() {
			controller.enqueue(makeSerialDumpBytes(seed));
		}
	});
	return {
		readable,
		writable,
		getInfo: () => ({ usbVendorId: 0x1234, usbProductId: 0x5678 }),
		open: async () => undefined,
		close: async () => undefined
	} as unknown as SerialPort;
}

describe('DeviceSession serial 1-click connect', () => {
	it('requests a port on connect when none is authorized and connects immediately upon grant', async () => {
		const grantedPort = makeFakeSerialPort(3);
		let authorized: SerialPort[] = [];
		let requestCount = 0;

		const serial = {
			getPorts: async () => authorized,
			requestPort: async () => {
				requestCount += 1;
				authorized = [grantedPort];
				return grantedPort;
			},
			addEventListener: () => undefined,
			removeEventListener: () => undefined
		} as unknown as Serial;

		const session = createDeviceSession({ initialMode: 'serial', serial });
		session.initBrowser();
		activeSessions.push(session);

		session.connect();
		expect(session.lifecycle.kind).toBe('connecting');

		await waitFor(() => session.lifecycle.kind === 'live');
		expect(requestCount).toBe(1);
		expect(session.ports).toHaveLength(1);
		expect(session.ports[0]?.label).toBe('USB 1234:5678');
		expect(session.frame.read(0)).toBe(3);
	});

	it('returns cleanly to idle when the user cancels the serial chooser', async () => {
		const serial = {
			getPorts: async () => [],
			requestPort: async () => Promise.reject(new DOMException('cancelled', 'AbortError')),
			addEventListener: () => undefined,
			removeEventListener: () => undefined
		} as unknown as Serial;

		const session = createDeviceSession({ initialMode: 'serial', serial });
		session.initBrowser();
		activeSessions.push(session);

		session.connect();
		expect(session.lifecycle.kind).toBe('connecting');

		await waitFor(() => session.lifecycle.kind === 'idle');
		expect(session.lifecycle).toEqual({ kind: 'idle', lastError: null });
	});

	it('defaults a fresh session to network transport even when Web Serial is available', () => {
		const serial = {
			getPorts: async () => [],
			requestPort: async () => Promise.reject(new DOMException('cancelled', 'AbortError')),
			addEventListener: () => undefined,
			removeEventListener: () => undefined
		} as unknown as Serial;

		const fresh = createDeviceSession({ serial });
		fresh.initBrowser();
		activeSessions.push(fresh);
		expect(fresh.serialSupported).toBe(true);
		expect(fresh.mode).toBe('network');

		const withSavedDefault = createDeviceSession({ serial });
		withSavedDefault.initBrowser({ host: '10.0.0.5', port: '5253', slot: '1' });
		activeSessions.push(withSavedDefault);
		expect(withSavedDefault.mode).toBe('network');
	});

	it('ends a serial attempt whose first dump times out and closes the port', async () => {
		let closes = 0;
		const port = {
			readable: new ReadableStream<Uint8Array>(),
			writable: new WritableStream<Uint8Array>(),
			getInfo: () => ({ usbVendorId: 0x1234, usbProductId: 0x5678 }),
			open: async () => undefined,
			close: async () => {
				closes += 1;
			}
		} as unknown as SerialPort;
		const serial = {
			getPorts: async () => [port],
			requestPort: async () => port,
			addEventListener: () => undefined,
			removeEventListener: () => undefined
		} as unknown as Serial;

		const session = createDeviceSession({ initialMode: 'serial', requestTimeoutMs: 40, serial });
		session.initBrowser();
		activeSessions.push(session);
		await session.refreshPorts();

		session.connect();
		await expect.poll(() => closes, { timeout: 1500 }).toBe(1);
		expect(session.lifecycle).toEqual({ kind: 'idle', lastError: { code: 'timeout' } });
		expect(session.controls).toEqual({
			locked: false,
			action: { kind: 'retry', enabled: true },
			canRefresh: false
		});
	});

	it('discards a delayed tail row from a timed-out serial response so it never splices into the next poll', async () => {
		const encoder = new TextEncoder();
		let controller!: ReadableStreamDefaultController<Uint8Array>;
		let writeCount = 0;

		const formatRow = (row: number, fillByte: number): Uint8Array => {
			const offset = row * 16;
			const bytes = Array.from({ length: 16 }, () =>
				(fillByte & 0xff).toString(16).padStart(2, '0')
			).join(' ');
			return encoder.encode(`${offset.toString(16).padStart(2, '0')}: ${bytes}\r\n`);
		};

		const readable = new ReadableStream<Uint8Array>({
			start(next) {
				controller = next;
			}
		});
		const writable = new WritableStream<Uint8Array>({
			write() {
				writeCount += 1;
				if (writeCount === 1) {
					for (let row = 0; row < 16; row += 1) {
						controller.enqueue(formatRow(row, 0x11));
					}
					return;
				}
				if (writeCount === 2) {
					for (let row = 0; row < 15; row += 1) {
						controller.enqueue(formatRow(row, 0xaa));
					}
					return;
				}
				controller.enqueue(formatRow(15, 0xaa));
				for (let row = 0; row < 16; row += 1) {
					controller.enqueue(formatRow(row, 0x5b));
				}
			}
		});
		const port = {
			readable,
			writable,
			getInfo: () => ({ usbVendorId: 0x1234, usbProductId: 0x5678 }),
			open: async () => undefined,
			close: async () => undefined
		} as unknown as SerialPort;

		const serial = {
			getPorts: async () => [port],
			requestPort: async () => port,
			addEventListener: () => undefined,
			removeEventListener: () => undefined
		} as unknown as Serial;

		const session = createDeviceSession({
			initialMode: 'serial',
			initialIntervalMs: 100,
			requestTimeoutMs: 40,
			serial
		});
		session.initBrowser();
		activeSessions.push(session);
		await session.refreshPorts();

		session.connect();
		await waitFor(() => session.frame.read(0x00) === 0x11);
		await waitFor(() => session.lifecycle.kind === 'degraded');
		expect(session.lifecycle).toMatchObject({
			kind: 'degraded',
			error: { code: 'incomplete', detail: '15/16' }
		});
		expect(session.controls).toEqual({
			locked: true,
			action: { kind: 'disconnect', enabled: true },
			canRefresh: true
		});

		await waitFor(() => session.lifecycle.kind === 'live');
		expect(session.frame.read(0x00)).toBe(0x5b);
		expect(session.frame.read(0xff)).toBe(0x5b);
	});

	it('ignores a port list that settles after a newer one so it cannot end the live session', async () => {
		const portA = makeFakeSerialPort(0x11);
		const portB = makeFakeSerialPort(0x22);
		let releaseFirstList: (ports: SerialPort[]) => void = () => undefined;
		let listCalls = 0;
		const serial = {
			getPorts: () => {
				listCalls += 1;
				if (listCalls > 1) return Promise.resolve([portA, portB]);
				return new Promise<SerialPort[]>((resolve) => {
					releaseFirstList = resolve;
				});
			},
			requestPort: async () => Promise.reject(new DOMException('cancelled', 'AbortError')),
			addEventListener: () => undefined,
			removeEventListener: () => undefined
		} as unknown as Serial;

		const session = createDeviceSession({ initialMode: 'serial', serial });
		session.initBrowser();
		activeSessions.push(session);
		await session.refreshPorts();
		session.selectPort(1);
		session.connect();
		await waitFor(() => session.lifecycle.kind === 'live');
		expect(session.frame.read(0)).toBe(0x22);

		releaseFirstList([portA]);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(session.lifecycle.kind).toBe('live');
		expect(session.ports.map((entry) => entry.port)).toEqual([portA, portB]);
		expect(session.selectedPortIndex).toBe(1);
	});

	it('keeps a manual port selection made while the list for a granted port is still loading', async () => {
		const portA = makeFakeSerialPort(0x11);
		const portB = makeFakeSerialPort(0x22);
		let authorized: SerialPort[] = [portA];
		const held: { release: (() => void) | null } = { release: null };
		let holdLists = false;
		const serial = {
			getPorts: () => {
				if (!holdLists) return Promise.resolve(authorized);
				return new Promise<SerialPort[]>((resolve) => {
					held.release = () => resolve(authorized);
				});
			},
			requestPort: async () => {
				authorized = [portA, portB];
				holdLists = true;
				return portB;
			},
			addEventListener: () => undefined,
			removeEventListener: () => undefined
		} as unknown as Serial;

		const session = createDeviceSession({ initialMode: 'serial', serial });
		session.initBrowser();
		activeSessions.push(session);
		await session.refreshPorts();
		expect(session.selectedPortIndex).toBe(0);

		const added = session.addPort();
		await waitFor(() => held.release !== null);
		session.selectPort(0);
		held.release?.();
		await added;
		expect(session.ports).toHaveLength(2);
		expect(session.selectedPortIndex).toBe(0);
	});

	it('clears selectedPortIndex instead of silently switching to another identical VID:PID port on disconnect', async () => {
		let portAOpens = 0;
		const portA = makeFakeSerialPort(0x11);
		const origPortAOpen = portA.open.bind(portA);
		portA.open = async (opts: SerialOptions) => {
			portAOpens += 1;
			return origPortAOpen(opts);
		};
		const portB = makeFakeSerialPort(0x22);

		let authorized: SerialPort[] = [portA, portB];
		let requestPortCalls = 0;
		const listeners = new Map<string, Set<() => void>>();

		const serial = {
			getPorts: async () => authorized,
			requestPort: async () => {
				requestPortCalls += 1;
				return Promise.reject(new DOMException('cancelled', 'AbortError'));
			},
			addEventListener: (event: string, fn: () => void) => {
				const set = listeners.get(event) ?? new Set<() => void>();
				set.add(fn);
				listeners.set(event, set);
			},
			removeEventListener: (event: string, fn: () => void) => {
				listeners.get(event)?.delete(fn);
			}
		} as unknown as Serial;

		const session = createDeviceSession({ initialMode: 'serial', serial });
		session.initBrowser();
		activeSessions.push(session);
		await session.refreshPorts();
		expect(session.ports).toHaveLength(2);

		session.selectPort(1);
		session.connect();
		await waitFor(() => session.lifecycle.kind === 'live');
		expect(session.frame.read(0)).toBe(0x22);
		expect(portAOpens).toBe(0);

		authorized = [portA];
		for (const fn of listeners.get('disconnect') ?? []) fn();
		await waitFor(() => session.lifecycle.kind === 'idle');
		expect(session.lifecycle).toEqual({ kind: 'idle', lastError: { code: 'port-lost' } });
		expect(session.selectedPortIndex).toBe(-1);

		session.connect();
		await waitFor(() => requestPortCalls === 1 && session.lifecycle.kind === 'idle');
		expect(portAOpens).toBe(0);
	});

	it('keeps selectedPortIndex cleared across a second refreshPorts after port loss so connect requests a port', async () => {
		const portA = makeFakeSerialPort(0x11);
		let portBOpens = 0;
		const portB = makeFakeSerialPort(0x22);
		const origPortBOpen = portB.open.bind(portB);
		portB.open = async (opts: SerialOptions) => {
			portBOpens += 1;
			return origPortBOpen(opts);
		};

		let authorized: SerialPort[] = [portA, portB];
		let requestPortCalls = 0;
		const listeners = new Map<string, Set<() => void>>();

		const serial = {
			getPorts: async () => authorized,
			requestPort: async () => {
				requestPortCalls += 1;
				return Promise.reject(new DOMException('cancelled', 'AbortError'));
			},
			addEventListener: (event: string, fn: () => void) => {
				const set = listeners.get(event) ?? new Set<() => void>();
				set.add(fn);
				listeners.set(event, set);
			},
			removeEventListener: (event: string, fn: () => void) => {
				listeners.get(event)?.delete(fn);
			}
		} as unknown as Serial;

		const session = createDeviceSession({ initialMode: 'serial', serial });
		session.initBrowser();
		activeSessions.push(session);
		await session.refreshPorts();
		expect(session.ports).toHaveLength(2);

		session.selectPort(0);
		session.connect();
		await waitFor(() => session.lifecycle.kind === 'live');
		expect(session.frame.read(0)).toBe(0x11);
		expect(portBOpens).toBe(0);

		authorized = [portB];
		for (const fn of listeners.get('disconnect') ?? []) fn();
		await waitFor(() => session.lifecycle.kind === 'idle');
		expect(session.lifecycle).toEqual({ kind: 'idle', lastError: { code: 'port-lost' } });
		expect(session.selectedPortIndex).toBe(-1);

		await session.refreshPorts();
		expect(session.selectedPortIndex).toBe(-1);

		session.connect();
		await waitFor(() => requestPortCalls === 1 && session.lifecycle.kind === 'idle');
		expect(portBOpens).toBe(0);

		session.selectPort(0);
		expect(session.selectedPortIndex).toBe(0);
	});
});
