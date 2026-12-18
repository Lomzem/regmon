/// <reference types="bun" />
import { Effect, Either } from 'effect';
import {
	DEFAULT_DEVICE_TIMEOUT_MS,
	DEFAULT_POLL_INTERVAL_MS,
	DEVICE_TIMEOUT_MAX_MS,
	DEVICE_TIMEOUT_MIN_MS,
	HEADER_CLIENT_ID,
	HEADER_SNAPSHOT_CAPTURED_AT,
	HEADER_SNAPSHOT_SEQ,
	decodeDeviceWriteRequest,
	deviceWriteBoundMs,
	encodeSseEvent,
	parsePollIntervalMs,
	validateDeviceTarget,
	type DeviceErrorCode,
	type DeviceErrorPayload,
	type StreamEvent
} from '../../contracts/device-api';
import { REG_READ_CONCURRENCY_MAX, REG_READ_CONCURRENCY_MIN } from './ogp';
import { createStaticAssetHandler, matchesIfNoneMatch } from './static-assets';
import { TargetHub } from './target-hub';

export const DEFAULT_SERVER_HOST = '0.0.0.0';
export const DEFAULT_SERVER_PORT = 3000;
export const DEFAULT_STATIC_DIR = './build';
export const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
export const DEFAULT_SSE_HEARTBEAT_MS = 15_000;

const IDLE_TIMEOUT_MIN_MS = 50;
const IDLE_TIMEOUT_MAX_MS = 3_600_000;
const HEARTBEAT_MIN_MS = 100;
const HEARTBEAT_MAX_MS = 300_000;
const MAX_WRITE_BODY_BYTES = 4096;
const MAX_CLIENT_ID_LENGTH = 64;
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
const SSE_PING_BYTES = UTF8_ENCODER.encode(': ping\n\n');

const CLI_USAGE = `Usage: bun server/main.ts [options]

Options:
  --host <host>                  HTTP bind address (env: HOST, default: 0.0.0.0)
  --port <0-65535>               HTTP listen port (env: PORT, default: 3000)
  --static-dir <dir>             Static SPA directory (env: REGMON_STATIC_DIR, default: ./build)
  --no-static                    Disable static asset serving
  --timeout <ms>                 OGP deadline in ms, 100-30000 (env: REGMON_TIMEOUT_MS, default: 2000)
  --idle-ms <ms>                 Idle OGP session eviction in ms (env: REGMON_IDLE_MS, default: 30000)
  --no-force                     Do not evict an existing frame connection (env: REGMON_NO_FORCE)
  --read-only                    Disable POST /api/write (env: REGMON_READ_ONLY)
  --reg-read-concurrency <1-32>  Register-read window width (env: REGMON_REG_READ_CONCURRENCY, default: 1)
  --sse-heartbeat-ms <ms>        SSE ping interval in ms (env: REGMON_SSE_HEARTBEAT_MS, default: 15000)
  --debug                        Log OGP frames and server diagnostics to stderr (env: REGMON_DEBUG)
  --healthcheck                  Check http://127.0.0.1:<port>/api/health and exit 0 or 1
  -h, --help                     Show this help message`;

export interface DeviceServerConfig {
	readonly host: string;
	readonly port: number;
	readonly staticDir: string | null;
	readonly timeoutMs: number;
	readonly idleTimeoutMs: number;
	readonly force: boolean;
	readonly readOnly?: boolean;
	readonly regReadConcurrency: number;
	readonly sseHeartbeatMs: number;
	readonly debug: boolean;
}

export interface DeviceServerHandle {
	readonly server: Bun.Server<undefined>;
	readonly port: number;
	readonly url: string;
	readonly stop: () => void;
}

interface ParsedCliOptions {
	readonly config: DeviceServerConfig;
	readonly healthcheck: boolean;
	readonly help: boolean;
}

