import { Data, Effect, Either } from 'effect';

export const BRIDGE_PROTOCOL_VERSION = 1 as const;
export const DEFAULT_BRIDGE_URL = 'ws://127.0.0.1:8765';
export const DEFAULT_BRIDGE_PORT = 5253;
export const DEFAULT_BRIDGE_LISTEN_PORT = 8765;
export const DEFAULT_BRIDGE_TIMEOUT = '2s';
export const DEFAULT_BRIDGE_DEADLINE_MS = 10_000;
export const DEFAULT_BRIDGE_ALLOW_ORIGINS = ['https://lomzem.github.io'] as const;

export interface BridgeTarget {
	readonly host: string;
	readonly port: number;
	readonly slot: number;
}

export interface BridgeSnapshotRequest {
	readonly version: typeof BRIDGE_PROTOCOL_VERSION;
	readonly type: 'snapshot';
	readonly id: string;
}

export interface BridgeCancelRequest {
	readonly version: typeof BRIDGE_PROTOCOL_VERSION;
	readonly type: 'cancel';
	readonly id: string;
}

export type BridgeClientMessage = BridgeSnapshotRequest | BridgeCancelRequest;

export interface BridgeReadyMessage {
	readonly version: typeof BRIDGE_PROTOCOL_VERSION;
	readonly type: 'ready';
	readonly target: BridgeTarget;
}

export interface BridgeChunkMessage {
	readonly version: typeof BRIDGE_PROTOCOL_VERSION;
	readonly type: 'chunk';
	readonly id: string;
	readonly text: string;
}

export interface BridgeDoneMessage {
	readonly version: typeof BRIDGE_PROTOCOL_VERSION;
	readonly type: 'done';
	readonly id: string;
}

export interface BridgeErrorMessage {
	readonly version: typeof BRIDGE_PROTOCOL_VERSION;
	readonly type: 'error';
	readonly id?: string;
	readonly message: string;
}

export type BridgeServerMessage =
	| BridgeReadyMessage
	| BridgeChunkMessage
	| BridgeDoneMessage
	| BridgeErrorMessage;

export class BridgeProtocolError extends Data.TaggedError('BridgeProtocolError')<{
	readonly message: string;
	readonly cause?: unknown;
}> {}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readNonEmptyString(value: unknown, field: string): string {
	if (typeof value !== 'string' || value.trim().length === 0) {
		throw new Error(`Invalid ${field}: expected a non-empty string`);
	}
	return value;
}

function readString(value: unknown, field: string): string {
	if (typeof value !== 'string') {
		throw new Error(`Invalid ${field}: expected a string`);
	}
	return value;
}

function readIntInRange(value: unknown, field: string, min: number, max: number): number {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
		throw new Error(`Invalid ${field}: expected integer in ${min}..${max}`);
	}
	return value;
}

function parseJsonRecord(raw: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(raw);
	if (!isRecord(parsed)) {
		throw new Error('Bridge frame must be a JSON object');
	}
	if (parsed.version !== BRIDGE_PROTOCOL_VERSION) {
		throw new Error(`Unsupported bridge protocol version: ${String(parsed.version)}`);
	}
	return parsed;
}

function parseTarget(value: unknown): BridgeTarget {
	if (!isRecord(value)) {
		throw new Error('Invalid ready target: expected an object');
	}
	return {
		host: readNonEmptyString(value.host, 'target.host'),
		port: readIntInRange(value.port, 'target.port', 1, 65_535),
		slot: readIntInRange(value.slot, 'target.slot', 1, 20)
	};
}

function parseErrorMessage(record: Record<string, unknown>): BridgeErrorMessage {
	const message = readNonEmptyString(record.message, 'message');
	if (record.id === undefined) {
		return { version: BRIDGE_PROTOCOL_VERSION, type: 'error', message };
	}
	return {
		version: BRIDGE_PROTOCOL_VERSION,
		type: 'error',
		id: readNonEmptyString(record.id, 'id'),
		message
	};
}

