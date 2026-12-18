import { Data, Effect, ParseResult, Schema } from 'effect';
import { REGISTER_COUNT, type RegisterSnapshot } from './register-values';

export const DEFAULT_OGP_PORT = 5253;
export const DEVICE_PORT_MIN = 1;
export const DEVICE_PORT_MAX = 65_535;
export const DEVICE_SLOT_MIN = 1;
export const DEVICE_SLOT_MAX = 20;
export const DEVICE_HOST_MAX_LENGTH = 253;
export const DEVICE_HOST_PATTERN = /^[A-Za-z0-9.:-]+$/;

export const POLL_INTERVAL_MIN_MS = 100;
export const POLL_INTERVAL_MAX_MS = 1000;
export const DEFAULT_POLL_INTERVAL_MS = 250;

export const DEFAULT_DEVICE_TIMEOUT_MS = 2000;
export const DEVICE_TIMEOUT_MIN_MS = 100;
export const DEVICE_TIMEOUT_MAX_MS = 30_000;

/** Writes the server admits per target, the active write included; more get `busy`. */
export const MAX_PENDING_WRITES_PER_TARGET = 8;

/** Slack on top of the server's advertised write bound for HTTP and scheduling delays. */
export const WRITE_TRANSPORT_MARGIN_MS = 1000;

/**
 * The longest a register write can take on a server whose OGP timeout is `timeoutMs`, from the
 * moment its HTTP handler starts to its reply. The request body gets one window; past it the
 * server answers `timeout` and the write never enters the queue. Then each of the up to
 * `MAX_PENDING_WRITES_PER_TARGET` writes in the target's queue, plus one for slack, is charged
 * one window each for:
 * - connect and handshake: a write's own timer covers them, and a write timeout closes the
 *   connection, so every later queued write can pay a new one;
 * - the register-read boundary: only the first write of a queue run waits for a read in flight,
 *   at most two windows (a dump's wait for its ACK and for its rows), which these charges cover;
 * - the OGP write itself: its timer restarts when the command is sent.
 * The server advertises this bound in `/api/health`; a client derives it from the default
 * timeout for a server that does not.
 */
export function deviceWriteBoundMs(timeoutMs: number): number {
	const bodyWindowMs = timeoutMs;
	const connectWindowMs = timeoutMs;
	const readBoundaryMs = timeoutMs;
	const writeMs = timeoutMs;
	return (
		bodyWindowMs +
		(MAX_PENDING_WRITES_PER_TARGET + 1) * (connectWindowMs + readBoundaryMs + writeMs)
	);
}

export const DEVICE_WRITE_BOUND_MIN_MS = deviceWriteBoundMs(DEVICE_TIMEOUT_MIN_MS);
export const DEVICE_WRITE_BOUND_MAX_MS = deviceWriteBoundMs(DEVICE_TIMEOUT_MAX_MS);

/** The browser's deadline for one register write: the server's write bound plus transport slack. */
export function deviceWriteDeadlineMs(
	serverWriteBoundMs: number = deviceWriteBoundMs(DEFAULT_DEVICE_TIMEOUT_MS)
): number {
	return serverWriteBoundMs + WRITE_TRANSPORT_MARGIN_MS;
}

export const HEADER_SNAPSHOT_SEQ = 'x-regmon-seq';
export const HEADER_SNAPSHOT_CAPTURED_AT = 'x-regmon-captured-at';
export const HEADER_CLIENT_ID = 'x-regmon-client';

const SNAPSHOT_BASE64_LENGTH = 344;
const HAS_ALNUM_PATTERN = /[A-Za-z0-9]/;
const STRICT_DIGITS_PATTERN = /^\d+$/;
const INCOMPLETE_DETAIL_PATTERN = /^(?:1[0-6]|[0-9])\/16$/;
const SAFE_DETAIL_PATTERN = /^(?:(?:1[0-6]|[0-9])\/16|[a-z0-9][a-z0-9._:/-]{0,31})$/;

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_LOOKUP = new Int16Array(128).fill(-1);
for (let index = 0; index < BASE64_ALPHABET.length; index += 1) {
	BASE64_LOOKUP[BASE64_ALPHABET.charCodeAt(index)] = index;
}

function isValidHostString(value: string): boolean {
	if (value.length === 0 || value.length > DEVICE_HOST_MAX_LENGTH) return false;
	if (value.startsWith('-')) return false;
	return DEVICE_HOST_PATTERN.test(value) && HAS_ALNUM_PATTERN.test(value);
}

