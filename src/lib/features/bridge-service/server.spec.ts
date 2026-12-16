import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { Effect, Either } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
	BRIDGE_PROTOCOL_VERSION,
	decodeBridgeServerMessage,
	encodeBridgeClientMessage,
	type BridgeServerMessage
} from '../../contracts/bridge-wire';
import { RegisterDumpAssembler } from '../../contracts/register-dump';
import { bytesToHex } from '../../contracts/register-values';
import { isAllowedOrigin, isHelpRequested, parseBridgeCliArgs } from './cli';
import {
	OGP_CONTROLLER_ADDR,
	OGP_KIND_ADMISSION_REQ,
	OGP_KIND_ADMISSION_RES,
	OGP_KIND_COMMAND_ACK,
	OGP_KIND_COMMAND_REQ,
	OGP_KIND_PRINT,
	OgpFrameDecoder,
	encodeOgpFrame,
	type OgpMessage
} from './ogp';

const ROOT_DIR = resolve(process.cwd());
const BRIDGE_SCRIPT = join(ROOT_DIR, 'scripts', 'bridge.ts');
const FPGARA_FIXTURE_TEXT = readFileSync(join(ROOT_DIR, 'examples', 'fpgara_output.txt'), 'utf8');
const FPGARA_EXPECTED_HEX = bytesToHex(new RegisterDumpAssembler().push(FPGARA_FIXTURE_TEXT)[0]);
const PARTIAL_DUMP_TEXT = FPGARA_FIXTURE_TEXT.split('\n').slice(0, 12).join('\n') + '\n';

interface NodeWebSocketInit {
	readonly headers?: Record<string, string>;
}

type NodeWebSocketConstructor = new (url: string | URL, init?: NodeWebSocketInit) => WebSocket;

const NativeWebSocket = globalThis.WebSocket as unknown as NodeWebSocketConstructor;

interface RunningBridge {
	readonly url: string;
	readonly httpUrl: string;
	readonly child: ChildProcess;
	readonly stop: () => Promise<void>;
}

interface MockOgpContext {
	readonly socket: Socket;
	readonly connectionIndex: number;
	readonly commandIndex: number;
	readonly commandText: string;
	readonly slot: number;
	readonly sendPeerFrame: (source: number, kind: number, payload: Uint8Array) => void;
	readonly sendRawBytes: (bytes: Uint8Array) => void;
}

interface MockOgpServer {
	readonly port: number;
	readonly server: Server;
	readonly handshakes: Uint8Array[];
	connectionCount: () => number;
	openSocketCount: () => number;
	setCommandHandler: (handler: (ctx: MockOgpContext) => void) => void;
	close: () => Promise<void>;
}

const activeBridges: RunningBridge[] = [];
const activeMockServers: MockOgpServer[] = [];
const openSockets: WebSocket[] = [];

function peerFrame(source: number, kind: number, payload: Uint8Array): Uint8Array {
	const frame = Either.getOrThrow(encodeOgpFrame(1, kind, payload));
	frame[4] = source & 0xff;
	return frame;
}

function printFrame(slot: number, text: string): Uint8Array {
	const body = new TextEncoder().encode(text);
	const payload = new Uint8Array(body.length + 1);
	payload.set(body, 0);
	return peerFrame(OGP_CONTROLLER_ADDR + slot, OGP_KIND_PRINT, payload);
}

function ackFrame(slot: number, code = 0): Uint8Array {
	return peerFrame(OGP_CONTROLLER_ADDR + slot, OGP_KIND_COMMAND_ACK, new Uint8Array([code]));
}

function admissionOkFrame(): Uint8Array {
	return peerFrame(
		OGP_CONTROLLER_ADDR,
		OGP_KIND_ADMISSION_RES,
		new Uint8Array([0, 0xff, 3, 2, 0, 1])
	);
}

function admissionRevokedFrame(): Uint8Array {
	return peerFrame(
		OGP_CONTROLLER_ADDR,
		OGP_KIND_ADMISSION_RES,
		new Uint8Array([0, 0xff, 3, 6, 0, 0, 0, 0, 0, 0])
	);
}

