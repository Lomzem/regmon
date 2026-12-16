import { timingSafeEqual } from 'node:crypto';
import { Effect, Either } from 'effect';
import {
	BRIDGE_PROTOCOL_VERSION,
	parseClientMessage,
	type BridgeServerMessage
} from '../src/lib/bridge/protocol';
import {
	buildOgregArgs,
	isAllowedOrigin,
	parseBridgeCliArgs,
	type BridgeServerConfig
} from './ogreg-bridge-cli';

export { buildOgregArgs, isAllowedOrigin, parseBridgeCliArgs, type BridgeServerConfig };

export interface BridgeServerHandle {
	readonly server: Bun.Server<BridgeSocketData>;
	readonly url: string;
	readonly port: number;
	readonly stop: () => void;
}

interface ActiveSnapshot {
	readonly id: string;
	readonly proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'>;
	readonly timer: ReturnType<typeof setTimeout>;
	settled: boolean;
}

interface BridgeSocketData {
	active: ActiveSnapshot | null;
}

function tokensMatch(actual: string | null, expected: string): boolean {
	if (actual === null) return false;
	const left = Buffer.from(actual, 'utf8');
	const right = Buffer.from(expected, 'utf8');
	return left.length === right.length && timingSafeEqual(left, right);
}

function sendFrame(ws: Bun.ServerWebSocket<BridgeSocketData>, message: BridgeServerMessage): void {
	if (ws.readyState !== WebSocket.OPEN) return;
	ws.send(JSON.stringify(message));
}

function decodeWsMessage(raw: string | Buffer<ArrayBuffer>): string {
	return typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
}

async function pumpStdout(
	stream: ReadableStream<Uint8Array>,
	ws: Bun.ServerWebSocket<BridgeSocketData>,
	active: ActiveSnapshot
): Promise<void> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();

	for (;;) {
		const step = await reader.read();
		if (step.done) break;
		if (active.settled) {
			await reader.cancel().catch(() => undefined);
			return;
		}
		const text = decoder.decode(step.value, { stream: true });
		if (text.length > 0) {
			sendFrame(ws, { version: BRIDGE_PROTOCOL_VERSION, type: 'chunk', id: active.id, text });
		}
	}

	const trailing = decoder.decode();
	if (trailing.length > 0 && !active.settled) {
		sendFrame(ws, {
			version: BRIDGE_PROTOCOL_VERSION,
			type: 'chunk',
			id: active.id,
			text: trailing
		});
	}
}

function forceKillProcess(proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'>): void {
	Effect.runSync(Effect.ignore(Effect.try(() => proc.kill('SIGKILL'))));
}

function killActiveSnapshot(
	ws: Bun.ServerWebSocket<BridgeSocketData>,
	activeSnapshots: Set<ActiveSnapshot>
): void {
	const active = ws.data.active;
	if (!active) return;
	active.settled = true;
	activeSnapshots.delete(active);
	clearTimeout(active.timer);
	ws.data.active = null;
	forceKillProcess(active.proc);
}

function cancelActiveSnapshot(
	ws: Bun.ServerWebSocket<BridgeSocketData>,
	id: string,
	activeSnapshots: Set<ActiveSnapshot>
): void {
	const active = ws.data.active;
	if (!active || active.id !== id) return;
	killActiveSnapshot(ws, activeSnapshots);
}

function expireActiveSnapshot(
	ws: Bun.ServerWebSocket<BridgeSocketData>,
	active: ActiveSnapshot,
	activeSnapshots: Set<ActiveSnapshot>,
	deadlineMs: number
): void {
	if (active.settled) return;
	active.settled = true;
	activeSnapshots.delete(active);
	clearTimeout(active.timer);
	if (ws.data.active === active) ws.data.active = null;
	forceKillProcess(active.proc);
	sendFrame(ws, {
		version: BRIDGE_PROTOCOL_VERSION,
		type: 'error',
		id: active.id,
		message: `ogreg timed out after ${deadlineMs} ms`
	});
}

function finishSnapshotRun(
	ws: Bun.ServerWebSocket<BridgeSocketData>,
	active: ActiveSnapshot,
	activeSnapshots: Set<ActiveSnapshot>,
	stderrText: string,
	exitCode: number
): void {
	activeSnapshots.delete(active);
	clearTimeout(active.timer);
	if (ws.data.active === active) ws.data.active = null;
	if (active.settled) return;
	active.settled = true;

	if (exitCode === 0) {
		sendFrame(ws, { version: BRIDGE_PROTOCOL_VERSION, type: 'done', id: active.id });
		return;
	}

	const detail = stderrText.trim() || `ogreg exited with code ${exitCode}`;
	sendFrame(ws, {
		version: BRIDGE_PROTOCOL_VERSION,
		type: 'error',
		id: active.id,
		message: detail
	});
}

