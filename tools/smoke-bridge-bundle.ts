import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Effect, Either } from 'effect';
import {
	BRIDGE_PROTOCOL_VERSION,
	decodeBridgeServerMessage,
	encodeBridgeClientMessage,
	type BridgeServerMessage
} from '../src/lib/contracts/bridge-wire';
import { RegisterDumpAssembler } from '../src/lib/contracts/register-dump';
import { bytesToHex } from '../src/lib/contracts/register-values';
import {
	OGP_CONTROLLER_ADDR,
	OGP_KIND_ADMISSION_REQ,
	OGP_KIND_ADMISSION_RES,
	OGP_KIND_COMMAND_ACK,
	OGP_KIND_COMMAND_REQ,
	OGP_KIND_PRINT,
	OgpFrameDecoder,
	encodeOgpFrame
} from '../src/lib/features/bridge-service/ogp';

const ROOT_DIR = resolve(process.cwd());
const BUNDLE_PATH = join(ROOT_DIR, 'static', 'bridge.js');
const FPGARA_FIXTURE = readFileSync(join(ROOT_DIR, 'examples', 'fpgara_output.txt'), 'utf8');
const EXPECTED_HEX = bytesToHex(new RegisterDumpAssembler().push(FPGARA_FIXTURE)[0]);
const SMOKE_ORIGIN = 'https://lomzem.github.io';
const SNAPSHOT_COUNT = 3;

interface MockSocketData {
	readonly decoder: OgpFrameDecoder;
}

interface SmokeWebSocketInit {
	readonly headers?: Record<string, string>;
}

type SmokeWebSocketConstructor = new (url: string | URL, init?: SmokeWebSocketInit) => WebSocket;

const BunWebSocket = globalThis.WebSocket as unknown as SmokeWebSocketConstructor;

function peerFrame(source: number, kind: number, payload: Uint8Array): Uint8Array {
	const frame = Either.getOrThrow(encodeOgpFrame(1, kind, payload));
	frame[4] = source & 0xff;
	return frame;
}

function printFrame(slot: number, text: string): Uint8Array {
	const encoded = new TextEncoder().encode(text);
	const payload = new Uint8Array(encoded.length + 1);
	payload.set(encoded, 0);
	return peerFrame(OGP_CONTROLLER_ADDR + slot, OGP_KIND_PRINT, payload);
}

function ackFrame(slot: number): Uint8Array {
	return peerFrame(OGP_CONTROLLER_ADDR + slot, OGP_KIND_COMMAND_ACK, new Uint8Array([0]));
}

function admissionOkFrame(): Uint8Array {
	return peerFrame(
		OGP_CONTROLLER_ADDR,
		OGP_KIND_ADMISSION_RES,
		new Uint8Array([0, 0xff, 3, 2, 0, 1])
	);
}

function ensureBundleBuilt(): number {
	if (!existsSync(BUNDLE_PATH)) {
		const build = Bun.spawnSync(['bun', 'run', 'build:bridge'], {
			cwd: ROOT_DIR,
			stdout: 'pipe',
			stderr: 'pipe'
		});
		if (build.exitCode !== 0) {
			throw new Error(`build:bridge failed: ${build.stderr.toString()}`);
		}
	}
	return statSync(BUNDLE_PATH).size;
}

function startMockOgpServer(): {
	readonly port: number;
	readonly connectionCount: () => number;
	readonly stop: () => void;
} {
	let tcpConnections = 0;
	const splitAt = Math.floor(FPGARA_FIXTURE.length / 2);

	const listener = Bun.listen<MockSocketData>({
		hostname: '127.0.0.1',
		port: 0,
		socket: {
			binaryType: 'uint8array',
			open(socket) {
				tcpConnections += 1;
				socket.data = { decoder: new OgpFrameDecoder() };
			},
			data(socket, chunk) {
				const decoded = socket.data.decoder.push(chunk);
				if (Either.isLeft(decoded)) return;
				for (const message of decoded.right) {
					if (message.kind === OGP_KIND_ADMISSION_REQ) {
						socket.write(admissionOkFrame());
						continue;
					}
					if (message.kind === OGP_KIND_COMMAND_REQ) {
						socket.write(printFrame(3, FPGARA_FIXTURE.slice(0, splitAt)));
						socket.write(printFrame(3, FPGARA_FIXTURE.slice(splitAt)));
						socket.write(ackFrame(3));
					}
				}
			}
		}
	});

	return {
		port: listener.port,
		connectionCount: () => tcpConnections,
		stop: () => listener.stop(true)
	};
}