function dispatchMockFrame(
	message: OgpMessage,
	socket: Socket,
	connectionIndex: number,
	commandIndex: number,
	handshakes: Uint8Array[],
	getHandler: () => (ctx: MockOgpContext) => void
): number {
	if (message.kind === OGP_KIND_ADMISSION_REQ) {
		handshakes.push(message.payload);
		socket.write(admissionOkFrame());
		return commandIndex;
	}
	if (message.kind !== OGP_KIND_COMMAND_REQ) return commandIndex;

	const nextCommandIndex = commandIndex + 1;
	const textEnd = message.payload[message.payload.length - 1] === 0 ? -1 : undefined;
	const commandText = new TextDecoder().decode(message.payload.slice(0, textEnd));
	const ctx: MockOgpContext = {
		socket,
		connectionIndex,
		commandIndex: nextCommandIndex,
		commandText,
		slot: 3,
		sendPeerFrame: (source, kind, payload) => {
			socket.write(peerFrame(source, kind, payload));
		},
		sendRawBytes: (bytes) => {
			socket.write(bytes);
		}
	};
	getHandler()(ctx);
	return nextCommandIndex;
}

function createMockOgpServer(
	initialHandler: (ctx: MockOgpContext) => void
): Promise<MockOgpServer> {
	return new Promise((resolveServer, rejectServer) => {
		let connections = 0;
		const sockets = new Set<Socket>();
		const handshakes: Uint8Array[] = [];
		let commandHandler = initialHandler;

		const server = createServer((socket) => {
			connections += 1;
			const connectionIndex = connections;
			let commandIndex = 0;
			sockets.add(socket);
			const decoder = new OgpFrameDecoder();

			socket.on('data', (chunk: Buffer) => {
				const decoded = decoder.push(new Uint8Array(chunk));
				if (Either.isLeft(decoded)) return;
				for (const message of decoded.right) {
					commandIndex = dispatchMockFrame(
						message,
						socket,
						connectionIndex,
						commandIndex,
						handshakes,
						() => commandHandler
					);
				}
			});

			socket.on('error', () => undefined);
			socket.on('close', () => {
				sockets.delete(socket);
			});
		});

		server.once('error', rejectServer);
		server.listen(0, '127.0.0.1', () => {
			const address = server.address() as AddressInfo;
			const mock: MockOgpServer = {
				port: address.port,
				server,
				handshakes,
				connectionCount: () => connections,
				openSocketCount: () => sockets.size,
				setCommandHandler: (handler) => {
					commandHandler = handler;
				},
				close: () =>
					new Promise<void>((resolveClose) => {
						for (const socket of sockets) socket.destroy();
						sockets.clear();
						server.close(() => resolveClose());
					})
			};
			activeMockServers.push(mock);
			resolveServer(mock);
		});
	});
}

function sendFpgaraDump(ctx: MockOgpContext): void {
	const split = Math.floor(FPGARA_FIXTURE_TEXT.length / 2);
	ctx.sendRawBytes(printFrame(ctx.slot, FPGARA_FIXTURE_TEXT.slice(0, split)));
	ctx.sendRawBytes(printFrame(ctx.slot, FPGARA_FIXTURE_TEXT.slice(split)));
	ctx.sendRawBytes(ackFrame(ctx.slot, 0));
}

function startBridgeProcess(extraArgs: readonly string[]): Promise<RunningBridge> {
	return new Promise((resolveReady, rejectReady) => {
		const child = spawn('bun', [BRIDGE_SCRIPT, ...extraArgs], {
			cwd: ROOT_DIR,
			stdio: ['ignore', 'pipe', 'pipe']
		});
		let stdoutBuffer = '';
		let stderrBuffer = '';
		let settled = false;

		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			child.kill();
			rejectReady(new Error(`Bridge did not emit READY in time. stderr: ${stderrBuffer}`));
		}, 5_000);

		const stop = async () => {
			if (child.exitCode !== null || child.signalCode !== null) return;
			const exited = new Promise<void>((resolveExit) => {
				child.once('exit', () => resolveExit());
			});
			child.kill('SIGTERM');
			await exited;
		};

		child.stdout.setEncoding('utf8');
		child.stderr.setEncoding('utf8');
		child.stderr.on('data', (chunk: string) => {
			stderrBuffer += chunk;
		});
		child.stdout.on('data', (chunk: string) => {
			stdoutBuffer += chunk;
			const match = /^READY\s+(ws:\/\/127\.0\.0\.1:\d+)/m.exec(stdoutBuffer);
			if (!match || settled) return;
			settled = true;
			clearTimeout(timer);
			const url = match[1];
			const handle: RunningBridge = {
				url,
				httpUrl: url.replace(/^ws:/, 'http:'),
				child,
				stop
			};
			activeBridges.push(handle);
			resolveReady(handle);
		});
		child.once('exit', (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			rejectReady(new Error(`Bridge exited early (${String(code)}): ${stderrBuffer}`));
		});
	});
}