interface MutableCliState {
	host: string;
	port: number;
	staticDir: string | null;
	timeoutMs: number;
	idleTimeoutMs: number;
	force: boolean;
	readOnly: boolean;
	regReadConcurrency: number;
	sseHeartbeatMs: number;
	debug: boolean;
	healthcheck: boolean;
}

function parseBooleanEnv(value: string | undefined): boolean {
	if (value === undefined) return false;
	const normalized = value.trim().toLowerCase();
	return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

function parseIntSetting(raw: string, name: string, min: number, max: number): number {
	const trimmed = raw.trim();
	if (!/^\d+$/.test(trimmed)) {
		throw new Error(`Invalid ${name}: expected integer in ${min}..${max}`);
	}
	const value = Number.parseInt(trimmed, 10);
	if (!Number.isSafeInteger(value) || value < min || value > max) {
		throw new Error(`Invalid ${name}: expected integer in ${min}..${max}`);
	}
	return value;
}

function readInitialStateFromEnv(
	env: Readonly<Record<string, string | undefined>>
): MutableCliState {
	const rawStatic = env.REGMON_STATIC_DIR;
	const staticDir =
		rawStatic === undefined
			? DEFAULT_STATIC_DIR
			: rawStatic.trim() === ''
				? null
				: rawStatic.trim();

	return {
		host: env.HOST?.trim() || DEFAULT_SERVER_HOST,
		port:
			env.PORT !== undefined && env.PORT.trim() !== ''
				? parseIntSetting(env.PORT, 'PORT', 0, 65_535)
				: DEFAULT_SERVER_PORT,
		staticDir,
		timeoutMs:
			env.REGMON_TIMEOUT_MS !== undefined && env.REGMON_TIMEOUT_MS.trim() !== ''
				? parseIntSetting(
						env.REGMON_TIMEOUT_MS,
						'REGMON_TIMEOUT_MS',
						DEVICE_TIMEOUT_MIN_MS,
						DEVICE_TIMEOUT_MAX_MS
					)
				: DEFAULT_DEVICE_TIMEOUT_MS,
		idleTimeoutMs:
			env.REGMON_IDLE_MS !== undefined && env.REGMON_IDLE_MS.trim() !== ''
				? parseIntSetting(
						env.REGMON_IDLE_MS,
						'REGMON_IDLE_MS',
						IDLE_TIMEOUT_MIN_MS,
						IDLE_TIMEOUT_MAX_MS
					)
				: DEFAULT_IDLE_TIMEOUT_MS,
		force: !parseBooleanEnv(env.REGMON_NO_FORCE),
		readOnly: parseBooleanEnv(env.REGMON_READ_ONLY),
		regReadConcurrency:
			env.REGMON_REG_READ_CONCURRENCY !== undefined && env.REGMON_REG_READ_CONCURRENCY.trim() !== ''
				? parseIntSetting(
						env.REGMON_REG_READ_CONCURRENCY,
						'REGMON_REG_READ_CONCURRENCY',
						REG_READ_CONCURRENCY_MIN,
						REG_READ_CONCURRENCY_MAX
					)
				: REG_READ_CONCURRENCY_MIN,
		sseHeartbeatMs:
			env.REGMON_SSE_HEARTBEAT_MS !== undefined && env.REGMON_SSE_HEARTBEAT_MS.trim() !== ''
				? parseIntSetting(
						env.REGMON_SSE_HEARTBEAT_MS,
						'REGMON_SSE_HEARTBEAT_MS',
						HEARTBEAT_MIN_MS,
						HEARTBEAT_MAX_MS
					)
				: DEFAULT_SSE_HEARTBEAT_MS,
		debug: parseBooleanEnv(env.REGMON_DEBUG),
		healthcheck: false
	};
}

function splitFlagToken(token: string): {
	readonly flag: string;
	readonly inlineValue: string | undefined;
} {
	const eqIndex = token.indexOf('=');
	if (eqIndex === -1) return { flag: token, inlineValue: undefined };
	return { flag: token.slice(0, eqIndex), inlineValue: token.slice(eqIndex + 1) };
}

function readNextFlagValue(
	argv: readonly string[],
	index: number,
	flag: string,
	inlineValue: string | undefined
): { readonly value: string; readonly consumed: number } {
	if (inlineValue !== undefined) return { value: inlineValue, consumed: 0 };
	const next = argv[index + 1];
	if (next === undefined) throw new Error(`Missing value for ${flag}`);
	return { value: next, consumed: 1 };
}

function applyBooleanFlag(
	state: MutableCliState,
	flag: string,
	inlineValue: string | undefined
): boolean {
	if (
		flag !== '--no-force' &&
		flag !== '--read-only' &&
		flag !== '--debug' &&
		flag !== '--healthcheck' &&
		flag !== '--no-static'
	) {
		return false;
	}
	if (inlineValue !== undefined) throw new Error(`${flag} does not take a value`);
	if (flag === '--no-force') state.force = false;
	else if (flag === '--read-only') state.readOnly = true;
	else if (flag === '--debug') state.debug = true;
	else if (flag === '--healthcheck') state.healthcheck = true;
	else state.staticDir = null;
	return true;
}

function applyCliFlag(
	state: MutableCliState,
	flag: string,
	argv: readonly string[],
	index: number,
	inlineValue: string | undefined
): number {
	if (applyBooleanFlag(state, flag, inlineValue)) return 0;

	const { value, consumed } = readNextFlagValue(argv, index, flag, inlineValue);
	switch (flag) {
		case '--host':
			state.host = value.trim() || DEFAULT_SERVER_HOST;
			return consumed;
		case '--port':
			state.port = parseIntSetting(value, '--port', 0, 65_535);
			return consumed;
		case '--static-dir':
			state.staticDir = value.trim() === '' ? null : value.trim();
			return consumed;
		case '--timeout':
			state.timeoutMs = parseIntSetting(
				value,
				'--timeout',
				DEVICE_TIMEOUT_MIN_MS,
				DEVICE_TIMEOUT_MAX_MS
			);
			return consumed;
		case '--idle-ms':
			state.idleTimeoutMs = parseIntSetting(
				value,
				'--idle-ms',
				IDLE_TIMEOUT_MIN_MS,
				IDLE_TIMEOUT_MAX_MS
			);
			return consumed;
		case '--reg-read-concurrency':
			state.regReadConcurrency = parseIntSetting(
				value,
				'--reg-read-concurrency',
				REG_READ_CONCURRENCY_MIN,
				REG_READ_CONCURRENCY_MAX
			);
			return consumed;
		case '--sse-heartbeat-ms':
			state.sseHeartbeatMs = parseIntSetting(
				value,
				'--sse-heartbeat-ms',
				HEARTBEAT_MIN_MS,
				HEARTBEAT_MAX_MS
			);
			return consumed;
		default:
			throw new Error(`Unknown option: ${flag}`);
	}
}

export function parseDeviceServerCli(
	argv: readonly string[],
	env: Readonly<Record<string, string | undefined>> = process.env
): Effect.Effect<ParsedCliOptions, Error> {
	return Effect.try({
		try: () => {
			if (argv.includes('-h') || argv.includes('--help')) {
				const initial = readInitialStateFromEnv(env);
				return { config: initial, healthcheck: false, help: true };
			}
			const state = readInitialStateFromEnv(env);
			for (let index = 0; index < argv.length; index += 1) {
				const token = argv[index];
				if (!token.startsWith('--')) {
					throw new Error(`Unexpected positional argument: ${token}`);
				}
				const { flag, inlineValue } = splitFlagToken(token);
				index += applyCliFlag(state, flag, argv, index, inlineValue);
			}
			return {
				config: {
					host: state.host,
					port: state.port,
					staticDir: state.staticDir,
					timeoutMs: state.timeoutMs,
					idleTimeoutMs: state.idleTimeoutMs,
					force: state.force,
					readOnly: state.readOnly,
					regReadConcurrency: state.regReadConcurrency,
					sseHeartbeatMs: state.sseHeartbeatMs,
					debug: state.debug
				},
				healthcheck: state.healthcheck,
				help: false
			};
		},
		catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause)))
	});
}