async function readReadyUrl(stream: ReadableStream<Uint8Array>): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffer = '';

	const timer = setTimeout(() => {
		void reader.cancel();
	}, 5_000);

	for (;;) {
		const step = await reader.read();
		if (step.done) break;
		buffer += decoder.decode(step.value, { stream: true });
		const match = /^READY\s+(ws:\/\/127\.0\.0\.1:\d+)/m.exec(buffer);
		if (match) {
			clearTimeout(timer);
			void reader.cancel();
			return match[1];
		}
	}

	clearTimeout(timer);
	throw new Error(`Bridge did not emit READY URL; output=${JSON.stringify(buffer)}`);
}

function openSmokeSocket(url: string): Promise<{
	readonly ws: WebSocket;
	readonly ready: BridgeServerMessage;
	readonly nextFrame: () => Promise<BridgeServerMessage>;
}> {
	return new Promise((resolveSocket, rejectSocket) => {
		const ws = new BunWebSocket(url, { headers: { origin: SMOKE_ORIGIN } });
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
			if (!readyResolved) rejectSocket(new Error('WebSocket failed to open'));
		});
	});
}

async function runSmoke(): Promise<void> {
	const bundleBytes = ensureBundleBuilt();
	const tempDir = mkdtempSync(join(tmpdir(), 'regmon-bridge-smoke-'));
	const standaloneBundle = join(tempDir, 'bridge.js');
	copyFileSync(BUNDLE_PATH, standaloneBundle);

	const mock = startMockOgpServer();
	const child = Bun.spawn(
		[
			'bun',
			standaloneBundle,
			'--host',
			'127.0.0.1',
			'--port',
			String(mock.port),
			'--slot',
			'3',
			'--listen-port',
			'0'
		],
		{
			cwd: tempDir,
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe'
		}
	);

	let socket: WebSocket | null = null;
	const cleanup = async (): Promise<void> => {
		if (
			socket &&
			(socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
		) {
			socket.close();
		}
		if (child.exitCode === null) {
			child.kill('SIGTERM');
			await child.exited;
		}
		mock.stop();
		rmSync(tempDir, { recursive: true, force: true });
	};

	await (async () => {
		const url = await readReadyUrl(child.stdout);
		const client = await openSmokeSocket(url);
		socket = client.ws;

		if (
			client.ready.type !== 'ready' ||
			client.ready.target.host !== '127.0.0.1' ||
			client.ready.target.port !== mock.port ||
			client.ready.target.slot !== 3
		) {
			throw new Error(`Unexpected ready frame: ${JSON.stringify(client.ready)}`);
		}

		const latenciesMs: number[] = [];
		for (let index = 1; index <= SNAPSHOT_COUNT; index += 1) {
			const id = `smoke-${index}`;
			const startedAt = performance.now();
			client.ws.send(
				encodeBridgeClientMessage({ v: BRIDGE_PROTOCOL_VERSION, type: 'snapshot', id })
			);
			const frame = await client.nextFrame();
			const elapsedMs = performance.now() - startedAt;
			if (frame.type !== 'snapshot' || frame.id !== id || frame.bytes !== EXPECTED_HEX) {
				throw new Error(`Snapshot ${id} mismatch: ${JSON.stringify(frame)}`);
			}
			latenciesMs.push(elapsedMs);
		}

		if (mock.connectionCount() !== 1) {
			throw new Error(`Expected 1 reused TCP connection, observed ${mock.connectionCount()}`);
		}

		client.ws.close();
		child.kill('SIGTERM');
		const exitCode = await child.exited;
		if (exitCode !== 0) {
			const stderr = await new Response(child.stderr).text();
			throw new Error(`Bridge exited with code ${exitCode}: ${stderr}`);
		}

		const bundleKb = (bundleBytes / 1024).toFixed(1);
		const formattedLatencies = latenciesMs.map((ms) => `${ms.toFixed(2)}ms`).join(', ');
		console.log(
			`smoke:bridge passed | bundle=${bundleKb}KB | tcpConnections=${mock.connectionCount()} | snapshots=[${formattedLatencies}]`
		);
	})().finally(cleanup);
}

void runSmoke().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exit(1);
});