export function normalizeDeviceHost(raw: string): string | null {
	const trimmed = raw.trim().toLowerCase();
	return isValidHostString(trimmed) ? trimmed : null;
}

function parseBoundedInt(raw: string | number, min: number, max: number): number | null {
	if (typeof raw === 'number') {
		return Number.isSafeInteger(raw) && raw >= min && raw <= max ? raw : null;
	}
	const trimmed = raw.trim();
	if (!STRICT_DIGITS_PATTERN.test(trimmed)) return null;
	const parsed = Number.parseInt(trimmed, 10);
	return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : null;
}

export function parseDevicePort(raw: string | number): number | null {
	return parseBoundedInt(raw, DEVICE_PORT_MIN, DEVICE_PORT_MAX);
}

export function parseDeviceSlot(raw: string | number): number | null {
	return parseBoundedInt(raw, DEVICE_SLOT_MIN, DEVICE_SLOT_MAX);
}

export function parsePollIntervalMs(raw: string | number): number | null {
	return parseBoundedInt(raw, POLL_INTERVAL_MIN_MS, POLL_INTERVAL_MAX_MS);
}

export interface DeviceTargetInput {
	readonly host?: string | null;
	readonly port?: string | number | null;
	readonly slot?: string | number | null;
}

export const DeviceHostSchema = Schema.String.pipe(
	Schema.filter(isValidHostString, {
		message: () => 'Expected a valid host name or IP address'
	})
);

export const DevicePortSchema = Schema.Int.pipe(Schema.between(DEVICE_PORT_MIN, DEVICE_PORT_MAX));

export const DeviceSlotSchema = Schema.Int.pipe(Schema.between(DEVICE_SLOT_MIN, DEVICE_SLOT_MAX));

export const DeviceTargetSchema = Schema.Struct({
	host: DeviceHostSchema,
	port: DevicePortSchema,
	slot: DeviceSlotSchema
});

export type DeviceTarget = Schema.Schema.Type<typeof DeviceTargetSchema>;

export function canonicalTargetKey(target: DeviceTarget): string {
	return `${target.host.toLowerCase()}:${target.port}:${target.slot}`;
}

export function validateDeviceTarget(input: DeviceTargetInput): DeviceTarget | null {
	if (typeof input.host !== 'string') return null;
	const host = normalizeDeviceHost(input.host);
	if (host === null) return null;

	if (input.slot === undefined || input.slot === null) return null;
	const slot = parseDeviceSlot(input.slot);
	if (slot === null) return null;

	const rawPort = input.port;
	const omittedPort =
		rawPort === undefined ||
		rawPort === null ||
		(typeof rawPort === 'string' && rawPort.trim() === '');
	const port = omittedPort ? DEFAULT_OGP_PORT : parseDevicePort(rawPort);
	if (port === null) return null;

	return { host, port, slot };
}

export const DEVICE_ERROR_CODES = [
	'invalid-target',
	'unreachable',
	'timeout',
	'refused',
	'revoked',
	'protocol',
	'incomplete',
	'unsupported',
	'read-only',
	'busy',
	'server-error'
] as const;

export const DeviceErrorCodeSchema = Schema.Literal(...DEVICE_ERROR_CODES);

export type DeviceErrorCode = Schema.Schema.Type<typeof DeviceErrorCodeSchema>;

const DeviceErrorDetailSchema = Schema.String.pipe(Schema.pattern(SAFE_DETAIL_PATTERN));

function hasValidErrorDetail(payload: {
	readonly code: DeviceErrorCode;
	readonly detail?: string;
}): boolean {
	if (payload.detail === undefined) return true;
	if (payload.code === 'incomplete') return INCOMPLETE_DETAIL_PATTERN.test(payload.detail);
	return SAFE_DETAIL_PATTERN.test(payload.detail);
}

export const DeviceErrorPayloadSchema = Schema.Struct({
	code: DeviceErrorCodeSchema,
	detail: Schema.optional(DeviceErrorDetailSchema),
	raw: Schema.optional(Schema.String)
}).pipe(
	Schema.filter(hasValidErrorDetail, {
		message: () => 'Invalid error detail for error code'
	})
);

export type DeviceErrorPayload = Schema.Schema.Type<typeof DeviceErrorPayloadSchema>;

