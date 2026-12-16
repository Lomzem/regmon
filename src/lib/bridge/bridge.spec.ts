import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Effect, Either } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openBridgeTransport } from './client';
import {
	BRIDGE_PROTOCOL_VERSION,
	parseBridgeUrl,
	parseClientMessage,
	parseServerMessage,
	type BridgeServerMessage
} from './protocol';

const ROOT_DIR = resolve(process.cwd());
const BRIDGE_SCRIPT = join(ROOT_DIR, 'scripts', 'ogreg-bridge.ts');
const FPGARA_FIXTURE = join(ROOT_DIR, 'examples', 'fpgara_output.txt');

interface NodeWebSocketInit {
	readonly headers?: Record<string, string>;
}

type NodeWebSocketConstructor = new (url: string | URL, init?: NodeWebSocketInit) => WebSocket;

const NativeWebSocket = globalThis.WebSocket as unknown as NodeWebSocketConstructor;

function stubWebSocketOrigin(origin: string): void {
	class OriginWebSocket extends (NativeWebSocket as unknown as typeof WebSocket) {
		constructor(url: string | URL) {
			const init = { headers: { origin } } as unknown as string[];
			super(url, init);
		}
	}
	vi.stubGlobal('WebSocket', OriginWebSocket);
}

interface RunningBridge {
	readonly url: string;
	readonly httpUrl: string;
	readonly child: ChildProcess;
	readonly stop: () => Promise<void>;
}

const activeBridges: RunningBridge[] = [];
const tempDirs: string[] = [];

function createTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), 'regmon-bridge-test-'));
	tempDirs.push(dir);
	return dir;
}

function createStubExecutable(dir: string, name: string, scriptBody: string): string {
	const filePath = join(dir, name);
	writeFileSync(filePath, `#!/usr/bin/env bun\n${scriptBody}\n`, 'utf8');
	chmodSync(filePath, 0o755);
	return filePath;
}

function createShellStubExecutable(dir: string, name: string, scriptBody: string): string {
	const filePath = join(dir, name);
	writeFileSync(filePath, `#!/bin/sh\n${scriptBody}\n`, 'utf8');
	chmodSync(filePath, 0o755);
	return filePath;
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

function isProcessAlive(pid: number): boolean {
	const result = Effect.runSync(Effect.either(Effect.try(() => process.kill(pid, 0))));
	return Either.isRight(result);
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
		await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 20));
	}
}

function collectFrames(
	ws: WebSocket,
	stopWhen: (frames: readonly BridgeServerMessage[]) => boolean
): Promise<BridgeServerMessage[]> {
	return new Promise((resolveFrames, rejectFrames) => {
		const frames: BridgeServerMessage[] = [];
		const timer = setTimeout(() => {
			rejectFrames(new Error(`Timed out waiting for frames; saw ${frames.length}`));
		}, 5_000);

		ws.addEventListener('message', (event) => {
			if (typeof event.data !== 'string') return;
			const parsed = Effect.runSync(Effect.either(parseServerMessage(event.data)));
			if (Either.isLeft(parsed)) {
				clearTimeout(timer);
				rejectFrames(new Error(parsed.left.message));
				return;
			}
			frames.push(parsed.right);
			if (stopWhen(frames)) {
				clearTimeout(timer);
				resolveFrames(frames);
			}
		});
	});
}

