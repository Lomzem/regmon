import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Either } from 'effect';
import { resolveOgregBinary, startMockOgpPeer, type MockOgpPeerMetrics } from './ogp';
import {
	checksumBytes,
	hexToBytes,
	parseFpgaraText,
	summarize,
	type NumericSummary
} from './stats';

export interface BridgeTimeoutBenchResult {
	readonly timeout: string;
	readonly warmupRuns: number;
	readonly protocolVersion: 1 | 2;
	readonly verifiedSnapshots: number;
	readonly checksumMismatches: number;
	readonly totalMs: NumericSummary;
	readonly firstCompleteDumpMs: NumericSummary;
	readonly postDumpWaitMs: NumericSummary | null;
	readonly mockPeer: MockOgpPeerMetrics;
}

export interface BridgeBenchResult {
	readonly bridgeScript: string;
	readonly ogregBinary: string | null;
	readonly ogregSource: 'explicit' | 'real-ogreg' | 'stub' | 'direct-tcp';
	readonly runs: {
		readonly timeout_2s: BridgeTimeoutBenchResult;
		readonly timeout_100ms: BridgeTimeoutBenchResult;
	};
}

interface ParsedReadyFrame {
	readonly protocolVersion: 1 | 2;
}

interface ParsedSnapshotEvent {
	readonly type: 'ready' | 'chunk' | 'done' | 'snapshot' | 'error';
	readonly id?: string;
	readonly text?: string;
	readonly bytes?: Uint8Array;
	readonly message?: string;
	readonly protocolVersion: 1 | 2;
}

