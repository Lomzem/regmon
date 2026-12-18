import { Data, Effect, Either } from 'effect';
import {
	HEADER_CLIENT_ID,
	HEADER_SNAPSHOT_CAPTURED_AT,
	HEADER_SNAPSHOT_SEQ,
	decodeDeviceErrorPayload,
	decodeDeviceHealth,
	decodeDeviceWriteResult,
	decodeSseEvent,
	type DeviceErrorCode,
	type DeviceHealth,
	type DeviceTarget,
	type DeviceWriteResult,
	type StreamEvent
} from '$lib/contracts/device-api';
import { REGISTER_COUNT } from '$lib/contracts/register-values';

export type ServerClientErrorCode = DeviceErrorCode | 'disconnected';

export class ServerClientError extends Data.TaggedError('ServerClientError')<{
	readonly code: ServerClientErrorCode;
	readonly detail?: string;
	readonly raw?: string;
	readonly message: string;
}> {}

export interface FetchDeviceSnapshotOptions {
	readonly fresh?: boolean;
	readonly etag?: string;
	readonly signal?: AbortSignal;
}

export type DeviceSnapshotResult =
	| {
			readonly unchanged: true;
			readonly seq: number;
			readonly capturedAt: number;
			readonly etag: string | null;
	  }
	| {
			readonly unchanged: false;
			readonly values: Uint8Array;
			readonly seq: number;
			readonly capturedAt: number;
			readonly etag: string | null;
	  };

export interface OpenDeviceStreamOptions {
	readonly intervalMs: number;
	readonly includeRaw: boolean;
	readonly signal: AbortSignal;
	readonly onEvent: (event: StreamEvent) => void;
}

interface ParsedSseBlock {
	readonly eventName: string;
	readonly data: string;
}

function buildApiUrl(path: string, params: URLSearchParams): string {
	return `${path}?${params.toString()}`;
}

function buildTargetParams(target: DeviceTarget): URLSearchParams {
	const params = new URLSearchParams();
	params.set('host', target.host);
	params.set('port', String(target.port));
	params.set('slot', String(target.slot));
	return params;
}