afterEach(async () => {
	vi.unstubAllGlobals();
	while (activeBridges.length > 0) {
		const bridge = activeBridges.pop();
		if (bridge) await bridge.stop();
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe('bridge protocol parsers', () => {
	it('accepts ws and wss URLs and rejects other schemes or malformed input', () => {
		expect(Effect.runSync(parseBridgeUrl('ws://127.0.0.1:8765'))).toBe('ws://127.0.0.1:8765');
		expect(Effect.runSync(parseBridgeUrl('wss://bridge.local/ws?token=abc'))).toBe(
			'wss://bridge.local/ws?token=abc'
		);

		for (const invalid of ['', 'http://127.0.0.1:8765', 'https://example.com', 'not-a-url']) {
			const result = Effect.runSync(Effect.either(parseBridgeUrl(invalid)));
			expect(Either.isLeft(result)).toBe(true);
		}
	});

	it('validates client and server wire frames strictly', () => {
		const clientMsg = Effect.runSync(
			parseClientMessage(JSON.stringify({ version: 1, type: 'snapshot', id: 'req-1' }))
		);
		expect(clientMsg).toEqual({ version: 1, type: 'snapshot', id: 'req-1' });

		const readyMsg = Effect.runSync(
			parseServerMessage(
				JSON.stringify({
					version: 1,
					type: 'ready',
					target: { host: '10.0.0.5', port: 5253, slot: 3 }
				})
			)
		);
		expect(readyMsg).toEqual({
			version: 1,
			type: 'ready',
			target: { host: '10.0.0.5', port: 5253, slot: 3 }
		});

		const invalidClient = [
			'{bad',
			JSON.stringify({ version: 2, type: 'snapshot', id: 'req-1' }),
			JSON.stringify({ version: 1, type: 'ping', id: 'req-1' }),
			JSON.stringify({ version: 1, type: 'snapshot', id: '' })
		];
		for (const raw of invalidClient) {
			expect(Either.isLeft(Effect.runSync(Effect.either(parseClientMessage(raw))))).toBe(true);
		}

		const invalidServer = [
			'{bad',
			JSON.stringify({ version: 2, type: 'done', id: 'req-1' }),
			JSON.stringify({ version: 1, type: 'unknown' }),
			JSON.stringify({
				version: 1,
				type: 'ready',
				target: { host: '10.0.0.5', port: 5253, slot: 99 }
			}),
			JSON.stringify({ version: 1, type: 'chunk', id: 'req-1', text: 123 })
		];
		for (const raw of invalidServer) {
			expect(Either.isLeft(Effect.runSync(Effect.either(parseServerMessage(raw))))).toBe(true);
		}
	});
});

describe('ogreg WebSocket bridge end-to-end', () => {
	it('rejects missing or disallowed Origin headers with HTTP 403', async () => {
		const dir = createTempDir();
		const stub = createStubExecutable(dir, 'ogreg-stub', 'process.exit(0);');
		const bridge = await startBridgeProcess([
			'--host',
			'10.0.0.5',
			'--slot',
			'3',
			'--listen-port',
			'0',
			'--ogreg-bin',
			stub
		]);

		const missingOrigin = await fetch(bridge.httpUrl);
		expect(missingOrigin.status).toBe(403);

		const badOrigin = await fetch(bridge.httpUrl, {
			headers: { origin: 'https://evil.example' }
		});
		expect(badOrigin.status).toBe(403);

		const allowedNonUpgrade = await fetch(bridge.httpUrl, {
			headers: { origin: 'http://localhost:5173' }
		});
		expect(allowedNonUpgrade.status).toBe(426);
	});

	it('enforces --token on upgrade and connects cleanly with a valid token', async () => {
		const dir = createTempDir();
		const stub = createStubExecutable(dir, 'ogreg-stub', 'process.exit(0);');
		const bridge = await startBridgeProcess([
			'--host',
			'10.0.0.5',
			'--slot',
			'3',
			'--listen-port',
			'0',
			'--token',
			'secret-42',
			'--ogreg-bin',
			stub
		]);

		const noToken = await fetch(bridge.httpUrl, {
			headers: { origin: 'http://localhost:5173' }
		});
		expect(noToken.status).toBe(401);

		const wrongToken = await fetch(`${bridge.httpUrl}?token=wrong`, {
			headers: { origin: 'http://localhost:5173' }
		});
		expect(wrongToken.status).toBe(401);

		stubWebSocketOrigin('http://localhost:5173');
		const target = await Effect.runPromise(
			Effect.scoped(
				openBridgeTransport(`${bridge.url}?token=secret-42`).pipe(
					Effect.map((connection) => connection.target)
				)
			)
		);
		expect(target).toEqual({ host: '10.0.0.5', port: 5253, slot: 3 });
	});

	it('streams examples/fpgara_output.txt through openBridgeTransport and verifies invoked ogreg args', async () => {
		const dir = createTempDir();
		const argsLog = join(dir, 'argv.json');
		const stub = createStubExecutable(
			dir,
			'ogreg-fpgara',
			`import { readFileSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));
const dump = readFileSync(${JSON.stringify(FPGARA_FIXTURE)}, 'utf8');
const splitAt = Math.floor(dump.length / 2);
process.stdout.write(dump.slice(0, splitAt));
await Bun.sleep(20);
process.stdout.write(dump.slice(splitAt));`
		);

		const bridge = await startBridgeProcess([
			'--host',
			'10.0.0.5',
			'--slot',
			'3',
			'--listen-port',
			'0',
			'--no-force',
			'--ogreg-bin',
			stub
		]);

		stubWebSocketOrigin('http://localhost:5173');
		const observedRaw: string[] = [];
		const result = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const connection = yield* openBridgeTransport(bridge.url);
					const snapshot = yield* connection.requestSnapshot({
						onRawText: (text) => observedRaw.push(text)
					});
					return { target: connection.target, snapshot };
				})
			)
		);

		expect(result.target).toEqual({ host: '10.0.0.5', port: 5253, slot: 3 });
		expect(observedRaw.join('')).toContain('00: 2e 00 07 00');
		expect(result.snapshot).toHaveLength(256);
		expect(result.snapshot[0x00]).toBe(0x2e);
		expect(result.snapshot[0x07]).toBe(0x43);
		expect(result.snapshot[0x10]).toBe(0x83);
		expect(result.snapshot[0x50]).toBe(0x9f);
		expect(result.snapshot[0xbf]).toBe(0x98);
		expect(result.snapshot[0xf4]).toBe(0x0a);

		const recordedArgs = JSON.parse(readFileSync(argsLog, 'utf8')) as string[];
		expect(recordedArgs).toEqual([
			'--host',
			'10.0.0.5',
			'--slot',
			'3',
			'--port',
			'5253',
			'--timeout',
			'2s',
			'--no-force',
			'command',
			'fpgara'
		]);
	});

	it('propagates non-zero ogreg exit stderr as TransportError', async () => {
		const dir = createTempDir();
		const stub = createStubExecutable(
			dir,
			'ogreg-fail',
			`process.stderr.write('connect failed: connection refused\\n');
process.exit(2);`
		);
		const bridge = await startBridgeProcess([
			'--host',
			'10.0.0.5',
			'--slot',
			'3',
			'--listen-port',
			'0',
			'--ogreg-bin',
			stub
		]);

		stubWebSocketOrigin('http://localhost:5173');
		const result = await Effect.runPromise(
			Effect.scoped(
				openBridgeTransport(bridge.url).pipe(
					Effect.flatMap((connection) => Effect.either(connection.requestSnapshot()))
				)
			)
		);

		expect(Either.isLeft(result)).toBe(true);
		if (Either.isLeft(result)) {
			expect(result.left._tag).toBe('TransportError');
			expect(result.left.message).toContain('connect failed: connection refused');
		}
	});

	it('rejects overlapping snapshot requests while an ogreg run is in flight', async () => {
		const dir = createTempDir();
		const stub = createStubExecutable(
			dir,
			'ogreg-slow',
			`await Bun.sleep(150);
process.stdout.write('ok\\n');`
		);
		const bridge = await startBridgeProcess([
			'--host',
			'10.0.0.5',
			'--slot',
			'3',
			'--listen-port',
			'0',
			'--ogreg-bin',
			stub
		]);

		const ws = new NativeWebSocket(bridge.url, {
			headers: { origin: 'http://localhost:5173' }
		});
		const framesPromise = collectFrames(ws, (frames) =>
			frames.some((frame) => frame.type === 'done' && frame.id === 'first')
		);

		await new Promise<void>((resolveOpen) => {
			ws.addEventListener('open', () => resolveOpen(), { once: true });
		});

		ws.send(JSON.stringify({ version: BRIDGE_PROTOCOL_VERSION, type: 'snapshot', id: 'first' }));
		ws.send(JSON.stringify({ version: BRIDGE_PROTOCOL_VERSION, type: 'snapshot', id: 'second' }));

		const frames = await framesPromise;
		ws.close();

		expect(frames).toContainEqual({
			version: BRIDGE_PROTOCOL_VERSION,
			type: 'error',
			id: 'second',
			message: 'A snapshot request is already in progress.'
		});
		expect(frames).toContainEqual({
			version: BRIDGE_PROTOCOL_VERSION,
			type: 'done',
			id: 'first'
		});
	});

	it('kills an in-flight ogreg subprocess when the WebSocket client disconnects', async () => {
		const dir = createTempDir();
		const pidFile = join(dir, 'child.pid');
		const stub = createStubExecutable(
			dir,
			'ogreg-hang',
			`import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
await Bun.sleep(30_000);`
		);
		const bridge = await startBridgeProcess([
			'--host',
			'10.0.0.5',
			'--slot',
			'3',
			'--listen-port',
			'0',
			'--ogreg-bin',
			stub
		]);

		const ws = new NativeWebSocket(bridge.url, {
			headers: { origin: 'http://localhost:5173' }
		});
		await new Promise<void>((resolveOpen) => {
			ws.addEventListener('open', () => resolveOpen(), { once: true });
		});
		ws.send(JSON.stringify({ version: BRIDGE_PROTOCOL_VERSION, type: 'snapshot', id: 'hang-1' }));

		await waitFor(() => existsSync(pidFile));
		const childPid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
		expect(isProcessAlive(childPid)).toBe(true);

		ws.close();
		await waitFor(() => !isProcessAlive(childPid));
		expect(isProcessAlive(childPid)).toBe(false);
	});

	it('kills an ogreg subprocess that exceeds --deadline-ms and returns TransportError', async () => {
		const dir = createTempDir();
		const pidFile = join(dir, 'slow.pid');
		const stub = createStubExecutable(
			dir,
			'ogreg-timeout',
			`import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
await Bun.sleep(30_000);`
		);
		const bridge = await startBridgeProcess([
			'--host',
			'10.0.0.5',
			'--slot',
			'3',
			'--listen-port',
			'0',
			'--deadline-ms',
			'150',
			'--ogreg-bin',
			stub
		]);

		stubWebSocketOrigin('http://localhost:5173');
		const result = await Effect.runPromise(
			Effect.scoped(
				openBridgeTransport(bridge.url).pipe(
					Effect.flatMap((connection) => Effect.either(connection.requestSnapshot()))
				)
			)
		);

		expect(Either.isLeft(result)).toBe(true);
		if (Either.isLeft(result)) {
			expect(result.left._tag).toBe('TransportError');
			expect(result.left.message).toContain('timed out');
		}

		const childPid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
		await waitFor(() => !isProcessAlive(childPid));
		expect(isProcessAlive(childPid)).toBe(false);
	});

	it('forcibly kills a SIGTERM-ignoring subprocess on deadline expiry and emits error promptly', async () => {
		const dir = createTempDir();
		const pidFile = join(dir, 'sigterm-timeout.pid');
		const stub = createShellStubExecutable(
			dir,
			'ogreg-ignore-term-timeout',
			`trap '' TERM
printf '%s' "$$" > ${JSON.stringify(`${pidFile}.tmp`)}
mv ${JSON.stringify(`${pidFile}.tmp`)} ${JSON.stringify(pidFile)}
while true; do sleep 1; done`
		);
		const bridge = await startBridgeProcess([
			'--host',
			'10.0.0.5',
			'--slot',
			'3',
			'--listen-port',
			'0',
			'--deadline-ms',
			'150',
			'--ogreg-bin',
			stub
		]);

		const ws = new NativeWebSocket(bridge.url, {
			headers: { origin: 'http://localhost:5173' }
		});
		const observedFrames: BridgeServerMessage[] = [];
		ws.addEventListener('message', (event) => {
			if (typeof event.data !== 'string') return;
			const parsed = Effect.runSync(Effect.either(parseServerMessage(event.data)));
			if (Either.isRight(parsed)) observedFrames.push(parsed.right);
		});

		await new Promise<void>((resolveOpen) => {
			ws.addEventListener('open', () => resolveOpen(), { once: true });
		});

		const startedAt = Date.now();
		ws.send(
			JSON.stringify({
				version: BRIDGE_PROTOCOL_VERSION,
				type: 'snapshot',
				id: 'sigterm-timeout-1'
			})
		);

		await waitFor(() => existsSync(pidFile));
		const childPid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10);

		await waitFor(
			() =>
				observedFrames.some((frame) => frame.type === 'error' && frame.id === 'sigterm-timeout-1'),
			1_500
		);
		const elapsedMs = Date.now() - startedAt;
		expect(elapsedMs).toBeLessThan(1_000);

		await waitFor(() => !isProcessAlive(childPid), 1_000);
		expect(isProcessAlive(childPid)).toBe(false);

		await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 100));
		const terminalFrames = observedFrames.filter(
			(frame) => frame.type === 'error' || frame.type === 'done'
		);
		expect(terminalFrames).toEqual([
			{
				version: BRIDGE_PROTOCOL_VERSION,
				type: 'error',
				id: 'sigterm-timeout-1',
				message: 'ogreg timed out after 150 ms'
			}
		]);
		ws.close();
	});

	it('forcibly kills a SIGTERM-ignoring subprocess when the WebSocket client disconnects', async () => {
		const dir = createTempDir();
		const pidFile = join(dir, 'sigterm-disconnect.pid');
		const stub = createShellStubExecutable(
			dir,
			'ogreg-ignore-term-disconnect',
			`trap '' TERM
printf '%s' "$$" > ${JSON.stringify(`${pidFile}.tmp`)}
mv ${JSON.stringify(`${pidFile}.tmp`)} ${JSON.stringify(pidFile)}
while true; do sleep 1; done`
		);
		const bridge = await startBridgeProcess([
			'--host',
			'10.0.0.5',
			'--slot',
			'3',
			'--listen-port',
			'0',
			'--ogreg-bin',
			stub
		]);

		const ws = new NativeWebSocket(bridge.url, {
			headers: { origin: 'http://localhost:5173' }
		});
		await new Promise<void>((resolveOpen) => {
			ws.addEventListener('open', () => resolveOpen(), { once: true });
		});
		ws.send(
			JSON.stringify({
				version: BRIDGE_PROTOCOL_VERSION,
				type: 'snapshot',
				id: 'sigterm-disconnect-1'
			})
		);

		await waitFor(() => existsSync(pidFile));
		const childPid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
		expect(isProcessAlive(childPid)).toBe(true);

		ws.close();
		await waitFor(() => !isProcessAlive(childPid), 1_000);
		expect(isProcessAlive(childPid)).toBe(false);
	});
});
