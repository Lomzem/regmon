import { timingSafeEqual } from 'node:crypto';
import { Effect, Either } from 'effect';
import {
	BRIDGE_PROTOCOL_VERSION,
	DEFAULT_BRIDGE_ALLOW_ORIGINS,
	DEFAULT_BRIDGE_DEADLINE_MS,
	DEFAULT_BRIDGE_LISTEN_PORT,
	DEFAULT_BRIDGE_PORT,
	DEFAULT_BRIDGE_TIMEOUT,
	parseClientMessage,
	type BridgeServerMessage
} from '../src/lib/bridge/protocol';

const DURATION_SEGMENT_RE = /^(?:\d+(?:ns|us|µs|ms|s|m|h))+$/;

export interface BridgeServerConfig {
	readonly host: string;
	readonly slot: number;
	readonly port: number;
	readonly timeout: string;
	readonly noForce: boolean;
	readonly listenPort: number;
	readonly token?: string;
	readonly allowOrigins: readonly string[];
	readonly ogregBin: string;
	readonly deadlineMs: number;
}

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

interface ParsedCliState {
	host?: string;
	slot?: number;
	port: number;
	timeout: string;
	noForce: boolean;
	listenPort: number;
	token?: string;
	extraOrigins: string[];
	ogregBin: string;
	deadlineMs: number;
}

function parseIntFlag(raw: string, flag: string, min: number, max: number): number {
	if (!/^\d+$/.test(raw)) {
		throw new Error(`Invalid ${flag}: expected integer in ${min}..${max}`);
	}
	const value = Number.parseInt(raw, 10);
	if (!Number.isSafeInteger(value) || value < min || value > max) {
		throw new Error(`Invalid ${flag}: expected integer in ${min}..${max}`);
	}
	return value;
}

function parseNonEmptyFlag(raw: string, flag: string): string {
	const trimmed = raw.trim();
	if (trimmed.length === 0) {
		throw new Error(`Invalid ${flag}: value must not be empty`);
	}
	return trimmed;
}

function parseTimeoutFlag(raw: string): string {
	const trimmed = raw.trim();
	if (!DURATION_SEGMENT_RE.test(trimmed) || !/[1-9]/.test(trimmed)) {
		throw new Error(`Invalid --timeout: expected duration like 2s or 500ms`);
	}
	return trimmed;
}

function parseOriginFlag(raw: string): string {
	const trimmed = parseNonEmptyFlag(raw, '--allow-origin');
	const parsed = new URL(trimmed);
	if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin !== trimmed) {
		throw new Error(`Invalid --allow-origin: expected bare http:// or https:// origin`);
	}
	return trimmed;
}

function readNextFlagValue(
	argv: readonly string[],
	index: number,
	flag: string,
	inlineValue: string | undefined
): { readonly value: string; readonly consumed: number } {
	if (inlineValue !== undefined) {
		return { value: inlineValue, consumed: 0 };
	}
	const next = argv[index + 1];
	if (next === undefined) {
		throw new Error(`Missing value for ${flag}`);
	}
	return { value: next, consumed: 1 };
}

function applyCliFlag(
	state: ParsedCliState,
	flag: string,
	argv: readonly string[],
	index: number,
	inlineValue: string | undefined
): number {
	if (flag === '--no-force') {
		if (inlineValue !== undefined) {
			throw new Error('--no-force does not take a value');
		}
		state.noForce = true;
		return 0;
	}

	const { value, consumed } = readNextFlagValue(argv, index, flag, inlineValue);
	switch (flag) {
		case '--host':
			state.host = parseNonEmptyFlag(value, '--host');
			return consumed;
		case '--slot':
			state.slot = parseIntFlag(value, '--slot', 1, 20);
			return consumed;
		case '--port':
			state.port = parseIntFlag(value, '--port', 1, 65_535);
			return consumed;
		case '--timeout':
			state.timeout = parseTimeoutFlag(value);
			return consumed;
		case '--listen-port':
			state.listenPort = parseIntFlag(value, '--listen-port', 0, 65_535);
			return consumed;
		case '--token':
			state.token = parseNonEmptyFlag(value, '--token');
			return consumed;
		case '--allow-origin':
			state.extraOrigins.push(parseOriginFlag(value));
			return consumed;
		case '--ogreg-bin':
			state.ogregBin = parseNonEmptyFlag(value, '--ogreg-bin');
			return consumed;
		case '--deadline-ms':
			state.deadlineMs = parseIntFlag(value, '--deadline-ms', 100, 300_000);
			return consumed;
		default:
			throw new Error(`Unknown option: ${flag}`);
	}
}

function splitFlagToken(token: string): {
	readonly flag: string;
	readonly inlineValue: string | undefined;
} {
	const eqIndex = token.indexOf('=');
	if (eqIndex === -1) return { flag: token, inlineValue: undefined };
	return { flag: token.slice(0, eqIndex), inlineValue: token.slice(eqIndex + 1) };
}

export function parseBridgeCliArgs(
	argv: readonly string[]
): Effect.Effect<BridgeServerConfig, Error> {
	return Effect.try({
		try: () => {
			const state: ParsedCliState = {
				port: DEFAULT_BRIDGE_PORT,
				timeout: DEFAULT_BRIDGE_TIMEOUT,
				noForce: false,
				listenPort: DEFAULT_BRIDGE_LISTEN_PORT,
				extraOrigins: [],
				ogregBin: 'ogreg',
				deadlineMs: DEFAULT_BRIDGE_DEADLINE_MS
			};

			for (let index = 0; index < argv.length; index += 1) {
				const token = argv[index];
				if (!token.startsWith('--')) {
					throw new Error(`Unexpected positional argument: ${token}`);
				}
				const { flag, inlineValue } = splitFlagToken(token);
				index += applyCliFlag(state, flag, argv, index, inlineValue);
			}

			if (state.host === undefined) throw new Error('Missing required --host option');
			if (state.slot === undefined) throw new Error('Missing required --slot option');

			const allowOrigins = Array.from(
				new Set([...DEFAULT_BRIDGE_ALLOW_ORIGINS, ...state.extraOrigins])
			);
			return {
				host: state.host,
				slot: state.slot,
				port: state.port,
				timeout: state.timeout,
				noForce: state.noForce,
				listenPort: state.listenPort,
				token: state.token,
				allowOrigins,
				ogregBin: state.ogregBin,
				deadlineMs: state.deadlineMs
			};
		},
		catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause)))
	});
}

export function isAllowedOrigin(
	origin: string | null,
	allowOrigins: readonly string[] = DEFAULT_BRIDGE_ALLOW_ORIGINS
): boolean {
	if (origin === null || origin.length === 0) return false;
	const parsed = Effect.runSync(Effect.either(Effect.try(() => new URL(origin))));
	if (Either.isLeft(parsed) || parsed.right.origin !== origin) return false;
	if (allowOrigins.includes(origin)) return true;
	const { protocol, hostname } = parsed.right;
	return protocol === 'http:' && (hostname === 'localhost' || hostname === '127.0.0.1');
}

export function buildOgregArgs(config: BridgeServerConfig): string[] {
	const args = [
		config.ogregBin,
		'--host',
		config.host,
		'--slot',
		String(config.slot),
		'--port',
		String(config.port),
		'--timeout',
		config.timeout
	];
	if (config.noForce) args.push('--no-force');
	args.push('command', 'fpgara');
	return args;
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
