import { existsSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { Effect, Either } from 'effect';
import { bytesToHex, formatFpgaraDump, mutateSingleByte } from './stats';

export type MockBridgePayloadMode = 'baseline' | 'raw-log' | 'sparse' | 'unrelated';

export interface StaticSiteHandle {
	readonly url: string;
	readonly stop: () => void;
}

export interface SparseMutationState {
	readonly address: number;
	readonly value: number;
	readonly sequence: number;
}

export interface MockWsBridgeHandle {
	readonly url: string;
	readonly wireVersion: 1 | 2;
	readonly setMode: (mode: MockBridgePayloadMode) => void;
	readonly resetSparse: () => void;
	readonly getRequestCount: () => number;
	readonly getLastSparseMutation: () => SparseMutationState | null;
	readonly getLastRawLogLine0: () => string | null;
	readonly waitForRequestCount: (target: number, timeoutMs?: number) => Promise<void>;
	readonly stop: () => void;
}

const MIME_TYPES: Readonly<Record<string, string>> = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.txt': 'text/plain; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.woff2': 'font/woff2'
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodeTextFrame(raw: string | Buffer<ArrayBuffer>): string {
	return typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
}

function parseRequestId(raw: string): string | null {
	const parsed = Effect.runSync(Effect.either(Effect.try(() => JSON.parse(raw) as unknown)));
	if (Either.isLeft(parsed) || !isRecord(parsed.right)) return null;
	if (parsed.right.type !== 'snapshot' || typeof parsed.right.id !== 'string') return null;
	return parsed.right.id;
}

export function startStaticSiteServer(buildDir: string): StaticSiteHandle {
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch(request) {
			const pathname = new URL(request.url).pathname;
			const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
			const safeRelative = normalize(relative).replace(/^(\.\.(\/|\\|$))+/, '');
			const candidate = join(buildDir, safeRelative);
			const filePath = existsSync(candidate) ? candidate : join(buildDir, 'index.html');
			const contentType = MIME_TYPES[extname(filePath)] ?? 'application/octet-stream';
			return new Response(Bun.file(filePath), {
				headers: { 'Content-Type': contentType }
			});
		}
	});
	return {
		url: `http://127.0.0.1:${server.port}`,
		stop: () => {
			void server.stop(true);
		}
	};
}

export function startMockWsBridge(baseBytes: Uint8Array, wireVersion: 1 | 2): MockWsBridgeHandle {
	let mode: MockBridgePayloadMode = 'baseline';
	let requestCount = 0;
	let rawSeq = 0;
	let sparseIndex = 0;
	let sparseBytes: Uint8Array = baseBytes.slice();
	let lastSparseMutation: SparseMutationState | null = null;
	let lastRawLogLine0: string | null = null;
	const waiters = new Set<() => void>();

	function notifyWaiters(): void {
		for (const wake of waiters) {
			wake();
		}
	}

	function nextSnapshotBytes(): Uint8Array {
		if (mode === 'baseline') {
			return baseBytes.slice();
		}
		if (mode === 'raw-log') {
			rawSeq += 1;
			return mutateSingleByte(baseBytes, 0, rawSeq);
		}
		if (mode === 'unrelated') {
			const address = 0x10 + (sparseIndex % 100);
			sparseIndex += 1;
			sparseBytes = mutateSingleByte(sparseBytes, address, 1);
			lastSparseMutation = {
				address,
				value: sparseBytes[address],
				sequence: sparseIndex
			};
			return sparseBytes.slice();
		}
		const address = sparseIndex & 0xff;
		sparseIndex += 1;
		sparseBytes = mutateSingleByte(sparseBytes, address, 1);
		lastSparseMutation = {
			address,
			value: sparseBytes[address],
			sequence: sparseIndex
		};
		return sparseBytes.slice();
	}

	function sendReadyFrame(ws: Bun.ServerWebSocket<undefined>): void {
		const target = { host: '127.0.0.1', port: 5253, slot: 2 };
		const frame =
			wireVersion === 2 ? { v: 2, type: 'ready', target } : { version: 1, type: 'ready', target };
		ws.send(JSON.stringify(frame));
	}

	function sendSnapshotFrames(ws: Bun.ServerWebSocket<undefined>, id: string): void {
		const bytes = nextSnapshotBytes();
		const text = formatFpgaraDump(bytes);
		const row0Match = /^00:\s+.+$/m.exec(text);
		lastRawLogLine0 = row0Match ? row0Match[0].trim() : null;
		requestCount += 1;
		if (wireVersion === 2) {
			ws.send(JSON.stringify({ v: 2, type: 'snapshot', id, bytes: bytesToHex(bytes), raw: text }));
			notifyWaiters();
			return;
		}
		ws.send(JSON.stringify({ version: 1, type: 'chunk', id, text }));
		ws.send(JSON.stringify({ version: 1, type: 'done', id }));
		notifyWaiters();
	}

	const server = Bun.serve<undefined>({
		hostname: '127.0.0.1',
		port: 0,
		fetch(request, bunServer) {
			if (bunServer.upgrade(request, { data: undefined })) return undefined;
			return new Response('WebSocket upgrade required', { status: 426 });
		},
		websocket: {
			open(ws) {
				sendReadyFrame(ws);
			},
			message(ws, raw) {
				const id = parseRequestId(decodeTextFrame(raw));
				if (!id) return;
				sendSnapshotFrames(ws, id);
			}
		}
	});

	return {
		url: `ws://127.0.0.1:${server.port}`,
		wireVersion,
		setMode: (nextMode) => {
			mode = nextMode;
		},
		resetSparse: () => {
			sparseIndex = 0;
			sparseBytes = baseBytes.slice();
			lastSparseMutation = null;
		},
		getRequestCount: () => requestCount,
		getLastSparseMutation: () => lastSparseMutation,
		getLastRawLogLine0: () => lastRawLogLine0,
		waitForRequestCount: (target, timeoutMs = 5_000) => {
			if (requestCount >= target) return Promise.resolve();
			return new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => {
					waiters.delete(check);
					reject(new Error(`Timed out waiting for mock WS request ${target} (at ${requestCount})`));
				}, timeoutMs);
				const check = (): void => {
					if (requestCount < target) return;
					clearTimeout(timer);
					waiters.delete(check);
					resolve();
				};
				waiters.add(check);
			});
		},
		stop: () => {
			void server.stop(true);
		}
	};
}
