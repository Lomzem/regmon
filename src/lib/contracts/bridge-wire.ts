import { Data, Effect, Either, ParseResult, Schema } from 'effect';

export const BRIDGE_PROTOCOL_VERSION = 2 as const;
export const DEFAULT_BRIDGE_URL = 'ws://127.0.0.1:8765';
export const DEFAULT_BRIDGE_PORT = 5253;
export const DEFAULT_BRIDGE_LISTEN_PORT = 8765;
export const DEFAULT_BRIDGE_TIMEOUT_MS = 2000;
export const BRIDGE_TIMEOUT_MIN_MS = 100;
export const BRIDGE_TIMEOUT_MAX_MS = 30_000;
export const BRIDGE_SLOT_MIN = 1;
export const BRIDGE_SLOT_MAX = 20;
export const BRIDGE_HOST_PATTERN = /^[A-Za-z0-9.:-]+$/;
export const DEFAULT_ALLOWED_ORIGIN = 'https://lomzem.github.io';
export const DEFAULT_BRIDGE_ALLOW_ORIGINS = [DEFAULT_ALLOWED_ORIGIN] as const;

const SNAPSHOT_HEX_PATTERN = /^[0-9a-fA-F]{512}$/;
const INCOMPLETE_DETAIL_PATTERN = /^\d{1,2}\/16$/;

export function isDefaultAllowedOrigin(origin: string): boolean {
	const parsed = Effect.runSync(Effect.either(Effect.try(() => new URL(origin))));
	if (Either.isLeft(parsed)) return false;
	const url = parsed.right;
	const isBareOrigin =
		url.pathname === '/' &&
		url.search === '' &&
		url.hash === '' &&
		url.username === '' &&
		url.password === '' &&
		origin.toLowerCase() === url.origin;
	if (!isBareOrigin) return false;
	if (url.origin === DEFAULT_ALLOWED_ORIGIN) return true;
	return url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
}

const NonEmptyString = Schema.String.pipe(
	Schema.filter((value) => value.trim().length > 0, {
		message: () => 'Expected a non-empty string'
	})
);

const BridgeHostSchema = Schema.String.pipe(Schema.pattern(BRIDGE_HOST_PATTERN));

const BridgePortSchema = Schema.Int.pipe(Schema.between(1, 65_535));

const BridgeSlotSchema = Schema.Int.pipe(Schema.between(BRIDGE_SLOT_MIN, BRIDGE_SLOT_MAX));

const SnapshotHexSchema = Schema.String.pipe(Schema.pattern(SNAPSHOT_HEX_PATTERN));

const IncompleteDetailSchema = Schema.String.pipe(Schema.pattern(INCOMPLETE_DETAIL_PATTERN));

export const BridgeTargetSchema = Schema.Struct({
	host: BridgeHostSchema,
	port: BridgePortSchema,
	slot: BridgeSlotSchema
});

export type BridgeTarget = Schema.Schema.Type<typeof BridgeTargetSchema>;

export const BRIDGE_ERROR_CODES = [
	'dns',
	'refused',
	'timeout',
	'nack',
	'incomplete',
	'revoked',
	'protocol',
	'busy'
] as const;

export const BridgeErrorCodeSchema = Schema.Literal(...BRIDGE_ERROR_CODES);

export type BridgeErrorCode = Schema.Schema.Type<typeof BridgeErrorCodeSchema>;

export const BridgeSnapshotRequestSchema = Schema.Struct({
	v: Schema.Literal(BRIDGE_PROTOCOL_VERSION),
	type: Schema.Literal('snapshot'),
	id: NonEmptyString
});

export type BridgeSnapshotRequest = Schema.Schema.Type<typeof BridgeSnapshotRequestSchema>;

export const BridgeCancelRequestSchema = Schema.Struct({
	v: Schema.Literal(BRIDGE_PROTOCOL_VERSION),
	type: Schema.Literal('cancel'),
	id: NonEmptyString
});

export type BridgeCancelRequest = Schema.Schema.Type<typeof BridgeCancelRequestSchema>;

export const BridgeClientMessageSchema = Schema.Union(
	BridgeSnapshotRequestSchema,
	BridgeCancelRequestSchema
);

export type BridgeClientMessage = Schema.Schema.Type<typeof BridgeClientMessageSchema>;

export const BridgeReadyMessageSchema = Schema.Struct({
	v: Schema.Literal(BRIDGE_PROTOCOL_VERSION),
	type: Schema.Literal('ready'),
	target: BridgeTargetSchema
});

export type BridgeReadyMessage = Schema.Schema.Type<typeof BridgeReadyMessageSchema>;

export const BridgeSnapshotMessageSchema = Schema.Struct({
	v: Schema.Literal(BRIDGE_PROTOCOL_VERSION),
	type: Schema.Literal('snapshot'),
	id: NonEmptyString,
	bytes: SnapshotHexSchema,
	raw: Schema.String
});

export type BridgeSnapshotMessage = Schema.Schema.Type<typeof BridgeSnapshotMessageSchema>;

export const BridgeErrorMessageSchema = Schema.Struct({
	v: Schema.Literal(BRIDGE_PROTOCOL_VERSION),
	type: Schema.Literal('error'),
	id: Schema.optional(NonEmptyString),
	code: BridgeErrorCodeSchema,
	message: NonEmptyString,
	detail: Schema.optional(IncompleteDetailSchema),
	raw: Schema.optional(Schema.String)
});

export type BridgeErrorMessage = Schema.Schema.Type<typeof BridgeErrorMessageSchema>;

export const BridgeServerMessageSchema = Schema.Union(
	BridgeReadyMessageSchema,
	BridgeSnapshotMessageSchema,
	BridgeErrorMessageSchema
);

export type BridgeServerMessage = Schema.Schema.Type<typeof BridgeServerMessageSchema>;

export class BridgeWireError extends Data.TaggedError('BridgeWireError')<{
	readonly message: string;
	readonly cause?: unknown;
}> {}

const decodeClientJson = Schema.decodeUnknown(Schema.parseJson(BridgeClientMessageSchema));
const decodeServerJson = Schema.decodeUnknown(Schema.parseJson(BridgeServerMessageSchema));

export function decodeBridgeClientMessage(
	raw: string
): Effect.Effect<BridgeClientMessage, BridgeWireError> {
	return decodeClientJson(raw).pipe(
		Effect.mapError(
			(cause) =>
				new BridgeWireError({
					message: ParseResult.TreeFormatter.formatErrorSync(cause),
					cause
				})
		)
	);
}

export function decodeBridgeServerMessage(
	raw: string
): Effect.Effect<BridgeServerMessage, BridgeWireError> {
	return decodeServerJson(raw).pipe(
		Effect.mapError(
			(cause) =>
				new BridgeWireError({
					message: ParseResult.TreeFormatter.formatErrorSync(cause),
					cause
				})
		)
	);
}

export function encodeBridgeClientMessage(message: BridgeClientMessage): string {
	return JSON.stringify(message);
}

export function encodeBridgeServerMessage(message: BridgeServerMessage): string {
	return JSON.stringify(message);
}