function jsonResponse(body: unknown, status: number): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			'Content-Type': 'application/json; charset=utf-8',
			'Cache-Control': 'no-store'
		}
	});
}

function errorStatusForCode(code: DeviceErrorCode): number {
	if (code === 'invalid-target') return 400;
	if (code === 'read-only') return 403;
	if (code === 'busy') return 429;
	if (code === 'timeout') return 504;
	if (code === 'server-error') return 503;
	return 502;
}

function deviceErrorResponse(payload: DeviceErrorPayload): Response {
	return jsonResponse(payload, errorStatusForCode(payload.code));
}

function parseBoolParam(raw: string | null): boolean {
	return raw === '1' || raw === 'true';
}

function isJsonContentType(header: string | null): boolean {
	if (header === null) return false;
	const mediaType = header.split(';', 1)[0]?.trim().toLowerCase() ?? '';
	return mediaType === 'application/json';
}

function isCleanOriginUrl(parsed: URL): boolean {
	return (
		(parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
		parsed.pathname === '/' &&
		parsed.search === '' &&
		parsed.hash === '' &&
		parsed.username === '' &&
		parsed.password === ''
	);
}

function isSameOriginWrite(originHeader: string, hostHeader: string | null): boolean {
	if (hostHeader === null || hostHeader.trim() === '') return false;
	const parsedOrigin = Effect.runSync(Effect.either(Effect.try(() => new URL(originHeader))));
	if (Either.isLeft(parsedOrigin) || !isCleanOriginUrl(parsedOrigin.right)) return false;

	const originUrl = parsedOrigin.right;
	const parsedHost = Effect.runSync(
		Effect.either(Effect.try(() => new URL(`${originUrl.protocol}//${hostHeader.trim()}`)))
	);
	if (Either.isLeft(parsedHost) || !isCleanOriginUrl(parsedHost.right)) return false;
	return originUrl.host === parsedHost.right.host;
}

function parseClientIdHeader(header: string | null): string | undefined {
	if (header === null) return undefined;
	const trimmed = header.trim();
	if (trimmed.length === 0) return undefined;
	return trimmed.slice(0, MAX_CLIENT_ID_LENGTH);
}

type BodyRead =
	| { readonly kind: 'text'; readonly text: string }
	| { readonly kind: 'invalid' }
	| { readonly kind: 'timeout' };

interface BodyChunk {
	readonly done: boolean;
	readonly value?: Uint8Array;
}

type BodyStep =
	| { readonly kind: 'chunk'; readonly result: BodyChunk }
	| { readonly kind: 'failed' }
	| { readonly kind: 'timeout' };

/**
 * Reads at most `maxBytes` of the request body within `budgetMs`. Past the budget the reader is
 * cancelled and the caller gets `timeout`, so a body that stalls cannot hold the request open.
 */
async function readBoundedBodyText(
	request: Request,
	maxBytes: number,
	budgetMs: number
): Promise<BodyRead> {
	const rawLength = request.headers.get('content-length');
	if (rawLength !== null) {
		const declared = Number.parseInt(rawLength.trim(), 10);
		if (Number.isFinite(declared) && declared > maxBytes) return { kind: 'invalid' };
	}
	if (!request.body) return { kind: 'text', text: '' };

	const reader = request.body.getReader();
	let budgetTimer: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<BodyStep>((resolve) => {
		budgetTimer = setTimeout(() => resolve({ kind: 'timeout' }), budgetMs);
	});
	const read = await collectBody(() => reader.read(), maxBytes, expired);
	clearTimeout(budgetTimer);
	if (read.kind !== 'bytes') {
		void reader.cancel().catch(() => undefined);
		return read;
	}
	const decoded = Effect.runSync(Effect.either(Effect.try(() => UTF8_DECODER.decode(read.bytes))));
	return Either.isRight(decoded) ? { kind: 'text', text: decoded.right } : { kind: 'invalid' };
}

async function collectBody(
	readChunk: () => Promise<BodyChunk>,
	maxBytes: number,
	expired: Promise<BodyStep>
): Promise<
	{ readonly kind: 'bytes'; readonly bytes: Uint8Array } | Exclude<BodyRead, { kind: 'text' }>
> {
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const step = await Promise.race([
			readChunk().then(
				(result): BodyStep => ({ kind: 'chunk', result }),
				(): BodyStep => ({ kind: 'failed' })
			),
			expired
		]);
		if (step.kind === 'timeout') return { kind: 'timeout' };
		if (step.kind === 'failed') return { kind: 'invalid' };
		const { done, value } = step.result;
		if (done || value === undefined) break;
		total += value.byteLength;
		if (total > maxBytes) return { kind: 'invalid' };
		chunks.push(value);
	}
	const combined = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { kind: 'bytes', bytes: combined };
}

