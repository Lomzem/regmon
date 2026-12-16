import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { BRIDGE_PROTOCOL_VERSION } from '$lib/contracts/bridge-wire';
import { bytesToHex } from '$lib/contracts/register-values';
import { FrameStore } from './frame.svelte';
import { LOG_MAX_LINES, LogStore } from './log.svelte';
import { createDeviceSession, type DeviceSession } from './session.svelte';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

interface TestWsConnection {
	sendText(text: string): void;
	close(): void;
}

interface TestWsServer {
	readonly url: string;
	readonly received: string[];
	readonly sockets: TestWsConnection[];
	close(): Promise<void>;
}

function encodeWsTextFrame(text: string): Buffer {
	const payload = Buffer.from(text, 'utf8');
	if (payload.length < 126) {
		return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
	}
	const header = Buffer.alloc(4);
	header[0] = 0x81;
	header[1] = 126;
	header.writeUInt16BE(payload.length, 2);
	return Buffer.concat([header, payload]);
}

function unmaskPayload(payload: Buffer, mask: Buffer): void {
	for (let index = 0; index < payload.length; index += 1) {
		payload[index] ^= mask[index % 4];
	}
}

function readNextWsFrame(
	buffer: Buffer,
	offset: number
): { readonly nextOffset: number; readonly opcode: number; readonly payload: Buffer } | null {
	if (offset + 2 > buffer.length) return null;
	const opcode = buffer[offset] & 0x0f;
	const masked = (buffer[offset + 1] & 0x80) !== 0;
	let length = buffer[offset + 1] & 0x7f;
	let headerSize = 2;

	if (length === 126) {
		if (offset + 4 > buffer.length) return null;
		length = buffer.readUInt16BE(offset + 2);
		headerSize = 4;
	}
	const maskSize = masked ? 4 : 0;
	const frameEnd = offset + headerSize + maskSize + length;
	if (frameEnd > buffer.length) return null;

	const payload = Buffer.from(buffer.subarray(offset + headerSize + maskSize, frameEnd));
	if (masked) {
		unmaskPayload(payload, buffer.subarray(offset + headerSize, offset + headerSize + 4));
	}
	return { nextOffset: frameEnd, opcode, payload };
}

function decodeWsFrames(
	buffer: Buffer,
	onText: (text: string) => void,
	onClose: () => void
): Buffer {
	let offset = 0;
	while (offset < buffer.length) {
		const frame = readNextWsFrame(buffer, offset);
		if (!frame) break;
		offset = frame.nextOffset;
		if (frame.opcode === 0x08) onClose();
		else if (frame.opcode === 0x01) onText(frame.payload.toString('utf8'));
	}
	return buffer.subarray(offset);
}