interface RunningBridgeProcess {
	readonly url: string;
	readonly stop: () => Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonRecord(raw: string): Record<string, unknown> {
	const parsed = Effect.runSync(Effect.either(Effect.try(() => JSON.parse(raw) as unknown)));
	if (Either.isLeft(parsed) || !isRecord(parsed.right)) {
		throw new Error(`Invalid bridge JSON frame: ${raw.slice(0, 120)}`);
	}
	return parsed.right;
}

function readErrorMessage(record: Record<string, unknown>): string {
	if (typeof record.message === 'string') return record.message;
	if (isRecord(record.error) && typeof record.error.message === 'string') {
		return record.error.message;
	}
	return 'Unknown bridge error';
}

function parseSnapshotBytes(value: unknown): Uint8Array | undefined {
	if (typeof value === 'string') {
		return hexToBytes(value) ?? undefined;
	}
	if (Array.isArray(value)) {
		const nums = value.filter((item): item is number => typeof item === 'number');
		return new Uint8Array(nums);
	}
	return undefined;
}

function decodeBridgeFrame(raw: string): ParsedSnapshotEvent {
	const record = parseJsonRecord(raw);
	const protocolVersion: 1 | 2 = record.v === 2 ? 2 : 1;
	const type = record.type;
	if (
		type !== 'ready' &&
		type !== 'chunk' &&
		type !== 'done' &&
		type !== 'snapshot' &&
		type !== 'error'
	) {
		throw new Error(`Unexpected bridge frame type: ${String(type)}`);
	}
	const id = typeof record.id === 'string' ? record.id : undefined;
	const text = typeof record.text === 'string' ? record.text : undefined;
	const bytes = parseSnapshotBytes(record.bytes);
	const message = type === 'error' ? readErrorMessage(record) : undefined;
	return { type, id, text, bytes, message, protocolVersion };
}

function detectBridgeScript(rootDir: string): {
	readonly scriptPath: string;
	readonly isLegacyOgreg: boolean;
} {
	const v2Script = join(rootDir, 'scripts', 'bridge.ts');
	if (existsSync(v2Script)) {
		return { scriptPath: v2Script, isLegacyOgreg: false };
	}
	const v1Script = join(rootDir, 'scripts', 'ogreg-bridge.ts');
	if (existsSync(v1Script)) {
		return { scriptPath: v1Script, isLegacyOgreg: true };
	}
	throw new Error('Could not find scripts/bridge.ts or scripts/ogreg-bridge.ts');
}

async function readReadyUrl(
	stdout: ReadableStream<Uint8Array>,
	stderr: ReadableStream<Uint8Array>
): Promise<string> {
	const reader = stdout.getReader();
	const decoder = new TextDecoder();
	let buffer = '';
	for (;;) {
		const step = await reader.read();
		if (step.done) break;
		buffer += decoder.decode(step.value, { stream: true });
		const match = /READY\s+(ws:\/\/\S+)/.exec(buffer);
		if (match) {
			void reader.cancel().catch(() => undefined);
			return match[1];
		}
	}
	const errText = await new Response(stderr).text();
	throw new Error(`Bridge exited before READY. stdout=${buffer} stderr=${errText}`);
}

function formatTimeoutArg(timeout: string, isLegacyOgreg: boolean): string {
	if (isLegacyOgreg) return timeout;
	if (timeout.endsWith('ms')) return timeout.slice(0, -2);
	if (timeout.endsWith('s')) return String(Number.parseInt(timeout.slice(0, -1), 10) * 1000);
	return timeout;
}

async function spawnBridgeProcess(
	scriptPath: string,
	isLegacyOgreg: boolean,
	mockPort: number,
	timeout: string,
	ogregBin: string | null
): Promise<RunningBridgeProcess> {
	const args = [
		process.execPath,
		scriptPath,
		'--host',
		'127.0.0.1',
		'--slot',
		'2',
		'--port',
		String(mockPort),
		'--listen-port',
		'0',
		'--timeout',
		formatTimeoutArg(timeout, isLegacyOgreg)
	];
	if (isLegacyOgreg && ogregBin) {
		args.push('--ogreg-bin', ogregBin, '--deadline-ms', '10000');
	}
	const proc = Bun.spawn(args, {
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe'
	});
	const url = await readReadyUrl(proc.stdout, proc.stderr);
	return {
		url,
		stop: async () => {
			Effect.runSync(Effect.ignore(Effect.try(() => proc.kill('SIGTERM'))));
			await proc.exited;
		}
	};
}

type BunWebSocketCtor = new (
	url: string,
	options: { readonly headers: Readonly<Record<string, string>> }
) => WebSocket;

function openBridgeWebSocket(
	url: string
): Promise<{ readonly ws: WebSocket; readonly ready: ParsedReadyFrame }> {
	return new Promise((resolve, reject) => {
		const BunWebSocket = WebSocket as unknown as BunWebSocketCtor;
		const ws = new BunWebSocket(url, {
			headers: { Origin: 'http://127.0.0.1:4317' }
		});
		const onMessage = (event: MessageEvent): void => {
			const frame = decodeBridgeFrame(String(event.data));
			if (frame.type === 'ready') {
				ws.removeEventListener('message', onMessage);
				resolve({ ws, ready: { protocolVersion: frame.protocolVersion } });
				return;
			}
			if (frame.type === 'error') {
				ws.removeEventListener('message', onMessage);
				reject(new Error(frame.message ?? 'Bridge handshake error'));
			}
		};
		ws.addEventListener('message', onMessage);
		ws.addEventListener('error', () => reject(new Error(`Bridge WebSocket error on ${url}`)), {
			once: true
		});
	});
}

function buildSnapshotRequest(protocolVersion: 1 | 2, id: string): string {
	if (protocolVersion === 2) {
		return JSON.stringify({ v: 2, type: 'snapshot', id });
	}
	return JSON.stringify({ version: 1, type: 'snapshot', id });
}

interface SingleSnapshotTiming {
	readonly totalMs: number;
	readonly firstCompleteDumpMs: number;
	readonly postDumpWaitMs: number | null;
	readonly bytes: Uint8Array;
}

function requestSingleSnapshot(
	ws: WebSocket,
	protocolVersion: 1 | 2,
	id: string
): Promise<SingleSnapshotTiming> {
	return new Promise((resolve, reject) => {
		const started = performance.now();
		let chunkBuffer = '';
		let firstCompleteAt = 0;
		let parsedBytes: Uint8Array | null = null;

		const cleanup = (): void => {
			ws.removeEventListener('message', onMessage);
		};

		const onMessage = (event: MessageEvent): void => {
			const frame = decodeBridgeFrame(String(event.data));
			if (frame.type === 'error') {
				cleanup();
				reject(new Error(frame.message ?? 'Bridge request failed'));
				return;
			}
			if (frame.type === 'snapshot' && frame.id === id) {
				const finished = performance.now();
				const bytes = frame.bytes ?? new Uint8Array(0);
				if (bytes.length !== 256) {
					cleanup();
					reject(new Error(`Expected 256 snapshot bytes, got ${bytes.length}`));
					return;
				}
				cleanup();
				resolve({
					totalMs: finished - started,
					firstCompleteDumpMs: finished - started,
					postDumpWaitMs: null,
					bytes
				});
				return;
			}
			if (frame.type === 'chunk' && frame.id === id) {
				chunkBuffer += frame.text ?? '';
				const maybeBytes = parsedBytes ? null : parseFpgaraText(chunkBuffer);
				if (maybeBytes) {
					parsedBytes = maybeBytes;
					firstCompleteAt = performance.now();
				}
				return;
			}
			if (frame.type === 'done' && frame.id === id) {
				const finished = performance.now();
				const finalBytes = parsedBytes ?? parseFpgaraText(chunkBuffer);
				cleanup();
				if (!finalBytes) {
					reject(new Error('Bridge completed without a valid 256-byte dump'));
					return;
				}
				const dumpTime = firstCompleteAt > 0 ? firstCompleteAt - started : finished - started;
				resolve({
					totalMs: finished - started,
					firstCompleteDumpMs: dumpTime,
					postDumpWaitMs: Math.max(0, finished - started - dumpTime),
					bytes: finalBytes
				});
			}
		};

		ws.addEventListener('message', onMessage);
		ws.send(buildSnapshotRequest(protocolVersion, id));
	});
}

async function runBridgeTimeoutMode(
	scriptPath: string,
	isLegacyOgreg: boolean,
	ogregBin: string | null,
	baseBytes: Uint8Array,
	timeout: string,
	warmupRuns: number,
	measuredRuns: number
): Promise<BridgeTimeoutBenchResult> {
	const peer = startMockOgpPeer(baseBytes);
	const bridge = await spawnBridgeProcess(scriptPath, isLegacyOgreg, peer.port, timeout, ogregBin);
	const { ws, ready } = await openBridgeWebSocket(bridge.url);

	const totalSamples: number[] = [];
	const firstDumpSamples: number[] = [];
	const postDumpSamples: number[] = [];
	let verifiedSnapshots = 0;
	let checksumMismatches = 0;

	const totalIterations = warmupRuns + measuredRuns;
	for (let index = 0; index < totalIterations; index += 1) {
		if (index === warmupRuns) {
			peer.resetMetrics();
		}
		const expected = peer.nextExpectedSnapshot();
		const timing = await requestSingleSnapshot(ws, ready.protocolVersion, `bench-${index}`);
		const actualChecksum = checksumBytes(timing.bytes);
		if (index < warmupRuns) continue;
		if (actualChecksum === expected.checksum) {
			verifiedSnapshots += 1;
		} else {
			checksumMismatches += 1;
		}
		totalSamples.push(timing.totalMs);
		firstDumpSamples.push(timing.firstCompleteDumpMs);
		if (timing.postDumpWaitMs !== null) {
			postDumpSamples.push(timing.postDumpWaitMs);
		}
	}

	const peerMetrics = peer.metrics();
	ws.close();
	await bridge.stop();
	peer.stop();

	if (checksumMismatches > 0) {
		throw new Error(
			`Bridge benchmark saw ${checksumMismatches} checksum mismatches for ${timeout}`
		);
	}

	return {
		timeout,
		warmupRuns,
		protocolVersion: ready.protocolVersion,
		verifiedSnapshots,
		checksumMismatches,
		totalMs: summarize(totalSamples),
		firstCompleteDumpMs: summarize(firstDumpSamples),
		postDumpWaitMs: postDumpSamples.length > 0 ? summarize(postDumpSamples) : null,
		mockPeer: peerMetrics
	};
}

export async function runBridgeBenchmarks(
	rootDir: string,
	baseBytes: Uint8Array,
	explicitOgregBin?: string
): Promise<BridgeBenchResult> {
	const { scriptPath, isLegacyOgreg } = detectBridgeScript(rootDir);
	const resolvedOgreg = isLegacyOgreg ? resolveOgregBinary(rootDir, explicitOgregBin) : null;
	const ogregBin = resolvedOgreg?.path ?? null;

	const warmupRuns = isLegacyOgreg ? 1 : 25;
	const timeout2s = await runBridgeTimeoutMode(
		scriptPath,
		isLegacyOgreg,
		ogregBin,
		baseBytes,
		'2s',
		warmupRuns,
		isLegacyOgreg ? 7 : 101
	);
	const timeout100ms = await runBridgeTimeoutMode(
		scriptPath,
		isLegacyOgreg,
		ogregBin,
		baseBytes,
		'100ms',
		warmupRuns,
		isLegacyOgreg ? 11 : 101
	);

	return {
		bridgeScript: isLegacyOgreg ? 'scripts/ogreg-bridge.ts' : 'scripts/bridge.ts',
		ogregBinary: ogregBin,
		ogregSource: resolvedOgreg ? resolvedOgreg.source : 'direct-tcp',
		runs: {
			timeout_2s: timeout2s,
			timeout_100ms: timeout100ms
		}
	};
}
