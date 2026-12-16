import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	HEADER_SNAPSHOT_CAPTURED_AT,
	HEADER_SNAPSHOT_SEQ,
	encodeSnapshotBase64,
	encodeSseEvent,
	type StreamEvent
} from '$lib/contracts/device-api';
import { FrameStore } from './frame.svelte';
import { LOG_MAX_LINES, LogStore } from './log.svelte';
import { ServerClientError, fetchDeviceSnapshot, openDeviceStream } from './server-client';
import { createDeviceSession, formatTargetSearch, type DeviceSession } from './session.svelte';

interface StreamConnection {
	readonly url: URL;
	sendRaw(chunk: string): void;
	sendEvent(event: StreamEvent): void;
	close(): void;
}

interface MockApiServer {
	readonly baseUrl: string;
	readonly snapshotRequests: Array<{ readonly url: URL; readonly ifNoneMatch: string | null }>;
	readonly streamRequests: URL[];
	readonly streams: StreamConnection[];
	close(): Promise<void>;
}

interface MockApiHandlers {
	onSnapshot?: (req: IncomingMessage, url: URL, res: ServerResponse) => void;
	onStream?: (conn: StreamConnection, res: ServerResponse) => void;
}

async function startMockApiServer(handlers: MockApiHandlers = {}): Promise<MockApiServer> {
	const snapshotRequests: Array<{ readonly url: URL; readonly ifNoneMatch: string | null }> = [];
	const streamRequests: URL[] = [];
	const streams: StreamConnection[] = [];
	const openResponses = new Set<ServerResponse>();

	const server: Server = createServer((req, res) => {
		const url = new URL(req.url ?? '/', 'http://127.0.0.1');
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
			res.on('close', () => openResponses.delete(res));
			const conn: StreamConnection = {
				url,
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

function makeSnapshot(seed: number): Uint8Array {
	return Uint8Array.from({ length: 256 }, (_, index) => (index + seed) & 0xff);
}

const activeServers: MockApiServer[] = [];
const activeSessions: DeviceSession[] = [];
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
	vi.unstubAllGlobals();
});

describe('FrameStore sparse updates', () => {
	it('tracks initial commit, sparse diffs across commits, and reset', () => {
		const frame = new FrameStore();
		expect(frame.hasData).toBe(false);
		expect(frame.read(0)).toBeNull();
		expect(frame.isChanged(0)).toBe(false);

		const first = makeSnapshot(0);
		frame.commit(first, 100);
		expect(frame.hasData).toBe(true);
		expect(frame.revision).toBe(1);
		expect(frame.capturedAt).toBe(100);
		expect(frame.changedCount).toBe(0);
		expect(frame.read(4)).toBe(4);
		expect(frame.readPrevious(4)).toBeNull();
		expect(frame.isChanged(4)).toBe(false);

		const second = first.slice();
		second[4] = 0xab;
		frame.commit(second, 200);
		expect(frame.revision).toBe(2);
		expect(frame.changedCount).toBe(1);
		expect(frame.read(4)).toBe(0xab);
		expect(frame.readPrevious(4)).toBe(4);
		expect(frame.isChanged(4)).toBe(true);
		expect(frame.readPrevious(0)).toBeNull();
		expect(frame.isChanged(0)).toBe(false);

		const third = second.slice();
		third[9] = 0xcd;
		frame.commit(third, 300);
		expect(frame.changedCount).toBe(1);
		expect(frame.isChanged(4)).toBe(false);
		expect(frame.readPrevious(4)).toBe(4);
		expect(frame.isChanged(9)).toBe(true);
		expect(frame.readPrevious(9)).toBe(9);
		expect(frame.readPrevious(0)).toBeNull();

		frame.commit(third.slice(), 400);
		expect(frame.changedCount).toBe(0);
		expect(frame.isChanged(9)).toBe(false);

		frame.reset();
		expect(frame.hasData).toBe(false);
		expect(frame.revision).toBe(0);
		expect(frame.capturedAt).toBeNull();
		expect(frame.read(4)).toBeNull();
		expect(frame.readPrevious(4)).toBeNull();
		expect(frame.isChanged(4)).toBe(false);
	});
});

describe('LogStore ring buffer and lazy visibility', () => {
	it('suppresses reactive updates while hidden, syncs on visible, and bounds line count', async () => {
		const log = new LogStore();
		for (let index = 0; index < LOG_MAX_LINES + 25; index += 1) {
			log.append(`line-${index}\n`);
		}

		expect(log.version).toBe(0);
		expect(log.lineCount).toBe(0);

		log.setVisible(true);
		expect(log.version).toBe(1);
		expect(log.lineCount).toBe(LOG_MAX_LINES);
		expect(log.sliceLines(0, 2)).toEqual(['line-25', 'line-26']);
		expect(log.sliceLines(LOG_MAX_LINES - 1, 1)).toEqual([`line-${LOG_MAX_LINES + 24}`]);

		log.append('burst-1\n');
		log.append('burst-2\n');
		log.append('burst-3\n');
		await Promise.resolve();

		expect(log.version).toBe(2);
		expect(log.sliceLines(LOG_MAX_LINES - 3, 3)).toEqual(['burst-1', 'burst-2', 'burst-3']);
		expect(log.text()).toContain('burst-3');

		log.clear();
		expect(log.lineCount).toBe(0);
		expect(log.text()).toBe('');
		log.dispose();
	});
});

describe('server-client HTTP and SSE transport', () => {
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

describe('DeviceSession network HTTP/SSE lifecycle', () => {
	it('streams snapshots, handles ticks without redundant commits, and appends raw logs on error', async () => {
		const snap = makeSnapshot(4);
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
		expect(session.status).toEqual({ kind: 'connecting' });
		await waitFor(() => server.streams.length === 1);
		expect(server.streamRequests[0]?.searchParams.get('host')).toBe('10.0.0.9');
		expect(server.streamRequests[0]?.searchParams.get('port')).toBe('5253');
		expect(server.streamRequests[0]?.searchParams.get('slot')).toBe('4');
		expect(server.streamRequests[0]?.searchParams.get('raw')).toBe('0');

		server.streams[0]?.sendEvent({
			type: 'snapshot',
			seq: 1,
			capturedAt: 1000,
			data: encodeSnapshotBase64(snap)
		});
		await waitFor(() => session.status.kind === 'connected');
		expect(session.frame.read(0)).toBe(4);
		expect(session.frame.revision).toBe(1);

		server.streams[0]?.sendEvent({ type: 'tick', seq: 2, capturedAt: 1250 });
		await waitFor(() => session.frame.capturedAt === 1250);
		expect(session.frame.revision).toBe(1);
		expect(session.status).toEqual({ kind: 'connected' });

		server.streams[0]?.sendEvent({
			type: 'error',
			code: 'incomplete',
			detail: '5/16',
			raw: '00: 04 05\n'
		});
		await waitFor(() => session.status.kind === 'error');
		expect(session.status).toEqual({
			kind: 'error',
			error: { code: 'incomplete', detail: '5/16' }
		});
		expect(session.log.text()).toBe('00: 04 05');
	});

	it('pauses by aborting SSE, refreshes via fresh HTTP snapshot while paused, and resumes cleanly', async () => {
		const firstSnap = makeSnapshot(1);
		const freshSnap = makeSnapshot(0x40);
		const server = await startMockApiServer({
			onStream: (conn, res) => {
				res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
				conn.sendEvent({
					type: 'snapshot',
					seq: 1,
					capturedAt: 1000,
					data: encodeSnapshotBase64(firstSnap)
				});
			},
			onSnapshot: (_req, _url, res) => {
				res.writeHead(200, {
					'Content-Type': 'application/octet-stream',
					ETag: '"r2"',
					[HEADER_SNAPSHOT_SEQ]: '2',
					[HEADER_SNAPSHOT_CAPTURED_AT]: '2000'
				});
				res.end(Buffer.from(freshSnap));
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

		session.connect();
		await waitFor(() => session.status.kind === 'connected');
		expect(session.frame.read(0)).toBe(1);

		session.setPaused(true);
		expect(session.paused).toBe(true);
		expect(session.status).toEqual({ kind: 'paused' });
		expect(session.frame.read(0)).toBe(1);

		session.refreshNow();
		await waitFor(() => session.frame.read(0) === 0x40);
		expect(server.snapshotRequests).toHaveLength(1);
		expect(server.snapshotRequests[0]?.url.searchParams.get('fresh')).toBe('1');
		expect(session.status).toEqual({ kind: 'paused' });

		session.setPaused(false);
		await waitFor(() => server.streams.length === 2 && session.status.kind === 'connected');
		expect(session.paused).toBe(false);
	});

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
		await waitFor(() => session.status.kind === 'connected');
		expect(session.frame.read(0)).toBe(0x12);

		session.setIntervalMs(100);
		expect(session.status).toEqual({ kind: 'connected' });
		expect(session.frame.read(0)).toBe(0x12);
		await waitFor(() => server.streamRequests.length === 2);
		expect(server.streamRequests[1]?.searchParams.get('interval')).toBe('100');

		session.setRawLogEnabled(true);
		expect(session.status).toEqual({ kind: 'connected' });
		expect(session.frame.read(0)).toBe(0x12);
		await waitFor(() => server.streamRequests.length === 3);
		expect(server.streamRequests[2]?.searchParams.get('raw')).toBe('1');
		await waitFor(() => session.log.text() === '00: 12 13');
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
		expect(session.status).toEqual({ kind: 'connecting' });

		await waitFor(() => session.status.kind === 'connected');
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
		await waitFor(() => session.status.kind === 'connected');
		expect(session.frame.read(0)).toBe(0x10);

		// Start slow HTTP refresh while SSE advances to seq 2
		session.refreshNow();
		await waitFor(() => server.snapshotRequests.length === 1);
		server.streams[0]?.sendEvent({
			type: 'snapshot',
			seq: 2,
			capturedAt: 2000,
			data: encodeSnapshotBase64(snap2)
		});
		await waitFor(() => session.frame.read(0) === 0x20);

		releaseRefresh();
		await new Promise((r) => setTimeout(r, 40));
		expect(session.frame.read(0)).toBe(0x20);

		// While paused, older seq is ignored while newer seq is applied
		session.setPaused(true);
		snapshotMode = 'older-seq';
		session.refreshNow();
		await waitFor(() => server.snapshotRequests.length === 2);
		await new Promise((r) => setTimeout(r, 40));
		expect(session.frame.read(0)).toBe(0x20);

		snapshotMode = 'newer-seq';
		session.refreshNow();
		await waitFor(() => session.frame.read(0) === 0x30);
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
		expect(session.status).toEqual({ kind: 'connecting' });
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
		await waitFor(() => session.status.kind === 'connected');
		expect(session.frame.read(0)).toBe(0x11);

		// Manual refresh stores ETag for A
		session.refreshNow();
		await waitFor(() => session.frame.capturedAt === 2000);

		// SSE updates frame to B
		server.streams[0]?.sendEvent({
			type: 'snapshot',
			seq: 3,
			capturedAt: 3000,
			data: encodeSnapshotBase64(snapB)
		});
		await waitFor(() => session.frame.read(0) === 0x22);

		// Hardware returns to A; manual refresh must not stay stuck on B via stale 304
		session.refreshNow();
		await waitFor(() => session.frame.capturedAt === 4000);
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
		await waitFor(() => session.status.kind === 'connected');

		// Delayed HTTP refresh started before SSE error event
		session.refreshNow();
		await waitFor(() => pendingReleases.length === 1);
		server.streams[0]?.sendEvent({ type: 'error', code: 'unreachable' });
		await waitFor(() => session.status.kind === 'error');

		pendingReleases.shift()?.();
		await new Promise((r) => setTimeout(r, 40));
		expect(session.status).toEqual({ kind: 'error', error: { code: 'unreachable' } });
		expect(session.frame.read(0)).toBe(0x10);

		// Delayed HTTP refresh started before unexpected SSE stream EOF
		session.retry();
		await waitFor(() => server.streams.length === 2 && session.status.kind === 'connected');
		session.refreshNow();
		await waitFor(() => pendingReleases.length === 1);
		server.streams[1]?.close();
		await waitFor(() => session.status.kind === 'error' && !session.connected);

		pendingReleases.shift()?.();
		await new Promise((r) => setTimeout(r, 40));
		expect(session.status).toEqual({ kind: 'error', error: { code: 'disconnected' } });
		expect(session.connected).toBe(false);
		expect(session.frame.read(0)).toBe(0x10);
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
		await waitFor(() => session.status.kind === 'connected');

		server.streams[0]?.sendEvent({ type: 'error', code: 'incomplete', detail: '4/16' });
		await waitFor(() => session.status.kind === 'error');

		session.setIntervalMs(100);
		await waitFor(() => server.streamRequests.length === 2);
		expect(server.streamRequests[1]?.searchParams.get('interval')).toBe('100');

		session.setRawLogEnabled(true);
		await waitFor(() => server.streamRequests.length === 3);
		expect(server.streamRequests[2]?.searchParams.get('raw')).toBe('1');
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
		expect(session.status).toEqual({ kind: 'connecting' });

		await waitFor(() => session.status.kind === 'connected');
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
		expect(session.status).toEqual({ kind: 'connecting' });

		await waitFor(() => session.status.kind === 'idle');
		expect(session.status).toEqual({ kind: 'idle' });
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

	it('discards delayed tail row from a timed-out serial response so it never splices into retry', async () => {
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
		await waitFor(() => session.status.kind === 'error');
		expect(session.status).toEqual({
			kind: 'error',
			error: { code: 'incomplete', detail: '15/16' }
		});

		await waitFor(() => session.status.kind === 'connected');
		expect(session.frame.read(0x00)).toBe(0x5b);
		expect(session.frame.read(0xff)).toBe(0x5b);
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
		await waitFor(() => session.status.kind === 'connected');
		expect(session.frame.read(0)).toBe(0x22);
		expect(portAOpens).toBe(0);

		authorized = [portA];
		for (const fn of listeners.get('disconnect') ?? []) fn();
		await waitFor(() => session.status.kind === 'error');
		expect(session.status).toEqual({ kind: 'error', error: { code: 'port-lost' } });
		expect(session.selectedPortIndex).toBe(-1);

		session.retry();
		await waitFor(() => requestPortCalls === 1 && session.status.kind === 'idle');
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
		await waitFor(() => session.status.kind === 'connected');
		expect(session.frame.read(0)).toBe(0x11);
		expect(portBOpens).toBe(0);

		authorized = [portB];
		for (const fn of listeners.get('disconnect') ?? []) fn();
		await waitFor(() => session.status.kind === 'error');
		expect(session.status).toEqual({ kind: 'error', error: { code: 'port-lost' } });
		expect(session.selectedPortIndex).toBe(-1);

		await session.refreshPorts();
		expect(session.selectedPortIndex).toBe(-1);

		session.connect();
		await waitFor(() => requestPortCalls === 1 && session.status.kind === 'idle');
		expect(portBOpens).toBe(0);

		session.selectPort(0);
		expect(session.selectedPortIndex).toBe(0);
	});
});