function decodeBase64Char(value: string, index: number): number {
	const code = value.charCodeAt(index);
	return code < 128 ? BASE64_LOOKUP[code] : -1;
}

export function encodeSnapshotBase64(bytes: RegisterSnapshot): string {
	if (bytes.length !== REGISTER_COUNT) {
		throw new RangeError(`Expected ${REGISTER_COUNT} register bytes, got ${bytes.length}`);
	}

	let output = '';
	let index = 0;
	for (; index + 2 < REGISTER_COUNT; index += 3) {
		const triple = (bytes[index] << 16) | (bytes[index + 1] << 8) | bytes[index + 2];
		output +=
			BASE64_ALPHABET[(triple >> 18) & 0x3f] +
			BASE64_ALPHABET[(triple >> 12) & 0x3f] +
			BASE64_ALPHABET[(triple >> 6) & 0x3f] +
			BASE64_ALPHABET[triple & 0x3f];
	}

	const last = bytes[index];
	output += BASE64_ALPHABET[(last >> 2) & 0x3f] + BASE64_ALPHABET[(last & 0x03) << 4] + '==';
	return output;
}

export function decodeSnapshotBase64(encoded: string): RegisterSnapshot | null {
	if (encoded.length !== SNAPSHOT_BASE64_LENGTH) return null;
	if (encoded.charCodeAt(SNAPSHOT_BASE64_LENGTH - 2) !== 61) return null;
	if (encoded.charCodeAt(SNAPSHOT_BASE64_LENGTH - 1) !== 61) return null;

	const bytes = new Uint8Array(REGISTER_COUNT);
	let byteOffset = 0;
	for (let charOffset = 0; charOffset < SNAPSHOT_BASE64_LENGTH - 4; charOffset += 4) {
		const a = decodeBase64Char(encoded, charOffset);
		const b = decodeBase64Char(encoded, charOffset + 1);
		const c = decodeBase64Char(encoded, charOffset + 2);
		const d = decodeBase64Char(encoded, charOffset + 3);
		if ((a | b | c | d) < 0) return null;
		bytes[byteOffset] = (a << 2) | (b >> 4);
		bytes[byteOffset + 1] = ((b & 0x0f) << 4) | (c >> 2);
		bytes[byteOffset + 2] = ((c & 0x03) << 6) | d;
		byteOffset += 3;
	}

	const tailA = decodeBase64Char(encoded, SNAPSHOT_BASE64_LENGTH - 4);
	const tailB = decodeBase64Char(encoded, SNAPSHOT_BASE64_LENGTH - 3);
	if ((tailA | tailB) < 0 || (tailB & 0x0f) !== 0) return null;
	bytes[byteOffset] = (tailA << 2) | (tailB >> 4);
	return bytes;
}

const NonNegativeInt = Schema.Int.pipe(Schema.greaterThanOrEqualTo(0));

export const RegisterByteSchema = Schema.Int.pipe(Schema.between(0, REGISTER_COUNT - 1));

export const DeviceWriteRequestSchema = Schema.Struct({
	host: DeviceHostSchema,
	port: Schema.optional(DevicePortSchema),
	slot: DeviceSlotSchema,
	address: RegisterByteSchema,
	value: RegisterByteSchema
});

export type DeviceWriteRequest = Schema.Schema.Type<typeof DeviceWriteRequestSchema>;

export const DeviceWriteResultSchema = Schema.Struct({
	address: RegisterByteSchema,
	requested: RegisterByteSchema,
	reported: RegisterByteSchema,
	seq: NonNegativeInt,
	at: NonNegativeInt,
	raw: Schema.String
});

export type DeviceWriteResult = Schema.Schema.Type<typeof DeviceWriteResultSchema>;

export const DeviceWriteNotificationSchema = Schema.Struct({
	address: RegisterByteSchema,
	requested: RegisterByteSchema,
	reported: RegisterByteSchema,
	at: NonNegativeInt,
	client: Schema.optional(Schema.String)
});

export type DeviceWriteNotification = Schema.Schema.Type<typeof DeviceWriteNotificationSchema>;

export const DeviceWriteBoundSchema = Schema.Int.pipe(
	Schema.between(DEVICE_WRITE_BOUND_MIN_MS, DEVICE_WRITE_BOUND_MAX_MS)
);