async function startTestWsServer(
	onOpen: (conn: TestWsConnection) => void,
	onMessage?: (text: string, conn: TestWsConnection) => void
): Promise<TestWsServer> {
	const received: string[] = [];
	const sockets: TestWsConnection[] = [];
	const rawSockets = new Set<Socket>();

	const server: Server = createServer();
	server.on('upgrade', (request, socket: Socket) => {
		const key = request.headers['sec-websocket-key'];
		if (typeof key !== 'string') {
			socket.destroy();
			return;
		}
		rawSockets.add(socket);
		const accept = createHash('sha1')
			.update(key + WS_GUID)
			.digest('base64');
		socket.write(
			`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
		);

		const conn: TestWsConnection = {
			sendText(text: string) {
				if (!socket.destroyed) socket.write(encodeWsTextFrame(text));
			},
			close() {
				if (!socket.destroyed) socket.end();
			}
		};
		sockets.push(conn);

		let pending: Buffer = Buffer.alloc(0);
		socket.on('data', (chunk: Buffer) => {
			pending = decodeWsFrames(
				Buffer.concat([pending, chunk]),
				(text) => {
					received.push(text);
					onMessage?.(text, conn);
				},
				() => socket.end()
			);
		});
		socket.on('close', () => rawSockets.delete(socket));
		onOpen(conn);
	});

	await new Promise<void>((resolve) => {
		server.listen(0, '127.0.0.1', () => resolve());
	});
	const address = server.address() as AddressInfo;

	return {
		url: `ws://127.0.0.1:${address.port}`,
		received,
		sockets,
		close: async () => {
			for (const socket of rawSockets) socket.destroy();
			rawSockets.clear();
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

const activeServers: TestWsServer[] = [];
const activeSessions: DeviceSession[] = [];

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

describe('DeviceSession bridge lifecycle', () => {
	it('connects optimistically, reaches live, collapses setup, and detects target mismatch', async () => {
		const snapBytes = makeSnapshot(1);
		const snapHex = bytesToHex(snapBytes);
		const server = await startTestWsServer(
			(conn) => {
				conn.sendText(
					JSON.stringify({
						v: BRIDGE_PROTOCOL_VERSION,
						type: 'ready',
						target: { host: '192.0.2.10', port: 5253, slot: 4 }
					})
				);
			},
			(text, conn) => {
				const frame = JSON.parse(text) as { type: string; id: string };
				if (frame.type === 'snapshot') {
					conn.sendText(
						JSON.stringify({
							v: BRIDGE_PROTOCOL_VERSION,
							type: 'snapshot',
							id: frame.id,
							bytes: snapHex,
							raw: '00: 01 02\n'
						})
					);
				}
			}
		);
		activeServers.push(server);

		const commits: string[] = [];
		const session = createDeviceSession({
			initialMode: 'bridge',
			initialBridgeHost: '192.0.2.10',
			initialBridgeSlot: '4',
			initialBridgeWsUrl: server.url,
			serial: null,
			onConfigCommit: (cfg) => commits.push(`${cfg.bridgeHost}:${cfg.bridgeSlot}`)
		});
		activeSessions.push(session);
		session.setSetupOpen(true);

		session.connect();
		expect(session.status).toEqual({ kind: 'connecting' });

		await waitFor(() => session.status.kind === 'live');
		expect(session.connectedTarget).toEqual({ host: '192.0.2.10', port: 5253, slot: 4 });
		expect(session.setupOpen).toBe(false);
		expect(session.frame.read(0)).toBe(1);
		expect(session.targetMismatch).toBe(false);

		session.setBridgeHost('192.0.2.99');
		expect(commits).toEqual([]);
		expect(session.targetMismatch).toBe(true);

		session.commitBridgeConfig();
		expect(commits).toEqual(['192.0.2.99:4']);
	});

	it('sends cancel frame and returns synchronously to idle when cancelling an in-flight snapshot', async () => {
		const server = await startTestWsServer((conn) => {
			conn.sendText(
				JSON.stringify({
					v: BRIDGE_PROTOCOL_VERSION,
					type: 'ready',
					target: { host: '192.0.2.10', port: 5253, slot: 4 }
				})
			);
		});
		activeServers.push(server);

		const session = createDeviceSession({
			initialMode: 'bridge',
			initialBridgeWsUrl: server.url,
			serial: null
		});
		activeSessions.push(session);

		session.connect();
		await waitFor(() => server.received.length >= 1);
		expect(session.status).toEqual({ kind: 'waiting' });

		const cancelPromise = session.cancel();
		expect(session.status).toEqual({ kind: 'idle' });
		await cancelPromise;

		await waitFor(() =>
			server.received.some((raw) => (JSON.parse(raw) as { type: string }).type === 'cancel')
		);
		const cancelFrame = server.received
			.map((raw) => JSON.parse(raw) as { v: number; type: string; id: string })
			.find((frame) => frame.type === 'cancel');
		expect(cancelFrame).toMatchObject({ v: BRIDGE_PROTOCOL_VERSION, type: 'cancel' });
	});

	it('transitions to ws-closed error on unexpected bridge disconnect', async () => {
		const server = await startTestWsServer((conn) => {
			conn.sendText(
				JSON.stringify({
					v: BRIDGE_PROTOCOL_VERSION,
					type: 'ready',
					target: { host: '192.0.2.10', port: 5253, slot: 4 }
				})
			);
		});
		activeServers.push(server);

		const session = createDeviceSession({
			initialMode: 'bridge',
			initialBridgeWsUrl: server.url,
			serial: null
		});
		activeSessions.push(session);

		session.connect();
		await waitFor(() => session.status.kind === 'waiting');

		server.sockets[0]?.close();
		await waitFor(() => session.status.kind === 'error');
		expect(session.status).toEqual({ kind: 'error', error: { code: 'ws-closed' } });
		expect(session.connectedTarget).toBeNull();
	});

	it('reports version-mismatch when bridge speaks legacy v1 protocol', async () => {
		const server = await startTestWsServer((conn) => {
			conn.sendText(
				JSON.stringify({
					version: 1,
					type: 'ready',
					target: { host: '192.0.2.10', port: 5253, slot: 4 }
				})
			);
		});
		activeServers.push(server);

		const session = createDeviceSession({
			initialMode: 'bridge',
			initialBridgeWsUrl: server.url,
			serial: null
		});
		activeSessions.push(session);

		session.connect();
		await waitFor(() => session.status.kind === 'error');
		expect(session.status).toEqual({ kind: 'error', error: { code: 'version-mismatch' } });
	});

	it('aborts a silent WebSocket handshake immediately on cancel instead of waiting for deadline', async () => {
		const server = await startTestWsServer(() => {
			// Intentionally silent: never sends ready frame
		});
		activeServers.push(server);

		const session = createDeviceSession({
			initialMode: 'bridge',
			initialBridgeWsUrl: server.url,
			connectTimeoutMs: 700,
			serial: null
		});
		activeSessions.push(session);

		session.connect();
		await waitFor(() => server.sockets.length === 1);
		expect(session.status).toEqual({ kind: 'connecting' });

		const startedAt = Date.now();
		await session.cancel();
		const elapsedMs = Date.now() - startedAt;

		expect(session.status).toEqual({ kind: 'idle' });
		expect(elapsedMs).toBeLessThan(150);
	});

	it('appends partial raw output from incomplete bridge errors into LogStore', async () => {
		const partialRaw = '00: 2e 00 07 00\n10: 93 00 00 00\n';
		const server = await startTestWsServer(
			(conn) => {
				conn.sendText(
					JSON.stringify({
						v: BRIDGE_PROTOCOL_VERSION,
						type: 'ready',
						target: { host: '192.0.2.10', port: 5253, slot: 4 }
					})
				);
			},
			(text, conn) => {
				const frame = JSON.parse(text) as { type: string; id: string };
				if (frame.type === 'snapshot') {
					conn.sendText(
						JSON.stringify({
							v: BRIDGE_PROTOCOL_VERSION,
							type: 'error',
							id: frame.id,
							code: 'incomplete',
							message: 'incomplete register dump (2/16 rows)',
							detail: '2/16',
							raw: partialRaw
						})
					);
				}
			}
		);
		activeServers.push(server);

		const session = createDeviceSession({
			initialMode: 'bridge',
			initialBridgeWsUrl: server.url,
			serial: null
		});
		activeSessions.push(session);
		session.setPaused(true);

		session.connect();
		await waitFor(() => session.status.kind === 'error');
		expect(session.status).toEqual({
			kind: 'error',
			error: { code: 'incomplete', detail: '2/16' }
		});
		expect(session.log.text()).toBe('00: 2e 00 07 00\n10: 93 00 00 00');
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
		activeSessions.push(session);

		session.connect();
		expect(session.status).toEqual({ kind: 'connecting' });

		await waitFor(() => session.status.kind === 'live');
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
		activeSessions.push(session);

		session.connect();
		expect(session.status).toEqual({ kind: 'connecting' });

		await waitFor(() => session.status.kind === 'idle');
		expect(session.status).toEqual({ kind: 'idle' });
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
				// Delayed final row from timed-out response A arrives first, then full response B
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
		activeSessions.push(session);
		await session.refreshPorts();

		session.connect();
		await waitFor(() => session.status.kind === 'error');
		expect(session.status).toEqual({
			kind: 'error',
			error: { code: 'incomplete', detail: '15/16' }
		});

		await waitFor(() => session.status.kind === 'live');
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
		activeSessions.push(session);
		await session.refreshPorts();
		expect(session.ports).toHaveLength(2);

		session.selectPort(1);
		session.connect();
		await waitFor(() => session.status.kind === 'live');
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
		activeSessions.push(session);
		await session.refreshPorts();
		expect(session.ports).toHaveLength(2);

		session.selectPort(0);
		session.connect();
		await waitFor(() => session.status.kind === 'live');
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