function handleHealthRequest(
	request: Request,
	readOnly: boolean,
	writeDeadlineMs: number
): Response {
	if (request.method === 'HEAD') {
		return new Response(null, {
			status: 200,
			headers: {
				'Content-Type': 'application/json; charset=utf-8',
				'Cache-Control': 'no-store'
			}
		});
	}
	if (request.method !== 'GET') {
		return new Response('Method Not Allowed', {
			status: 405,
			headers: { Allow: 'GET, HEAD' }
		});
	}
	return jsonResponse({ ok: true, writable: !readOnly, writeDeadlineMs }, 200);
}

async function handleWriteRequest(
	request: Request,
	hub: TargetHub,
	readOnly: boolean,
	bodyBudgetMs: number
): Promise<Response> {
	if (request.method !== 'POST') {
		return new Response('Method Not Allowed', {
			status: 405,
			headers: { Allow: 'POST' }
		});
	}

	const originHeader = request.headers.get('origin');
	if (originHeader !== null && !isSameOriginWrite(originHeader, request.headers.get('host'))) {
		return deviceErrorResponse({ code: 'read-only', detail: 'cross-origin' });
	}

	if (readOnly) {
		return deviceErrorResponse({ code: 'read-only', detail: 'server-read-only' });
	}

	if (!isJsonContentType(request.headers.get('content-type'))) {
		return deviceErrorResponse({ code: 'invalid-target' });
	}

	// The body budget is part of the advertised write bound; a request past it never reaches the queue.
	const body = await readBoundedBodyText(request, MAX_WRITE_BODY_BYTES, bodyBudgetMs);
	if (body.kind === 'timeout') {
		return deviceErrorResponse({ code: 'timeout' });
	}
	if (body.kind === 'invalid') {
		return deviceErrorResponse({ code: 'invalid-target' });
	}

	const parsed = Effect.runSync(Effect.either(decodeDeviceWriteRequest(body.text)));
	if (Either.isLeft(parsed)) {
		return deviceErrorResponse({ code: 'invalid-target' });
	}

	const target = validateDeviceTarget({
		host: parsed.right.host,
		port: parsed.right.port,
		slot: parsed.right.slot
	});
	if (target === null) {
		return deviceErrorResponse({ code: 'invalid-target' });
	}

	const clientId = parseClientIdHeader(request.headers.get(HEADER_CLIENT_ID));
	const result = await hub.writeRegister(
		target,
		parsed.right.address,
		parsed.right.value,
		clientId
	);
	if (Either.isLeft(result)) {
		return deviceErrorResponse(result.left);
	}
	return jsonResponse(result.right, 200);
}