/** `writeDeadlineMs` is the server's end-to-end write bound (`deviceWriteBoundMs`); older servers omit it. */
export const DeviceHealthSchema = Schema.Struct({
	ok: Schema.Literal(true),
	writable: Schema.Boolean,
	writeDeadlineMs: Schema.optional(DeviceWriteBoundSchema)
});

export type DeviceHealth = Schema.Schema.Type<typeof DeviceHealthSchema>;

const SnapshotBase64Schema = Schema.String.pipe(
	Schema.filter((value) => decodeSnapshotBase64(value) !== null, {
		message: () => 'Expected canonical base64 encoding of 256 register bytes'
	})
);

export const StreamSnapshotEventSchema = Schema.Struct({
	type: Schema.Literal('snapshot'),
	seq: NonNegativeInt,
	capturedAt: NonNegativeInt,
	data: SnapshotBase64Schema,
	raw: Schema.optional(Schema.String),
	writes: Schema.optional(Schema.Array(DeviceWriteNotificationSchema))
});

export type StreamSnapshotEvent = Schema.Schema.Type<typeof StreamSnapshotEventSchema>;

export const StreamTickEventSchema = Schema.Struct({
	type: Schema.Literal('tick'),
	seq: NonNegativeInt,
	capturedAt: NonNegativeInt
});

export type StreamTickEvent = Schema.Schema.Type<typeof StreamTickEventSchema>;

export const StreamErrorEventSchema = Schema.Struct({
	type: Schema.Literal('error'),
	code: DeviceErrorCodeSchema,
	detail: Schema.optional(DeviceErrorDetailSchema),
	raw: Schema.optional(Schema.String)
}).pipe(
	Schema.filter(hasValidErrorDetail, {
		message: () => 'Invalid error detail for stream error event'
	})
);

export type StreamErrorEvent = Schema.Schema.Type<typeof StreamErrorEventSchema>;

export const StreamEventSchema = Schema.Union(
	StreamSnapshotEventSchema,
	StreamTickEventSchema,
	StreamErrorEventSchema
);

export type StreamEvent = Schema.Schema.Type<typeof StreamEventSchema>;

export class DeviceApiError extends Data.TaggedError('DeviceApiError')<{
	readonly message: string;
	readonly cause?: unknown;
}> {}

const decodeErrorJson = Schema.decodeUnknown(Schema.parseJson(DeviceErrorPayloadSchema));
const decodeStreamJson = Schema.decodeUnknown(Schema.parseJson(StreamEventSchema));
const decodeWriteRequestJson = Schema.decodeUnknown(Schema.parseJson(DeviceWriteRequestSchema));
const decodeWriteResultJson = Schema.decodeUnknown(Schema.parseJson(DeviceWriteResultSchema));
const decodeHealthJson = Schema.decodeUnknown(Schema.parseJson(DeviceHealthSchema));

function mapParseError(cause: ParseResult.ParseError): DeviceApiError {
	return new DeviceApiError({
		message: ParseResult.TreeFormatter.formatErrorSync(cause),
		cause
	});
}

export function decodeDeviceErrorPayload(
	raw: string
): Effect.Effect<DeviceErrorPayload, DeviceApiError> {
	return decodeErrorJson(raw).pipe(Effect.mapError(mapParseError));
}

export function decodeDeviceWriteRequest(
	raw: string
): Effect.Effect<DeviceWriteRequest, DeviceApiError> {
	return decodeWriteRequestJson(raw).pipe(Effect.mapError(mapParseError));
}

export function decodeDeviceWriteResult(
	raw: string
): Effect.Effect<DeviceWriteResult, DeviceApiError> {
	return decodeWriteResultJson(raw).pipe(Effect.mapError(mapParseError));
}

export function decodeDeviceHealth(raw: string): Effect.Effect<DeviceHealth, DeviceApiError> {
	return decodeHealthJson(raw).pipe(Effect.mapError(mapParseError));
}

export function encodeSseEvent(event: StreamEvent): string {
	return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function decodeSseEvent(
	eventName: string,
	data: string
): Effect.Effect<StreamEvent, DeviceApiError> {
	return decodeStreamJson(data).pipe(
		Effect.mapError(mapParseError),
		Effect.flatMap((event) =>
			event.type === eventName
				? Effect.succeed(event)
				: Effect.fail(
						new DeviceApiError({
							message: `SSE event name "${eventName}" does not match payload type "${event.type}"`
						})
					)
		)
	);
}