function openSocket(
	url: string,
	origin = 'http://localhost:5173'
): Promise<{
	readonly ws: WebSocket;
	readonly ready: BridgeServerMessage;
	readonly nextFrame: () => Promise<BridgeServerMessage>;
}> {
	return new Promise((resolveSocket, rejectSocket) => {
		const ws = new NativeWebSocket(url, { headers: { origin } });
		openSockets.push(ws);
		const queued: BridgeServerMessage[] = [];
		const waiters: Array<(msg: BridgeServerMessage) => void> = [];
		let readyResolved = false;

		const nextFrame = (): Promise<BridgeServerMessage> => {
			const existing = queued.shift();
			if (existing) return Promise.resolve(existing);
			return new Promise((resolveMsg, rejectMsg) => {
				const timer = setTimeout(() => {
					rejectMsg(new Error('Timed out waiting for bridge WebSocket frame'));
				}, 5_000);
				waiters.push((msg) => {
					clearTimeout(timer);
					resolveMsg(msg);
				});
			});
		};

		ws.addEventListener('message', (event) => {
			if (typeof event.data !== 'string') return;
			const parsed = Effect.runSync(Effect.either(decodeBridgeServerMessage(event.data)));
			if (Either.isLeft(parsed)) {
				if (!readyResolved) rejectSocket(new Error(parsed.left.message));
				return;
			}
			if (!readyResolved) {
				readyResolved = true;
				resolveSocket({ ws, ready: parsed.right, nextFrame });
				return;
			}
			const waiter = waiters.shift();
			if (waiter) waiter(parsed.right);
			else queued.push(parsed.right);
		});

		ws.addEventListener('error', () => {
			if (!readyResolved) rejectSocket(new Error('WebSocket failed before ready'));
		});
	});
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
		await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 15));
	}
}

afterEach(async () => {
	while (openSockets.length > 0) {
		const ws = openSockets.pop();
		if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) {
			ws.close();
		}
	}
	while (activeBridges.length > 0) {
		const bridge = activeBridges.pop();
		if (bridge) await bridge.stop();
	}
	while (activeMockServers.length > 0) {
		const mock = activeMockServers.pop();
		if (mock) await mock.close();
	}
});

describe('bridge CLI and origin checks', () => {
	it('parses valid CLI options, normalizes origins, and detects help flags', () => {
		expect(isHelpRequested(['--help'])).toBe(true);
		expect(isHelpRequested(['-h'])).toBe(true);
		expect(isHelpRequested(['--host', '127.0.0.1'])).toBe(false);

		const parsed = Effect.runSync(
			parseBridgeCliArgs([
				'--host',
				'frame-1.local',
				'--slot',
				'7',
				'--port=5254',
				'--listen-port',
				'0',
				'--timeout',
				'1500',
				'--no-force',
				'--allow-origin',
				'https://Lomzem.github.io',
				'--allow-origin=https://Console.Example.com/'
			])
		);

		expect(parsed).toEqual({
			host: 'frame-1.local',
			slot: 7,
			port: 5254,
			listenPort: 0,
			timeoutMs: 1500,
			force: false,
			allowOrigins: ['https://lomzem.github.io', 'https://console.example.com']
		});
	});

	it.each([
		['missing --host', ['--slot', '3']],
		['invalid --host chars', ['--host', 'bad host!', '--slot', '3']],
		['missing --slot', ['--host', '127.0.0.1']],
		['out-of-range --slot', ['--host', '127.0.0.1', '--slot', '21']],
		['out-of-range --timeout', ['--host', '127.0.0.1', '--slot', '3', '--timeout', '50']],
		['removed --token flag', ['--host', '127.0.0.1', '--slot', '3', '--token', 'secret']],
		['removed --ogreg-bin flag', ['--host', '127.0.0.1', '--slot', '3', '--ogreg-bin', 'ogreg']],
		[
			'origin with path',
			['--host', '127.0.0.1', '--slot', '3', '--allow-origin', 'https://example.com/app']
		]
	])('rejects invalid CLI args: %s', (_label, argv) => {
		expect(Either.isLeft(Effect.runSync(Effect.either(parseBridgeCliArgs(argv))))).toBe(true);
	});

	it('enforces localhost, 127.0.0.1, lomzem.github.io, and configured origins', () => {
		expect(isAllowedOrigin('http://localhost:5173')).toBe(true);
		expect(isAllowedOrigin('http://127.0.0.1:4173')).toBe(true);
		expect(isAllowedOrigin('https://lomzem.github.io')).toBe(true);
		expect(isAllowedOrigin('https://Lomzem.github.io')).toBe(true);
		expect(isAllowedOrigin('https://custom.example', ['https://custom.example'])).toBe(true);
		expect(isAllowedOrigin(null)).toBe(false);
		expect(isAllowedOrigin('')).toBe(false);
		expect(isAllowedOrigin('https://evil.example')).toBe(false);
		expect(isAllowedOrigin('http://localhost:5173/path')).toBe(false);
	});
});