async function handleSnapshotRequest(
	request: Request,
	url: URL,
	hub: TargetHub
): Promise<Response> {
	if (request.method !== 'GET' && request.method !== 'HEAD') {
		return new Response('Method Not Allowed', {
			status: 405,
			headers: { Allow: 'GET, HEAD' }
		});
	}

	const target = validateDeviceTarget({
		host: url.searchParams.get('host'),
		port: url.searchParams.get('port'),
		slot: url.searchParams.get('slot')
	});
	if (target === null) {
		return deviceErrorResponse({ code: 'invalid-target' });
	}

	const fresh = parseBoolParam(url.searchParams.get('fresh'));
	const result = await hub.getSnapshot(target, { fresh });
	if (Either.isLeft(result)) {
		return deviceErrorResponse(result.left);
	}

	const snapshot = result.right;
	const headers = new Headers({
		ETag: snapshot.etag,
		[HEADER_SNAPSHOT_SEQ]: String(snapshot.seq),
		[HEADER_SNAPSHOT_CAPTURED_AT]: String(snapshot.capturedAt),
		'Cache-Control': 'no-store'
	});

	if (matchesIfNoneMatch(request.headers.get('if-none-match'), snapshot.etag)) {
		return new Response(null, { status: 304, headers });
	}

	headers.set('Content-Type', 'application/octet-stream');
	headers.set('Content-Length', String(snapshot.bytes.byteLength));
	if (request.method === 'HEAD') {
		return new Response(null, { status: 200, headers });
	}
	return new Response(new Uint8Array(snapshot.bytes), { status: 200, headers });
}

