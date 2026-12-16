import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { Effect, Either } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
	HEADER_SNAPSHOT_CAPTURED_AT,
	HEADER_SNAPSHOT_SEQ,
	decodeDeviceErrorPayload,
	decodeSnapshotBase64,
	decodeSseEvent,
	type StreamEvent
} from '../../contracts/device-api';
import { RegisterDumpAssembler } from '../../contracts/register-dump';
import { bytesToHex, formatHexByte } from '../../contracts/register-values';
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
const SERVER_MAIN = join(ROOT_DIR, 'server', 'main.ts');
const FPGARA_FIXTURE = readFileSync(join(ROOT_DIR, 'examples', 'fpgara_output.txt'), 'utf8');
const FPGARA_FIXTURE_BYTES = new RegisterDumpAssembler().push(FPGARA_FIXTURE)[0];

interface MockOgpContext {
	readonly socket: Socket;
	readonly commandText: string;
	readonly slot: number;
	readonly sendRaw: (bytes: Uint8Array) => void;
}

interface MockOgpServer {
	readonly port: number;
	readonly commands: string[];
	readonly connectionCount: () => number;
	readonly openSocketCount: () => number;
	readonly setHandler: (handler: (ctx: MockOgpContext) => void) => void;
	readonly close: () => Promise<void>;
}

interface RunningServer {
	readonly url: string;
	readonly port: number;
	readonly stop: () => Promise<void>;
}

interface ParsedSseRecord {
	readonly event: StreamEvent;
	readonly rawBytes: number;
}

interface SseClient {
	readonly nextEvent: (timeoutMs?: number) => Promise<ParsedSseRecord>;
	readonly close: () => void;
}

const activeServers: RunningServer[] = [];
const activeMockPeers: MockOgpServer[] = [];
const activeSseClients: SseClient[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
	while (activeSseClients.length > 0) {
		activeSseClients.pop()?.close();
	}
	while (activeServers.length > 0) {
		const srv = activeServers.pop();
		if (srv) await srv.stop();
	}
	while (activeMockPeers.length > 0) {
		const peer = activeMockPeers.pop();
		if (peer) await peer.close();
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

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

function formatDumpFromBytes(bytes: Uint8Array): string {
	const lines: string[] = [
		'    00 01 02 03 04 05 06 07 08 09 0a 0b 0c 0d 0e 0f',
		'----------------------------------------------------'
	];
	for (let row = 0; row < 16; row += 1) {
		const offset = row * 16;
		const cells: string[] = [];
		for (let col = 0; col < 16; col += 1) {
			cells.push(formatHexByte(bytes[offset + col]).toLowerCase());
		}
		lines.push(`${formatHexByte(offset).toLowerCase()}: ${cells.join(' ')}`);
	}
	return `${lines.join('\n')}\n`;
}

function createMockOgpServer(
	slot: number,
	initialHandler: (ctx: MockOgpContext) => void
): Promise<MockOgpServer> {
	return new Promise((resolvePeer, rejectPeer) => {
		let connections = 0;
		const sockets = new Set<Socket>();
		const commands: string[] = [];
		let handler = initialHandler;

		const handleMessage = (socket: Socket, message: OgpMessage): void => {
			if (message.kind === OGP_KIND_ADMISSION_REQ) {
				socket.write(admissionOkFrame());
				return;
			}
			if (message.kind !== OGP_KIND_COMMAND_REQ) return;
			const end = message.payload[message.payload.length - 1] === 0 ? -1 : undefined;
			const commandText = new TextDecoder().decode(message.payload.slice(0, end));
			commands.push(commandText);
			handler({
				socket,
				commandText,
				slot,
				sendRaw: (bytes) => {
					socket.write(bytes);
				}
			});
		};

		const server: Server = createServer((socket) => {
			socket.setNoDelay(true);
			connections += 1;
			sockets.add(socket);
			const decoder = new OgpFrameDecoder();

			socket.on('data', (chunk: Buffer) => {
				const decoded = decoder.push(new Uint8Array(chunk));
				if (Either.isLeft(decoded)) return;
				for (const message of decoded.right) {
					handleMessage(socket, message);
				}
			});
			socket.on('error', () => undefined);
			socket.on('close', () => {
				sockets.delete(socket);
			});
		});

		server.once('error', rejectPeer);
		server.listen(0, '127.0.0.1', () => {
			const address = server.address() as AddressInfo;
			const mock: MockOgpServer = {
				port: address.port,
				commands,
				connectionCount: () => connections,
				openSocketCount: () => sockets.size,
				setHandler: (next) => {
					handler = next;
				},
				close: () =>
					new Promise<void>((resolveClose) => {
						for (const socket of sockets) socket.destroy();
						sockets.clear();
						server.close(() => resolveClose());
					})
			};
			activeMockPeers.push(mock);
			resolvePeer(mock);
		});
	});
}

function startTestServer(extraArgs: readonly string[] = []): Promise<RunningServer> {
	return new Promise((resolveReady, rejectReady) => {
		const child: ChildProcess = spawn(
			'bun',
			[SERVER_MAIN, '--host', '127.0.0.1', '--port', '0', ...extraArgs],
			{ cwd: ROOT_DIR, stdio: ['ignore', 'pipe', 'pipe'] }
		);

		let stdout = '';
		let stderr = '';
		let settled = false;

		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			child.kill('SIGKILL');
			rejectReady(new Error(`Server did not emit READY within 5s. stderr=${stderr}`));
		}, 5000);

		child.stdout?.on('data', (chunk: Buffer) => {
			stdout += chunk.toString('utf8');
			const match = /^READY (http:\/\/[^\s]+)$/m.exec(stdout);
			if (!match || settled) return;
			settled = true;
			clearTimeout(timer);
			const url = match[1];
			const port = Number.parseInt(new URL(url).port, 10);
			const running: RunningServer = {
				url,
				port,
				stop: () =>
					new Promise<void>((resolveStop) => {
						if (child.exitCode !== null) {
							resolveStop();
							return;
						}
						const killTimer = setTimeout(() => child.kill('SIGKILL'), 2000);
						child.once('exit', () => {
							clearTimeout(killTimer);
							resolveStop();
						});
						child.kill('SIGTERM');
					})
			};
			activeServers.push(running);
			resolveReady(running);
		});

		child.stderr?.on('data', (chunk: Buffer) => {
			stderr += chunk.toString('utf8');
		});
		child.once('error', (error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			rejectReady(error);
		});
		child.once('exit', (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			rejectReady(new Error(`Server exited early with code ${String(code)}: ${stderr}`));
		});
	});
}