describe('bridge-service WebSocket v2 + persistent OGP TCP', () => {
	it('enforces Origin header (403 on missing/disallowed, allows lomzem.github.io) and reuses 1 TCP connection across 5 snapshots', async () => {
		const mock = await createMockOgpServer(sendFpgaraDump);
		const bridge = await startBridgeProcess([
			'--host',
			'127.0.0.1',
			'--port',
			String(mock.port),
			'--slot',
			'3',
			'--listen-port',
			'0'
		]);

		expect((await fetch(bridge.httpUrl)).status).toBe(403);
		expect(
			(await fetch(bridge.httpUrl, { headers: { origin: 'https://evil.example' } })).status
		).toBe(403);
		expect(
			(await fetch(bridge.httpUrl, { headers: { origin: 'https://lomzem.github.io' } })).status
		).toBe(426);

		const client = await openSocket(bridge.url, 'https://lomzem.github.io');
		expect(client.ready).toEqual({
			v: BRIDGE_PROTOCOL_VERSION,
			type: 'ready',
			target: { host: '127.0.0.1', port: mock.port, slot: 3 }
		});

		for (let run = 1; run <= 5; run += 1) {
			const id = `snap-${run}`;
			client.ws.send(
				encodeBridgeClientMessage({ v: BRIDGE_PROTOCOL_VERSION, type: 'snapshot', id })
			);
			const frame = await client.nextFrame();
			expect(frame.type).toBe('snapshot');
			if (frame.type === 'snapshot') {
				expect(frame.id).toBe(id);
				expect(frame.bytes).toBe(FPGARA_EXPECTED_HEX);
				expect(frame.raw).toContain('00: 2e 00 07 00');
			}
		}

		expect(mock.connectionCount()).toBe(1);
		expect(Array.from(mock.handshakes[0])).toEqual([0, 0xff, 3, 2, 0, 1]);

		client.ws.close();
		await waitFor(() => mock.openSocketCount() === 0);
		expect(mock.openSocketCount()).toBe(0);
	});

	it('completes immediately for ACK before/after print, split/joined chunks, excludes wrong-source output, and honors --no-force', async () => {
		const mock = await createMockOgpServer((ctx) => {
			if (ctx.commandIndex === 1) {
				ctx.sendRawBytes(
					printFrame(7, 'FOREIGN_SLOT_NOISE\n00: ff ff ff ff ff ff ff ff ff ff ff ff ff ff ff ff\n')
				);
				const joined = new Uint8Array([
					...ackFrame(ctx.slot, 0),
					...printFrame(ctx.slot, FPGARA_FIXTURE_TEXT)
				]);
				ctx.sendRawBytes(joined.slice(0, 5));
				ctx.sendRawBytes(joined.slice(5, 19));
				ctx.sendRawBytes(joined.slice(19));
				return;
			}
			if (ctx.commandIndex === 2) {
				ctx.sendRawBytes(printFrame(ctx.slot, FPGARA_FIXTURE_TEXT));
				ctx.sendRawBytes(ackFrame(ctx.slot, 0));
				return;
			}
			// Command 3: ONLY foreign slot 7 sends full dump + ACK -> must time out
			ctx.sendRawBytes(printFrame(7, FPGARA_FIXTURE_TEXT));
			ctx.sendRawBytes(ackFrame(7, 0));
		});

		const bridge = await startBridgeProcess([
			'--host',
			'127.0.0.1',
			'--port',
			String(mock.port),
			'--slot',
			'3',
			'--listen-port',
			'0',
			'--no-force',
			'--timeout',
			'200'
		]);

		const client = await openSocket(bridge.url);
		const startedAt = Date.now();
		for (const id of ['ack-before-print', 'print-before-ack']) {
			client.ws.send(
				encodeBridgeClientMessage({ v: BRIDGE_PROTOCOL_VERSION, type: 'snapshot', id })
			);
			const frame = await client.nextFrame();
			expect(frame.type).toBe('snapshot');
			if (frame.type === 'snapshot') {
				expect(frame.id).toBe(id);
				expect(frame.bytes).toBe(FPGARA_EXPECTED_HEX);
				expect(frame.raw).not.toContain('FOREIGN_SLOT_NOISE');
			}
		}
		expect(Date.now() - startedAt).toBeLessThan(1_000);
		expect(mock.connectionCount()).toBe(1);
		expect(Array.from(mock.handshakes[0])).toEqual([0, 0xff, 3, 2, 0, 0]);

		client.ws.send(
			encodeBridgeClientMessage({
				v: BRIDGE_PROTOCOL_VERSION,
				type: 'snapshot',
				id: 'foreign-only'
			})
		);
		const foreignErr = await client.nextFrame();
		expect(foreignErr.type).toBe('error');
		if (foreignErr.type === 'error') {
			expect(foreignErr.id).toBe('foreign-only');
			expect(foreignErr.code).toBe('timeout');
		}
	});

	it('tears down TCP socket and reconnects cleanly after NACK, protocol error, raw overflow, revocation, timeout, incomplete, and cancel', async () => {
		type FailureMode =
			| 'nack'
			| 'bad-utf8'
			| 'raw-overflow'
			| 'revoked'
			| 'timeout'
			| 'incomplete'
			| 'hang'
			| 'ok';
		let mode: FailureMode = 'nack';
		const mock = await createMockOgpServer((ctx) => {
			if (mode === 'nack') {
				ctx.sendRawBytes(ackFrame(ctx.slot, 2));
				return;
			}
			if (mode === 'bad-utf8') {
				ctx.sendPeerFrame(
					OGP_CONTROLLER_ADDR + ctx.slot,
					OGP_KIND_PRINT,
					new Uint8Array([0xff, 0x00])
				);
				return;
			}
			if (mode === 'raw-overflow') {
				const chunk = 'A'.repeat(4096);
				for (let index = 0; index < 17; index += 1) {
					ctx.sendRawBytes(printFrame(ctx.slot, chunk));
				}
				return;
			}
			if (mode === 'revoked') {
				ctx.sendRawBytes(admissionRevokedFrame());
				return;
			}
			if (mode === 'timeout') {
				return;
			}
			if (mode === 'incomplete') {
				ctx.sendRawBytes(ackFrame(ctx.slot, 0));
				ctx.sendRawBytes(printFrame(ctx.slot, PARTIAL_DUMP_TEXT));
				return;
			}
			if (mode === 'hang') {
				ctx.sendRawBytes(printFrame(ctx.slot, PARTIAL_DUMP_TEXT));
				return;
			}
			sendFpgaraDump(ctx);
		});

		const bridge = await startBridgeProcess([
			'--host',
			'127.0.0.1',
			'--port',
			String(mock.port),
			'--slot',
			'3',
			'--listen-port',
			'0',
			'--timeout',
			'150'
		]);

		const client = await openSocket(bridge.url);

		const cases: ReadonlyArray<readonly [FailureMode, string, string | undefined]> = [
			['nack', 'nack', undefined],
			['bad-utf8', 'protocol', undefined],
			['raw-overflow', 'protocol', undefined],
			['revoked', 'revoked', undefined],
			['timeout', 'timeout', undefined],
			['incomplete', 'incomplete', '10/16']
		];

		let expectedConnections = 0;
		for (const [nextMode, expectedCode, expectedDetail] of cases) {
			mode = nextMode;
			expectedConnections += 1;
			client.ws.send(
				encodeBridgeClientMessage({ v: BRIDGE_PROTOCOL_VERSION, type: 'snapshot', id: nextMode })
			);
			const errFrame = await client.nextFrame();
			expect(errFrame.type).toBe('error');
			if (errFrame.type === 'error') {
				expect(errFrame.id).toBe(nextMode);
				expect(errFrame.code).toBe(expectedCode);
				expect(errFrame.detail).toBe(expectedDetail);
			}
			expect(mock.connectionCount()).toBe(expectedConnections);
		}

		mode = 'hang';
		expectedConnections += 1;
		client.ws.send(
			encodeBridgeClientMessage({ v: BRIDGE_PROTOCOL_VERSION, type: 'snapshot', id: 'to-cancel' })
		);
		await waitFor(() => mock.connectionCount() === expectedConnections);
		client.ws.send(
			encodeBridgeClientMessage({ v: BRIDGE_PROTOCOL_VERSION, type: 'cancel', id: 'to-cancel' })
		);
		await waitFor(() => mock.openSocketCount() === 0);

		mode = 'ok';
		expectedConnections += 1;
		client.ws.send(
			encodeBridgeClientMessage({ v: BRIDGE_PROTOCOL_VERSION, type: 'snapshot', id: 'recovered' })
		);
		const okFrame = await client.nextFrame();
		expect(okFrame.type).toBe('snapshot');
		if (okFrame.type === 'snapshot') {
			expect(okFrame.id).toBe('recovered');
			expect(okFrame.bytes).toBe(FPGARA_EXPECTED_HEX);
		}
		expect(mock.connectionCount()).toBe(expectedConnections);
	});

	it('returns busy for overlapping requests on one client and serializes two clients over 1 TCP socket', async () => {
		const mock = await createMockOgpServer((ctx) => {
			setTimeout(() => sendFpgaraDump(ctx), 40);
		});
		const bridge = await startBridgeProcess([
			'--host',
			'127.0.0.1',
			'--port',
			String(mock.port),
			'--slot',
			'3',
			'--listen-port',
			'0'
		]);

		const clientA = await openSocket(bridge.url);
		const clientB = await openSocket(bridge.url);

		clientA.ws.send(
			encodeBridgeClientMessage({ v: BRIDGE_PROTOCOL_VERSION, type: 'snapshot', id: 'a-1' })
		);
		clientA.ws.send(
			encodeBridgeClientMessage({ v: BRIDGE_PROTOCOL_VERSION, type: 'snapshot', id: 'a-2' })
		);
		clientB.ws.send(
			encodeBridgeClientMessage({ v: BRIDGE_PROTOCOL_VERSION, type: 'snapshot', id: 'b-1' })
		);

		const firstA = await clientA.nextFrame();
		const secondA = await clientA.nextFrame();
		const firstB = await clientB.nextFrame();

		expect(firstA.type).toBe('error');
		if (firstA.type === 'error') {
			expect(firstA.id).toBe('a-2');
			expect(firstA.code).toBe('busy');
		}
		expect(secondA.type).toBe('snapshot');
		if (secondA.type === 'snapshot') expect(secondA.bytes).toBe(FPGARA_EXPECTED_HEX);

		expect(firstB.type).toBe('snapshot');
		if (firstB.type === 'snapshot') expect(firstB.bytes).toBe(FPGARA_EXPECTED_HEX);

		expect(mock.connectionCount()).toBe(1);
	});

	it('reports refused when the OGP TCP target port is closed', async () => {
		const probe = await createMockOgpServer(sendFpgaraDump);
		const closedPort = probe.port;
		await probe.close();

		const bridge = await startBridgeProcess([
			'--host',
			'127.0.0.1',
			'--port',
			String(closedPort),
			'--slot',
			'3',
			'--listen-port',
			'0'
		]);

		const client = await openSocket(bridge.url);
		client.ws.send(
			encodeBridgeClientMessage({ v: BRIDGE_PROTOCOL_VERSION, type: 'snapshot', id: 'refused-1' })
		);
		const frame = await client.nextFrame();
		expect(frame.type).toBe('error');
		if (frame.type === 'error') {
			expect(frame.id).toBe('refused-1');
			expect(frame.code).toBe('refused');
		}
	});
});