function parseHeaderInt(headers: Headers, name: string, fallback: number): number {
	const raw = headers.get(name);
	if (raw === null) return fallback;
	const parsed = Number.parseInt(raw.trim(), 10);
	return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function errorText(cause: unknown): string {
	return cause instanceof Error ? cause.message : String(cause);
}

function decodeHttpError(response: Response): Promise<ServerClientError> {
	return response.text().then(
		(body) => {
			const decoded = Effect.runSync(Effect.either(decodeDeviceErrorPayload(body)));
			if (Either.isRight(decoded)) {
				return new ServerClientError({
					code: decoded.right.code,
					detail: decoded.right.detail,
					raw: decoded.right.raw,
					message: decoded.right.code
				});
			}
			return new ServerClientError({
				code: 'server-error',
				message: `HTTP ${response.status}`
			});
		},
		() =>
			new ServerClientError({
				code: 'server-error',
				message: `HTTP ${response.status}`
			})
	);
}

function toNetworkError(cause: unknown): ServerClientError {
	if (cause instanceof ServerClientError) return cause;
	return new ServerClientError({
		code: 'disconnected',
		message: errorText(cause)
	});
}

function stripLeadingSpace(value: string): string {
	return value.startsWith(' ') ? value.slice(1) : value;
}

function parseSseBlock(block: string): ParsedSseBlock | null {
	let eventName = 'message';
	const dataLines: string[] = [];

	for (const line of block.split('\n')) {
		if (line.length === 0 || line.startsWith(':')) continue;
		if (line.startsWith('event:')) {
			eventName = stripLeadingSpace(line.slice(6));
		} else if (line.startsWith('data:')) {
			dataLines.push(stripLeadingSpace(line.slice(5)));
		}
	}

	if (dataLines.length === 0) return null;
	return { eventName, data: dataLines.join('\n') };
}

function dispatchSseBlock(block: string, onEvent: (event: StreamEvent) => void): void {
	const parsed = parseSseBlock(block);
	if (parsed === null) return;

	const decoded = Effect.runSync(Effect.either(decodeSseEvent(parsed.eventName, parsed.data)));
	if (Either.isLeft(decoded)) {
		throw new ServerClientError({
			code: 'protocol',
			message: decoded.left.message
		});
	}
	onEvent(decoded.right);
}

function drainSseBuffer(
	buffer: string,
	signal: AbortSignal,
	onEvent: (event: StreamEvent) => void
): string {
	let remaining = buffer;
	let sep = remaining.indexOf('\n\n');
	while (sep !== -1) {
		const block = remaining.slice(0, sep);
		remaining = remaining.slice(sep + 2);
		dispatchSseBlock(block, onEvent);
		if (signal.aborted) return '';
		sep = remaining.indexOf('\n\n');
	}
	return remaining;
}

async function consumeSseReader(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	signal: AbortSignal,
	onEvent: (event: StreamEvent) => void
): Promise<void> {
	const decoder = new TextDecoder();
	let buffer = '';

	while (!signal.aborted) {
		const step = await reader.read().then(
			(value) => ({ ok: true as const, value }),
			(cause: unknown) => ({ ok: false as const, cause })
		);
		if (signal.aborted) return;
		if (!step.ok) throw toNetworkError(step.cause);
		if (step.value.done) {
			throw new ServerClientError({
				code: 'disconnected',
				message: 'Stream closed'
			});
		}

		const text = decoder.decode(step.value.value, { stream: true });
		if (text.length === 0) continue;
		buffer = drainSseBuffer((buffer + text).replace(/\r\n/g, '\n'), signal, onEvent);
	}
}

export async function fetchDeviceSnapshot(
	target: DeviceTarget,
	options: FetchDeviceSnapshotOptions = {}
): Promise<DeviceSnapshotResult> {
	const params = buildTargetParams(target);
	if (options.fresh) params.set('fresh', '1');

	const headers: Record<string, string> = {};
	if (options.etag) headers['If-None-Match'] = options.etag;

	const url = buildApiUrl('/api/snapshot', params);
	const response = await fetch(url, { headers, signal: options.signal }).then(
		(res) => res,
		(cause: unknown) => {
			throw toNetworkError(cause);
		}
	);

	const seq = parseHeaderInt(response.headers, HEADER_SNAPSHOT_SEQ, 0);
	const capturedAt = parseHeaderInt(response.headers, HEADER_SNAPSHOT_CAPTURED_AT, Date.now());
	const etag = response.headers.get('etag');

	if (response.status === 304) {
		return { unchanged: true, seq, capturedAt, etag };
	}
	if (!response.ok) {
		throw await decodeHttpError(response);
	}

	const buffer = await response.arrayBuffer().then(
		(buf) => buf,
		(cause: unknown) => {
			throw toNetworkError(cause);
		}
	);
	const values = new Uint8Array(buffer);
	if (values.byteLength !== REGISTER_COUNT) {
		throw new ServerClientError({
			code: 'protocol',
			message: `Expected ${REGISTER_COUNT} bytes`
		});
	}
	return { unchanged: false, values, seq, capturedAt, etag };
}

export async function openDeviceStream(
	target: DeviceTarget,
	options: OpenDeviceStreamOptions
): Promise<void> {
	if (options.signal.aborted) return;

	const params = buildTargetParams(target);
	params.set('interval', String(options.intervalMs));
	params.set('raw', options.includeRaw ? '1' : '0');

	const url = buildApiUrl('/api/stream', params);
	const fetched = await fetch(url, {
		headers: { Accept: 'text/event-stream' },
		signal: options.signal
	}).then(
		(response) => ({ ok: true as const, response }),
		(cause: unknown) => ({ ok: false as const, cause })
	);

	if (options.signal.aborted) return;
	if (!fetched.ok) throw toNetworkError(fetched.cause);

	const { response } = fetched;
	if (!response.ok) {
		const error = await decodeHttpError(response);
		if (options.signal.aborted) return;
		throw error;
	}
	if (!response.body) {
		throw new ServerClientError({
			code: 'protocol',
			message: 'Empty stream'
		});
	}

	const reader = response.body.getReader();
	const cancelReader = (): Promise<void> =>
		reader.cancel().then(
			() => undefined,
			() => undefined
		);
	const cancelOnAbort = (): void => {
		void cancelReader();
	};
	options.signal.addEventListener('abort', cancelOnAbort, { once: true });

	// Every exit (abort, EOF, read failure, undecodable payload) cancels the body so the server
	// sees the stream close, then drops the listener and the lock.
	await consumeSseReader(reader, options.signal, options.onEvent).finally(async () => {
		await cancelReader();
		options.signal.removeEventListener('abort', cancelOnAbort);
		Effect.runSync(Effect.ignore(Effect.try(() => reader.releaseLock())));
	});
}

export async function fetchServerHealth(signal?: AbortSignal): Promise<DeviceHealth> {
	const response = await fetch('/api/health', { signal }).then(
		(res) => res,
		(cause: unknown) => {
			throw toNetworkError(cause);
		}
	);
	if (!response.ok) {
		throw await decodeHttpError(response);
	}
	const body = await response.text().then(
		(text) => text,
		(cause: unknown) => {
			throw toNetworkError(cause);
		}
	);
	const decoded = Effect.runSync(Effect.either(decodeDeviceHealth(body)));
	if (Either.isLeft(decoded)) {
		throw new ServerClientError({
			code: 'protocol',
			message: decoded.left.message
		});
	}
	return decoded.right;
}

export async function writeNetworkRegister(
	target: DeviceTarget,
	address: number,
	value: number,
	clientId: string,
	signal?: AbortSignal
): Promise<DeviceWriteResult> {
	const response = await fetch('/api/write', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			[HEADER_CLIENT_ID]: clientId
		},
		body: JSON.stringify({
			host: target.host,
			port: target.port,
			slot: target.slot,
			address: address & 0xff,
			value: value & 0xff
		}),
		signal
	}).then(
		(res) => res,
		(cause: unknown) => {
			throw toNetworkError(cause);
		}
	);

	if (!response.ok) {
		throw await decodeHttpError(response);
	}
	const body = await response.text().then(
		(text) => text,
		(cause: unknown) => {
			throw toNetworkError(cause);
		}
	);
	const decoded = Effect.runSync(Effect.either(decodeDeviceWriteResult(body)));
	if (Either.isLeft(decoded)) {
		throw new ServerClientError({
			code: 'protocol',
			message: decoded.left.message
		});
	}
	return decoded.right;
}