function runSnapshot(
	ws: Bun.ServerWebSocket<BridgeSocketData>,
	id: string,
	config: BridgeServerConfig,
	activeSnapshots: Set<ActiveSnapshot>
): void {
	const spawned = Effect.runSync(
		Effect.either(
			Effect.try({
				try: () =>
					Bun.spawn(buildOgregArgs(config), {
						stdin: 'ignore',
						stdout: 'pipe',
						stderr: 'pipe'
					}),
				catch: (cause) =>
					cause instanceof Error ? cause.message : `Failed to spawn ${config.ogregBin}`
			})
		)
	);

	if (Either.isLeft(spawned)) {
		sendFrame(ws, {
			version: BRIDGE_PROTOCOL_VERSION,
			type: 'error',
			id,
			message: spawned.left
		});
		return;
	}

	const proc = spawned.right;
	const active: ActiveSnapshot = {
		id,
		proc,
		settled: false,
		timer: setTimeout(() => {
			expireActiveSnapshot(ws, active, activeSnapshots, config.deadlineMs);
		}, config.deadlineMs)
	};
	activeSnapshots.add(active);
	ws.data.active = active;

	const stdoutTask = pumpStdout(proc.stdout, ws, active);
	const stderrTask = new Response(proc.stderr).text();

	void Promise.all([stdoutTask, stderrTask, proc.exited])
		.then(([, stderrText, exitCode]) => {
			finishSnapshotRun(ws, active, activeSnapshots, stderrText, exitCode);
		})
		.catch((cause: unknown) => {
			activeSnapshots.delete(active);
			clearTimeout(active.timer);
			if (ws.data.active === active) ws.data.active = null;
			if (active.settled) return;
			active.settled = true;
			const message = cause instanceof Error ? cause.message : 'Bridge subprocess stream failed';
			sendFrame(ws, { version: BRIDGE_PROTOCOL_VERSION, type: 'error', id, message });
		});
}

export function startBridgeServer(config: BridgeServerConfig): BridgeServerHandle {
	const activeSnapshots = new Set<ActiveSnapshot>();
	const server = Bun.serve<BridgeSocketData>({
		hostname: '127.0.0.1',
		port: config.listenPort,
		fetch(request, bunServer) {
			if (!isAllowedOrigin(request.headers.get('origin'), config.allowOrigins)) {
				return new Response('Forbidden origin', { status: 403 });
			}
			if (config.token !== undefined) {
				const requestUrl = new URL(request.url);
				if (!tokensMatch(requestUrl.searchParams.get('token'), config.token)) {
					return new Response('Unauthorized', { status: 401 });
				}
			}
			const upgraded = bunServer.upgrade(request, { data: { active: null } });
			if (upgraded) return undefined;
			return new Response('WebSocket upgrade required', { status: 426 });
		},
		websocket: {
			open(ws) {
				sendFrame(ws, {
					version: BRIDGE_PROTOCOL_VERSION,
					type: 'ready',
					target: { host: config.host, port: config.port, slot: config.slot }
				});
			},
			message(ws, raw) {
				const parsed = Effect.runSync(Effect.either(parseClientMessage(decodeWsMessage(raw))));
				if (Either.isLeft(parsed)) {
					sendFrame(ws, {
						version: BRIDGE_PROTOCOL_VERSION,
						type: 'error',
						message: parsed.left.message
					});
					return;
				}
				if (parsed.right.type === 'cancel') {
					cancelActiveSnapshot(ws, parsed.right.id, activeSnapshots);
					return;
				}
				if (ws.data.active !== null) {
					sendFrame(ws, {
						version: BRIDGE_PROTOCOL_VERSION,
						type: 'error',
						id: parsed.right.id,
						message: 'A snapshot request is already in progress.'
					});
					return;
				}
				runSnapshot(ws, parsed.right.id, config, activeSnapshots);
			},
			close(ws) {
				killActiveSnapshot(ws, activeSnapshots);
			}
		}
	});

	const port = server.port ?? config.listenPort;
	return {
		server,
		port,
		url: `ws://127.0.0.1:${port}`,
		stop: () => {
			for (const active of activeSnapshots) {
				active.settled = true;
				clearTimeout(active.timer);
				forceKillProcess(active.proc);
			}
			activeSnapshots.clear();
			void server.stop(true);
		}
	};
}