function runHealthcheckCli(port: number): Promise<number> {
	return new Promise((resolveCode, rejectCode) => {
		const child = spawn('bun', [SERVER_MAIN, '--healthcheck', '--port', String(port)], {
			cwd: ROOT_DIR,
			stdio: ['ignore', 'ignore', 'ignore']
		});
		child.once('error', rejectCode);
		child.once('exit', (code) => resolveCode(code ?? 1));
	});
}

function parseSseBlock(block: string): ParsedSseRecord | null {
	let eventName = '';
	const dataLines: string[] = [];
	for (const line of block.split('\n')) {
		if (line.startsWith(':')) continue;
		if (line.startsWith('event:')) eventName = line.slice('event:'.length).trim();
		else if (line.startsWith('data:')) dataLines.push(line.slice('data:'.length).trimStart());
	}
	if (eventName.length === 0 || dataLines.length === 0) return null;
	const decoded = Effect.runSync(decodeSseEvent(eventName, dataLines.join('\n')));
	return { event: decoded, rawBytes: Buffer.byteLength(`${block}\n\n`, 'utf8') };
}

async function openSseClient(url: string): Promise<SseClient> {
	const controller = new AbortController();
	const response = await fetch(url, { signal: controller.signal });
	expect(response.status).toBe(200);
	expect(response.headers.get('content-type')).toContain('text/event-stream');
	const reader = response.body?.getReader();
	if (!reader) throw new Error('Expected SSE response stream body');

	const decoder = new TextDecoder();
	const queue: ParsedSseRecord[] = [];
	const waiters: Array<(record: ParsedSseRecord) => void> = [];
	let buffer = '';

	const deliver = (record: ParsedSseRecord): void => {
		const waiter = waiters.shift();
		if (waiter) waiter(record);
		else queue.push(record);
	};

	const drainBlocks = (): void => {
		for (;;) {
			const boundary = buffer.indexOf('\n\n');
			if (boundary === -1) return;
			const block = buffer.slice(0, boundary);
			buffer = buffer.slice(boundary + 2);
			const parsed = parseSseBlock(block);
			if (parsed) deliver(parsed);
		}
	};

	const readLoop = async (): Promise<void> => {
		for (;;) {
			const next = await reader.read().catch(() => ({ done: true as const, value: undefined }));
			if (next.done || next.value === undefined) return;
			buffer += decoder.decode(next.value, { stream: true });
			drainBlocks();
		}
	};
	void readLoop();

	const client: SseClient = {
		nextEvent: (timeoutMs = 3000) => {
			const existing = queue.shift();
			if (existing) return Promise.resolve(existing);
			return new Promise<ParsedSseRecord>((resolveEvent, rejectEvent) => {
				const timer = setTimeout(() => {
					const idx = waiters.indexOf(onRecord);
					if (idx !== -1) waiters.splice(idx, 1);
					rejectEvent(new Error(`Timed out waiting for SSE event after ${timeoutMs}ms`));
				}, timeoutMs);
				const onRecord = (record: ParsedSseRecord): void => {
					clearTimeout(timer);
					resolveEvent(record);
				};
				waiters.push(onRecord);
			});
		},
		close: () => {
			controller.abort();
			void reader.cancel().catch(() => undefined);
		}
	};
	activeSseClients.push(client);
	return client;
}