function handleStreamRequest(
	request: Request,
	url: URL,
	hub: TargetHub,
	heartbeatMs: number,
	activeStreams: Set<() => void>
): Response {
	if (request.method !== 'GET') {
		return new Response('Method Not Allowed', {
			status: 405,
			headers: { Allow: 'GET' }
		});
	}

	const target = validateDeviceTarget({
		host: url.searchParams.get('host'),
		port: url.searchParams.get('port'),
		slot: url.searchParams.get('slot')
	});
	if (target === null) {
		return deviceErrorResponse({ code: 'invalid-target' });
	}

	const rawInterval = url.searchParams.get('interval');
	const intervalMs =
		rawInterval === null || rawInterval.trim() === ''
			? DEFAULT_POLL_INTERVAL_MS
			: parsePollIntervalMs(rawInterval);
	if (intervalMs === null) {
		return deviceErrorResponse({ code: 'invalid-target' });
	}

	const includeRaw = parseBoolParam(url.searchParams.get('raw'));
	let cleanupStream: () => void = () => undefined;

	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			let closed = false;
			let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
			let unsubscribe: (() => void) | null = null;

			const cleanup = (): void => {
				if (closed) return;
				closed = true;
				activeStreams.delete(cleanup);
				request.signal.removeEventListener('abort', cleanup);
				if (heartbeatTimer !== null) {
					clearInterval(heartbeatTimer);
					heartbeatTimer = null;
				}
				const unsub = unsubscribe;
				unsubscribe = null;
				unsub?.();
				Effect.runSync(Effect.ignore(Effect.try(() => controller.close())));
			};

			cleanupStream = cleanup;
			activeStreams.add(cleanup);

			const pushBytes = (bytes: Uint8Array): void => {
				if (closed) return;
				const enqueued = Effect.runSync(Effect.either(Effect.try(() => controller.enqueue(bytes))));
				if (Either.isLeft(enqueued)) cleanup();
			};

			const onEvent = (event: StreamEvent): void => {
				pushBytes(UTF8_ENCODER.encode(encodeSseEvent(event)));
			};

			if (request.signal.aborted) {
				cleanup();
				return;
			}

			request.signal.addEventListener('abort', cleanup, { once: true });
			heartbeatTimer = setInterval(() => {
				pushBytes(SSE_PING_BYTES);
			}, heartbeatMs);
			const unsub = hub.subscribe(target, { intervalMs, includeRaw, onEvent });
			if (closed) {
				unsub();
			} else {
				unsubscribe = unsub;
			}
		},
		cancel() {
			cleanupStream();
		}
	});

	return new Response(stream, {
		status: 200,
		headers: {
			'Content-Type': 'text/event-stream; charset=utf-8',
			'Cache-Control': 'no-cache, no-transform',
			Connection: 'keep-alive',
			'X-Accel-Buffering': 'no'
		}
	});
}