function decodeServerRecord(record: Record<string, unknown>): BridgeServerMessage {
	switch (record.type) {
		case 'ready':
			return {
				version: BRIDGE_PROTOCOL_VERSION,
				type: 'ready',
				target: parseTarget(record.target)
			};
		case 'chunk':
			return {
				version: BRIDGE_PROTOCOL_VERSION,
				type: 'chunk',
				id: readNonEmptyString(record.id, 'id'),
				text: readString(record.text, 'text')
			};
		case 'done':
			return {
				version: BRIDGE_PROTOCOL_VERSION,
				type: 'done',
				id: readNonEmptyString(record.id, 'id')
			};
		case 'error':
			return parseErrorMessage(record);
		default:
			throw new Error(`Unknown bridge server message type: ${String(record.type)}`);
	}
}

function formatCleanBridgeUrl(parsed: URL): string {
	if (parsed.pathname === '/' && parsed.search === '' && parsed.hash === '') {
		return `${parsed.protocol}//${parsed.host}`;
	}
	return parsed.toString();
}

function parseValidatedBridgeUrl(raw: string): URL | undefined {
	const trimmed = raw.trim();
	if (trimmed.length === 0) return undefined;
	const parsed = Effect.runSync(Effect.either(Effect.try(() => new URL(trimmed))));
	if (Either.isLeft(parsed)) return undefined;
	const url = parsed.right;
	if ((url.protocol !== 'ws:' && url.protocol !== 'wss:') || url.hostname.length === 0) {
		return undefined;
	}
	return url;
}

export function redactBridgeUrl(raw: string): string {
	const parsed = parseValidatedBridgeUrl(raw);
	if (!parsed) return '<invalid bridge URL>';
	parsed.username = '';
	parsed.password = '';
	parsed.searchParams.delete('token');
	return formatCleanBridgeUrl(parsed);
}

export function withBridgeToken(baseUrl: string, token: string): string {
	const trimmedToken = token.trim();
	if (trimmedToken.length === 0) return baseUrl;
	const parsed = parseValidatedBridgeUrl(baseUrl);
	if (!parsed || parsed.searchParams.has('token')) return baseUrl;
	parsed.searchParams.set('token', trimmedToken);
	return parsed.toString();
}

export function parseBridgeUrl(raw: string): Effect.Effect<string, BridgeProtocolError> {
	return Effect.try({
		try: () => {
			const trimmed = raw.trim();
			if (trimmed.length === 0) {
				throw new Error('Bridge URL must not be empty');
			}
			const parsed = new URL(trimmed);
			if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
				throw new Error('Bridge URL must use ws:// or wss://');
			}
			if (parsed.hostname.length === 0) {
				throw new Error('Bridge URL must include a host');
			}
			return trimmed;
		},
		catch: (cause) =>
			new BridgeProtocolError({
				message: cause instanceof Error ? cause.message : 'Invalid bridge URL',
				cause
			})
	});
}

export function parseClientMessage(
	raw: string
): Effect.Effect<BridgeClientMessage, BridgeProtocolError> {
	return Effect.try({
		try: () => {
			const record = parseJsonRecord(raw);
			if (record.type === 'snapshot' || record.type === 'cancel') {
				return {
					version: BRIDGE_PROTOCOL_VERSION,
					type: record.type,
					id: readNonEmptyString(record.id, 'id')
				};
			}
			throw new Error(`Unknown bridge client message type: ${String(record.type)}`);
		},
		catch: (cause) =>
			new BridgeProtocolError({
				message: cause instanceof Error ? cause.message : 'Invalid bridge client message',
				cause
			})
	});
}

export function parseServerMessage(
	raw: string
): Effect.Effect<BridgeServerMessage, BridgeProtocolError> {
	return Effect.try({
		try: () => decodeServerRecord(parseJsonRecord(raw)),
		catch: (cause) =>
			new BridgeProtocolError({
				message: cause instanceof Error ? cause.message : 'Invalid bridge server message',
				cause
			})
	});
}