function sendRawHttpRequest(port: number, rawRequest: string): Promise<string> {
	return new Promise((resolveResp, rejectResp) => {
		const socket = connect({ host: '127.0.0.1', port });
		let data = '';
		socket.on('connect', () => {
			socket.write(rawRequest);
		});
		socket.on('data', (chunk: Buffer) => {
			data += chunk.toString('utf8');
			socket.end();
		});
		socket.on('end', () => resolveResp(data));
		socket.on('error', rejectResp);
	});
}

function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
	return new Promise((resolveWait, rejectWait) => {
		const started = Date.now();
		const tick = (): void => {
			if (predicate()) {
				resolveWait();
				return;
			}
			if (Date.now() - started > timeoutMs) {
				rejectWait(new Error('Condition not met within timeout'));
				return;
			}
			setTimeout(tick, 20);
		};
		tick();
	});
}

describe('device-server HTTP API and OGP acquisition', () => {
	it('serves /api/health and exits 0/1 cleanly via --healthcheck CLI', async () => {
		const server = await startTestServer(['--no-static']);
		const res = await fetch(`${server.url}/api/health`);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true });

		expect(await runHealthcheckCli(server.port)).toBe(0);
		await server.stop();
		expect(await runHealthcheckCli(server.port)).toBe(1);
	});

	it('serves binary /api/snapshot for fpgara and reg-read cards with ETag, 304, and validation errors', async () => {
		const fpgaraBytes = new Uint8Array(FPGARA_FIXTURE_BYTES);
		const fpgaraPeer = await createMockOgpServer(3, (ctx) => {
			ctx.sendRaw(printFrame(ctx.slot, formatDumpFromBytes(fpgaraBytes)));
			ctx.sendRaw(ackFrame(ctx.slot, 0));
		});

		const regReadBytes = Uint8Array.from({ length: 256 }, (_, i) => (i ^ 0x5a) & 0xff);
		const regReadPeer = await createMockOgpServer(14, (ctx) => {
			if (ctx.commandText === 'fpgara') {
				ctx.sendRaw(ackFrame(ctx.slot, 0));
				ctx.sendRaw(printFrame(ctx.slot, 'Unrecognized input: fpgara'));
				ctx.sendRaw(printFrame(ctx.slot, 'type "help" for list of available commands'));
				return;
			}
			const match = /^fpgarr 0x([0-9a-f]+)$/.exec(ctx.commandText);
			if (!match) return;
			const addr = Number.parseInt(match[1], 16);
			ctx.sendRaw(
				printFrame(
					ctx.slot,
					`Register 0x${addr.toString(16)} = 0x${formatHexByte(regReadBytes[addr]).toLowerCase()}`
				)
			);
			ctx.sendRaw(ackFrame(ctx.slot, 0));
		});

		const server = await startTestServer(['--no-static']);

		// 1. fpgara target binary snapshot + ETag + 304
		const url1 = `${server.url}/api/snapshot?host=127.0.0.1&port=${fpgaraPeer.port}&slot=3`;
		const first = await fetch(url1);
		expect(first.status).toBe(200);
		expect(first.headers.get('content-type')).toBe('application/octet-stream');
		const firstBody = new Uint8Array(await first.arrayBuffer());
		expect(firstBody).toEqual(fpgaraBytes);
		const etag1 = first.headers.get('etag');
		expect(etag1).toBeTruthy();
		expect(first.headers.get(HEADER_SNAPSHOT_SEQ)).toBe('1');
		expect(Number(first.headers.get(HEADER_SNAPSHOT_CAPTURED_AT))).toBeGreaterThan(0);

		// Conditional cached request -> 304 without extra OGP read
		const cached304 = await fetch(url1, { headers: { 'If-None-Match': etag1 ?? '' } });
		expect(cached304.status).toBe(304);
		expect(fpgaraPeer.commands).toHaveLength(1);

		// fresh=1 with unchanged bytes -> reads hardware again (seq advances to 2), returns 304
		const fresh304 = await fetch(`${url1}&fresh=1`, { headers: { 'If-None-Match': etag1 ?? '' } });
		expect(fresh304.status).toBe(304);
		expect(fresh304.headers.get(HEADER_SNAPSHOT_SEQ)).toBe('2');
		expect(fpgaraPeer.commands).toHaveLength(2);

		// Mutate one byte -> fresh=1 returns 200 with updated bytes and new ETag
		fpgaraBytes[0x10] = (fpgaraBytes[0x10] + 1) & 0xff;
		const fresh200 = await fetch(`${url1}&fresh=1`, { headers: { 'If-None-Match': etag1 ?? '' } });
		expect(fresh200.status).toBe(200);
		expect(fresh200.headers.get('etag')).not.toBe(etag1);
		expect(fresh200.headers.get(HEADER_SNAPSHOT_SEQ)).toBe('3');
		expect(new Uint8Array(await fresh200.arrayBuffer())).toEqual(fpgaraBytes);

		// 2. non-fpgara slot transparently falls back to 256-register sweep
		const url2 = `${server.url}/api/snapshot?host=127.0.0.1&port=${regReadPeer.port}&slot=14`;
		const regRes = await fetch(url2);
		expect(regRes.status).toBe(200);
		expect(new Uint8Array(await regRes.arrayBuffer())).toEqual(regReadBytes);

		// 3. Invalid target -> 400
		const badTarget = await fetch(`${server.url}/api/snapshot?host=bad%20host&slot=99`);
		expect(badTarget.status).toBe(400);
		expect(Effect.runSync(decodeDeviceErrorPayload(await badTarget.text()))).toEqual({
			code: 'invalid-target'
		});

		// 4. Closed port -> 502 error payload
		const closedPeer = await createMockOgpServer(1, () => undefined);
		const closedPort = closedPeer.port;
		await closedPeer.close();
		const unreachable = await fetch(
			`${server.url}/api/snapshot?host=127.0.0.1&port=${closedPort}&slot=1`
		);
		expect(unreachable.status).toBe(502);
		const errPayload = Effect.runSync(decodeDeviceErrorPayload(await unreachable.text()));
		expect(['refused', 'unreachable']).toContain(errPayload.code);
	});

	it('coalesces 5 concurrent snapshot and SSE requests into 1 OGP acquisition and 1 TCP connection', async () => {
		const bytes = Uint8Array.from({ length: 256 }, (_, i) => (i + 7) & 0xff);
		const peer = await createMockOgpServer(4, (ctx) => {
			setTimeout(() => {
				ctx.sendRaw(printFrame(ctx.slot, formatDumpFromBytes(bytes)));
				ctx.sendRaw(ackFrame(ctx.slot, 0));
			}, 40);
		});

		const server = await startTestServer(['--no-static']);
		const snapUrl = `${server.url}/api/snapshot?host=127.0.0.1&port=${peer.port}&slot=4&fresh=1`;

		const responses = await Promise.all(Array.from({ length: 5 }, () => fetch(snapUrl)));
		for (const res of responses) {
			expect(res.status).toBe(200);
			expect(res.headers.get(HEADER_SNAPSHOT_SEQ)).toBe('1');
			expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
		}
		expect(peer.connectionCount()).toBe(1);
		expect(peer.commands).toHaveLength(1);

		// Now test 5 concurrent SSE clients on a fresh slot (slot 5)
		const peerStream = await createMockOgpServer(5, (ctx) => {
			setTimeout(() => {
				ctx.sendRaw(printFrame(ctx.slot, formatDumpFromBytes(bytes)));
				ctx.sendRaw(ackFrame(ctx.slot, 0));
			}, 40);
		});
		const streamUrl = `${server.url}/api/stream?host=127.0.0.1&port=${peerStream.port}&slot=5&interval=1000`;
		const clients = await Promise.all(Array.from({ length: 5 }, () => openSseClient(streamUrl)));
		const firstEvents = await Promise.all(clients.map((client) => client.nextEvent()));

		const firstSeq = firstEvents[0]?.event.type === 'snapshot' ? firstEvents[0].event.seq : 0;
		expect(firstSeq).toBeGreaterThanOrEqual(2);
		for (const record of firstEvents) {
			expect(record.event.type).toBe('snapshot');
			if (record.event.type === 'snapshot') {
				expect(record.event.seq).toBe(firstSeq);
				expect(decodeSnapshotBase64(record.event.data)).toEqual(bytes);
			}
		}
		expect(peerStream.connectionCount()).toBe(1);
		expect(peerStream.commands).toHaveLength(1);
	});

	it('streams snapshot, compact tick, raw=1 vs raw=0, and error recovery over /api/stream', async () => {
		const cardBytes = Uint8Array.from({ length: 256 }, (_, i) => i);
		let failNext = false;

		const peer = await createMockOgpServer(6, (ctx) => {
			if (failNext) {
				ctx.sendRaw(ackFrame(ctx.slot, 1));
				return;
			}
			ctx.sendRaw(printFrame(ctx.slot, formatDumpFromBytes(cardBytes)));
			ctx.sendRaw(ackFrame(ctx.slot, 0));
		});

		const server = await startTestServer(['--no-static']);
		const baseUrl = `${server.url}/api/stream?host=127.0.0.1&port=${peer.port}&slot=6&interval=100`;

		const [plainClient, rawClient] = await Promise.all([
			openSseClient(baseUrl),
			openSseClient(`${baseUrl}&raw=1`)
		]);

		// Initial snapshot: raw=0 has no raw field, raw=1 includes raw dump text
		const plainSnap = await plainClient.nextEvent();
		const rawSnap = await rawClient.nextEvent();
		expect(plainSnap.event.type).toBe('snapshot');
		expect(rawSnap.event.type).toBe('snapshot');
		if (plainSnap.event.type === 'snapshot') {
			expect(plainSnap.event.raw).toBeUndefined();
			expect(decodeSnapshotBase64(plainSnap.event.data)).toEqual(cardBytes);
		}
		if (rawSnap.event.type === 'snapshot') {
			expect(rawSnap.event.raw).toContain('00: 00 01 02');
			expect(rawSnap.rawBytes).toBeGreaterThan(plainSnap.rawBytes);
		}

		// Next unchanged poll emits compact tick event
		const tick = await plainClient.nextEvent();
		expect(tick.event.type).toBe('tick');
		expect(tick.rawBytes).toBeLessThan(100);
		expect(tick.rawBytes).toBeLessThan(plainSnap.rawBytes);

		// Mutate a byte -> emits snapshot event with updated value
		cardBytes[0x22] = 0xee;
		let updatedHex = '';
		for (let attempt = 0; attempt < 5; attempt += 1) {
			const next = await plainClient.nextEvent();
			if (next.event.type !== 'snapshot') continue;
			const decoded = decodeSnapshotBase64(next.event.data);
			if (decoded && decoded[0x22] === 0xee) {
				updatedHex = bytesToHex(decoded);
				break;
			}
		}
		expect(updatedHex).toBe(bytesToHex(cardBytes));

		// Trigger device error -> emits error event, then recover -> emits snapshot/tick again
		failNext = true;
		let sawError = false;
		for (let attempt = 0; attempt < 5; attempt += 1) {
			const next = await plainClient.nextEvent();
			if (next.event.type === 'error') {
				expect(next.event.code).toBe('unsupported');
				sawError = true;
				break;
			}
		}
		expect(sawError).toBe(true);

		failNext = false;
		cardBytes[0x22] = 0x77;
		const recovered = await plainClient.nextEvent(3000);
		expect(recovered.event.type).toBe('snapshot');
		if (recovered.event.type === 'snapshot') {
			expect(decodeSnapshotBase64(recovered.event.data)?.[0x22]).toBe(0x77);
		}
	});

	it('isolates subscriber disconnects and closes idle OGP connections after idleTimeoutMs', async () => {
		const cardBytes = Uint8Array.from({ length: 256 }, (_, i) => (i * 3) & 0xff);
		const peer = await createMockOgpServer(7, (ctx) => {
			ctx.sendRaw(printFrame(ctx.slot, formatDumpFromBytes(cardBytes)));
			ctx.sendRaw(ackFrame(ctx.slot, 0));
		});

		const server = await startTestServer(['--no-static', '--idle-ms', '150']);
		const streamUrl = `${server.url}/api/stream?host=127.0.0.1&port=${peer.port}&slot=7&interval=100`;

		const sub1 = await openSseClient(streamUrl);
		const sub2 = await openSseClient(streamUrl);
		expect((await sub1.nextEvent()).event.type).toBe('snapshot');
		expect((await sub2.nextEvent()).event.type).toBe('snapshot');
		expect(peer.openSocketCount()).toBe(1);

		// Sub1 disconnects -> sub2 continues unaffected on same TCP socket
		sub1.close();
		const sub2Next = await sub2.nextEvent();
		expect(['tick', 'snapshot']).toContain(sub2Next.event.type);
		expect(peer.connectionCount()).toBe(1);
		expect(peer.openSocketCount()).toBe(1);

		// Sub2 disconnects -> idle eviction closes the OGP TCP socket cleanly
		sub2.close();
		await waitUntil(() => peer.openSocketCount() === 0, 2000);
		expect(peer.openSocketCount()).toBe(0);
	});

	it('uses content-addressed ETags and monotonic seq across idle eviction and byte changes', async () => {
		const cardBytes = Uint8Array.from({ length: 256 }, (_, i) => i & 0xff);
		const peer = await createMockOgpServer(8, (ctx) => {
			ctx.sendRaw(printFrame(ctx.slot, formatDumpFromBytes(cardBytes)));
			ctx.sendRaw(ackFrame(ctx.slot, 0));
		});

		const server = await startTestServer(['--no-static', '--idle-ms', '80']);
		const url = `${server.url}/api/snapshot?host=127.0.0.1&port=${peer.port}&slot=8`;

		const first = await fetch(url);
		expect(first.status).toBe(200);
		const etag1 = first.headers.get('etag') ?? '';
		const seq1 = Number(first.headers.get(HEADER_SNAPSHOT_SEQ));
		expect(etag1).toMatch(/^"s-[0-9a-f]{16}"$/);
		expect(seq1).toBe(1);

		await waitUntil(() => peer.openSocketCount() === 0, 2000);

		cardBytes[0x05] = 0xfe;
		const afterEvict = await fetch(url, { headers: { 'If-None-Match': etag1 } });
		expect(afterEvict.status).toBe(200);
		const etag2 = afterEvict.headers.get('etag') ?? '';
		const seq2 = Number(afterEvict.headers.get(HEADER_SNAPSHOT_SEQ));
		expect(etag2).not.toBe(etag1);
		expect(seq2).toBeGreaterThan(seq1);
		expect(new Uint8Array(await afterEvict.arrayBuffer())).toEqual(cardBytes);
	});

	it('delivers error (never stale pre-outage snapshot) to new subscribers during error state and preserves backoff under churn', async () => {
		const cardBytes = Uint8Array.from({ length: 256 }, (_, i) => (i + 1) & 0xff);
		let fail = false;
		const peer = await createMockOgpServer(9, (ctx) => {
			if (fail) {
				ctx.sendRaw(ackFrame(ctx.slot, 1));
				return;
			}
			ctx.sendRaw(printFrame(ctx.slot, formatDumpFromBytes(cardBytes)));
			ctx.sendRaw(ackFrame(ctx.slot, 0));
		});

		const server = await startTestServer(['--no-static']);
		const streamUrl = `${server.url}/api/stream?host=127.0.0.1&port=${peer.port}&slot=9&interval=100`;
		const snapUrl = `${server.url}/api/snapshot?host=127.0.0.1&port=${peer.port}&slot=9`;

		const primary = await openSseClient(streamUrl);
		expect((await primary.nextEvent()).event.type).toBe('snapshot');

		// Churn secondary subscribers rapidly while healthy -> primary must not starve
		const churners: SseClient[] = [];
		for (let i = 0; i < 4; i += 1) {
			const c = await openSseClient(streamUrl);
			churners.push(c);
			await new Promise((r) => setTimeout(r, 25));
			c.close();
		}
		const liveEvent = await primary.nextEvent(600);
		expect(['tick', 'snapshot']).toContain(liveEvent.event.type);

		// Enter error state
		fail = true;
		let sawErr = false;
		for (let attempt = 0; attempt < 5; attempt += 1) {
			const ev = await primary.nextEvent(1500);
			if (ev.event.type === 'error') {
				sawErr = true;
				break;
			}
		}
		expect(sawErr).toBe(true);
		const commandsAtError = peer.commands.length;

		// New subscriber during error state must receive error event, NOT stale pre-outage snapshot
		const lateSub = await openSseClient(streamUrl);
		const lateFirst = await lateSub.nextEvent(1000);
		expect(lateFirst.event.type).toBe('error');

		// Non-fresh snapshot and subscriber disconnect must NOT cancel error backoff
		const nonFresh = await fetch(snapUrl);
		expect(nonFresh.status).toBe(502);
		lateSub.close();
		await new Promise((r) => setTimeout(r, 200));
		expect(peer.commands.length).toBe(commandsAtError);
	});

	it('unsubscribes and evicts cleanly when initial SSE enqueue throws synchronously during hub.subscribe', async () => {
		const cardBytes = Uint8Array.from({ length: 256 }, (_, i) => i & 0xff);
		const peer = await createMockOgpServer(10, (ctx) => {
			ctx.sendRaw(printFrame(ctx.slot, formatDumpFromBytes(cardBytes)));
			ctx.sendRaw(ackFrame(ctx.slot, 0));
		});

		const httpServerPath = resolve(ROOT_DIR, 'src/lib/features/device-server/http-server.ts');
		const script = `
			import { startDeviceServer } from ${JSON.stringify(httpServerPath)};
			const peerPort = Number(process.env.PEER_PORT);
			const handle = startDeviceServer({
				host: '127.0.0.1',
				port: 0,
				staticDir: null,
				timeoutMs: 2000,
				idleTimeoutMs: 60,
				force: true,
				regReadConcurrency: 1,
				sseHeartbeatMs: 15000,
				debug: false
			});
			const warm = await fetch(handle.url + '/api/snapshot?host=127.0.0.1&port=' + peerPort + '&slot=10');
			if (warm.status !== 200) throw new Error('warm failed');

			const origEnqueue = ReadableStreamDefaultController.prototype.enqueue;
			let threw = false;
			ReadableStreamDefaultController.prototype.enqueue = function (...args) {
				if (!threw) {
					threw = true;
					throw new TypeError('simulated sync enqueue failure');
				}
				return origEnqueue.apply(this, args);
			};

			const streamRes = await fetch(handle.url + '/api/stream?host=127.0.0.1&port=' + peerPort + '&slot=10&interval=100');
			await streamRes.text().catch(() => '');
			process.stdout.write(JSON.stringify({ threw }) + '\\n');
			await new Promise((resolve) => {
				process.stdin.resume();
				process.stdin.once('end', resolve);
			});
			handle.stop();
		`;

		const child = spawn('bun', ['-e', script], {
			cwd: ROOT_DIR,
			env: { ...process.env, PEER_PORT: String(peer.port) },
			stdio: ['pipe', 'pipe', 'pipe']
		});
		let err = '';
		child.stderr.on('data', (chunk: Buffer) => {
			err += chunk.toString('utf8');
		});

		const stopChild = (): Promise<number | null> => {
			if (child.exitCode !== null) return Promise.resolve(child.exitCode);
			child.stdin.end();
			return new Promise<number | null>((resolveExit) => {
				child.once('close', (code) => resolveExit(code));
			});
		};

		const ready = new Promise<{ readonly threw: boolean }>((resolveReady, rejectReady) => {
			let out = '';
			child.stdout.on('data', (chunk: Buffer) => {
				out += chunk.toString('utf8');
				const newline = out.indexOf('\n');
				if (newline !== -1) {
					resolveReady(JSON.parse(out.slice(0, newline)) as { readonly threw: boolean });
				}
			});
			child.once('error', rejectReady);
			child.once('close', (code) => {
				rejectReady(new Error(`Bun child exited early (${String(code)}): ${err}`));
			});
		});

		await (async () => {
			const result = await ready;
			expect(result.threw).toBe(true);
			const commandsAfterStream = peer.commands.length;
			expect(commandsAfterStream).toBe(1);

			// Server stays alive past 2 * idleTimeoutMs (120ms) and 2 * poll interval (200ms)
			await new Promise((r) => setTimeout(r, 250));
			expect(child.exitCode).toBeNull();
			expect(peer.openSocketCount()).toBe(0);
			expect(peer.commands.length).toBe(commandsAfterStream);

			const exitCode = await stopChild();
			expect(exitCode, err).toBe(0);
		})().finally(() => stopChild());
	});
});