function handleApiRequest(
	request: Request,
	url: URL,
	hub: TargetHub,
	readOnly: boolean,
	timeoutMs: number,
	writeDeadlineMs: number,
	heartbeatMs: number,
	activeStreams: Set<() => void>
): Response | Promise<Response> {
	if (url.pathname === '/api/health') {
		return handleHealthRequest(request, readOnly, writeDeadlineMs);
	}
	if (url.pathname === '/api/snapshot') {
		return handleSnapshotRequest(request, url, hub);
	}
	if (url.pathname === '/api/stream') {
		return handleStreamRequest(request, url, hub, heartbeatMs, activeStreams);
	}
	if (url.pathname === '/api/write') {
		return handleWriteRequest(request, hub, readOnly, timeoutMs);
	}
	return jsonResponse({ code: 'not-found' }, 404);
}

export function startDeviceServer(config: DeviceServerConfig): DeviceServerHandle {
	const readOnly = config.readOnly ?? false;
	const hub = new TargetHub({
		timeoutMs: config.timeoutMs,
		idleTimeoutMs: config.idleTimeoutMs,
		force: config.force,
		regReadConcurrency: config.regReadConcurrency,
		debug: config.debug
	});
	const writeDeadlineMs = deviceWriteBoundMs(config.timeoutMs);
	const activeStreams = new Set<() => void>();
	const staticHandler =
		config.staticDir !== null ? createStaticAssetHandler(config.staticDir) : null;

	const server = Bun.serve<undefined>({
		hostname: config.host,
		port: config.port,
		idleTimeout: 0,
		fetch(request) {
			const parsed = Effect.runSync(Effect.either(Effect.try(() => new URL(request.url))));
			if (Either.isLeft(parsed)) {
				return new Response('Bad Request', { status: 400 });
			}
			const url = parsed.right;
			if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
				return handleApiRequest(
					request,
					url,
					hub,
					readOnly,
					config.timeoutMs,
					writeDeadlineMs,
					config.sseHeartbeatMs,
					activeStreams
				);
			}
			if (staticHandler !== null) {
				return staticHandler(request, url);
			}
			return new Response('Not Found', { status: 404 });
		}
	});

	let stopped = false;
	const port = server.port ?? config.port;
	const displayHost = config.host === '0.0.0.0' ? '127.0.0.1' : config.host;
	return {
		server,
		port,
		url: `http://${displayHost}:${port}`,
		stop: () => {
			if (stopped) return;
			stopped = true;
			for (const closeStream of Array.from(activeStreams)) {
				closeStream();
			}
			activeStreams.clear();
			hub.shutdown();
			void server.stop(true);
		}
	};
}

function runHealthcheck(port: number): void {
	const url = `http://127.0.0.1:${port}/api/health`;
	void fetch(url, { signal: AbortSignal.timeout(2000) }).then(
		(response) => {
			process.exit(response.ok ? 0 : 1);
		},
		() => {
			process.exit(1);
		}
	);
}

export function runDeviceServerCli(argv: readonly string[] = process.argv.slice(2)): void {
	const parsed = Effect.runSync(Effect.either(parseDeviceServerCli(argv)));
	if (Either.isLeft(parsed)) {
		console.error(`Error: ${parsed.left.message}\n\n${CLI_USAGE}`);
		process.exit(1);
	}

	if (parsed.right.help) {
		console.log(CLI_USAGE);
		return;
	}

	if (parsed.right.healthcheck) {
		runHealthcheck(parsed.right.config.port);
		return;
	}

	const handle = startDeviceServer(parsed.right.config);
	console.log(`READY ${handle.url}`);

	let exiting = false;
	const shutdown = (): void => {
		if (exiting) return;
		exiting = true;
		handle.stop();
		process.exit(0);
	};
	process.on('SIGINT', shutdown);
	process.on('SIGTERM', shutdown);
}