describe('device-server static asset serving', () => {
	it('negotiates br/gzip/identity, sets distinct ETags/304/Cache-Control, handles HEAD, and blocks traversal', async () => {
		const outerDir = mkdtempSync(join(tmpdir(), 'regmon-static-'));
		tempDirs.push(outerDir);
		const staticDir = join(outerDir, 'public');
		mkdirSync(join(staticDir, '_app', 'immutable'), { recursive: true });
		writeFileSync(join(outerDir, 'secret.txt'), 'top-secret');
		symlinkSync(join(outerDir, 'secret.txt'), join(staticDir, 'escape-link.txt'));

		const indexHtml = '<!doctype html><html><body><h1>Regmon</h1></body></html>';
		const appJs = 'export const version = "v2"; console.log(version);';
		writeFileSync(join(staticDir, 'index.html'), indexHtml);
		writeFileSync(join(staticDir, 'index.html.gz'), gzipSync(indexHtml));
		writeFileSync(join(staticDir, 'index.html.br'), brotliCompressSync(indexHtml));
		writeFileSync(join(staticDir, '_app', 'immutable', 'app.js'), appJs);
		writeFileSync(join(staticDir, '_app', 'immutable', 'app.js.gz'), gzipSync(appJs));
		writeFileSync(join(staticDir, '_app', 'immutable', 'app.js.br'), brotliCompressSync(appJs));

		const server = await startTestServer(['--static-dir', staticDir]);

		// GET / with br accepted -> serves .br with text/html, Vary, no-cache
		const brRes = await fetch(`${server.url}/`, { headers: { 'Accept-Encoding': 'br, gzip' } });
		expect(brRes.status).toBe(200);
		expect(brRes.headers.get('content-type')).toBe('text/html; charset=utf-8');
		expect(brRes.headers.get('content-encoding')).toBe('br');
		expect(brRes.headers.get('vary')).toBe('Accept-Encoding');
		expect(brRes.headers.get('cache-control')).toBe('no-cache');
		const brEtag = brRes.headers.get('etag');
		expect(brEtag).toBeTruthy();

		// br;q=0, gzip;q=1 -> serves .gz with distinct ETag
		const gzRes = await fetch(`${server.url}/`, {
			headers: { 'Accept-Encoding': 'br;q=0, gzip;q=1' }
		});
		expect(gzRes.status).toBe(200);
		expect(gzRes.headers.get('content-encoding')).toBe('gzip');
		const gzEtag = gzRes.headers.get('etag');
		expect(gzEtag).toBeTruthy();
		expect(gzEtag).not.toBe(brEtag);

		// RFC 9110 quality ranking: br;q=0.1, gzip;q=1 -> prefers gzip over lower-q br
		const qRankRes = await fetch(`${server.url}/`, {
			headers: { 'Accept-Encoding': 'br;q=0.1, gzip;q=1' }
		});
		expect(qRankRes.status).toBe(200);
		expect(qRankRes.headers.get('content-encoding')).toBe('gzip');

		// RFC 9110 quality ranking: identity;q=0.8 beats br;q=0.5
		const idPrefRes = await fetch(`${server.url}/`, {
			headers: { 'Accept-Encoding': 'br;q=0.5, identity;q=0.8' }
		});
		expect(idPrefRes.status).toBe(200);
		expect(idPrefRes.headers.get('content-encoding')).toBeNull();

		// RFC 9110 unacceptable encoding: identity;q=0, *;q=0 -> 406 Not Acceptable with Vary
		const notAccRes = await fetch(`${server.url}/`, {
			headers: { 'Accept-Encoding': 'identity;q=0, *;q=0' }
		});
		expect(notAccRes.status).toBe(406);
		expect(notAccRes.headers.get('vary')).toBe('Accept-Encoding');

		// identity only -> serves uncompressed with distinct ETag
		const idRes = await fetch(`${server.url}/`, {
			headers: { 'Accept-Encoding': 'br;q=0, gzip;q=0, identity;q=1' }
		});
		expect(idRes.status).toBe(200);
		expect(idRes.headers.get('content-encoding')).toBeNull();
		expect(await idRes.text()).toBe(indexHtml);
		const idEtag = idRes.headers.get('etag');
		expect(idEtag).not.toBe(brEtag);
		expect(idEtag).not.toBe(gzEtag);

		// If-None-Match returns 304 Not Modified
		const notMod = await fetch(`${server.url}/`, {
			headers: { 'Accept-Encoding': 'br;q=0, gzip;q=0', 'If-None-Match': idEtag ?? '' }
		});
		expect(notMod.status).toBe(304);
		expect(await notMod.text()).toBe('');

		// HEAD returns 200 with Content-Length and empty body
		const headRes = await fetch(`${server.url}/index.html`, {
			method: 'HEAD',
			headers: { 'Accept-Encoding': 'identity' }
		});
		expect(headRes.status).toBe(200);
		expect(headRes.headers.get('content-length')).toBe(String(Buffer.byteLength(indexHtml)));
		expect(await headRes.text()).toBe('');

		// Immutable hashed asset cache headers
		const immRes = await fetch(`${server.url}/_app/immutable/app.js`, {
			headers: { 'Accept-Encoding': 'identity' }
		});
		expect(immRes.status).toBe(200);
		expect(immRes.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
		expect(immRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');

		// Missing asset returns 404 (never index.html)
		const missingRes = await fetch(`${server.url}/_app/immutable/missing.js`);
		expect(missingRes.status).toBe(404);

		// Method restriction -> 405
		const postRes = await fetch(`${server.url}/index.html`, { method: 'POST' });
		expect(postRes.status).toBe(405);

		// Path traversal and symlink escape rejections
		const rawTraversal = await sendRawHttpRequest(
			server.port,
			'GET /../secret.txt HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'
		);
		expect(rawTraversal).not.toContain('top-secret');
		expect(rawTraversal.startsWith('HTTP/1.1 400') || rawTraversal.startsWith('HTTP/1.1 404')).toBe(
			true
		);

		const encodedTraversal = await fetch(`${server.url}/%2e%2e/secret.txt`);
		expect([400, 404]).toContain(encodedTraversal.status);
		expect(await encodedTraversal.text()).not.toContain('top-secret');

		const nullBytePath = await sendRawHttpRequest(
			server.port,
			'GET /index.html%00.txt HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'
		);
		expect(nullBytePath.startsWith('HTTP/1.1 400')).toBe(true);

		const symlinkEscape = await fetch(`${server.url}/escape-link.txt`);
		expect(symlinkEscape.status).toBe(404);
		expect(await symlinkEscape.text()).not.toContain('top-secret');
	});
});
