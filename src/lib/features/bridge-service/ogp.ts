/// <reference types="bun" />
import { Data, Effect, Either } from 'effect';
import { type BridgeErrorCode } from '../../contracts/bridge-wire';
import { RegisterDumpAssembler } from '../../contracts/register-dump';
import { formatHexByte, type RegisterSnapshot } from '../../contracts/register-values';

export const OGP_SYNC = new Uint8Array([0xba, 0xd2, 0xac, 0xe5]);
export const OGP_HEADER_SIZE = 9;
export const OGP_MAX_PAYLOAD = 8192;
export const OGP_CONTROLLER_ADDR = 0x10;
export const OGP_KIND_ADMISSION_REQ = 0x4a;
export const OGP_KIND_ADMISSION_RES = 0xca;
export const OGP_KIND_COMMAND_REQ = 0x44;
export const OGP_KIND_COMMAND_ACK = 0xc4;
export const OGP_KIND_PRINT = 0x00;

const OGP_COMMAND_TEXT = 'fpgara';
const OGP_MAX_SLOT = 45;
const OGP_MAX_COMMAND_BYTES = 259;
const OGP_MAX_RAW_BYTES = 65_536;
const EMPTY_BYTES = new Uint8Array(0);
const UTF8_ENCODER = new TextEncoder();
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });
const DNS_ERROR_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_NONAME', 'EAI_NODATA', 'EAI_FAIL']);

export class OgpError extends Data.TaggedError('OgpError')<{
	readonly code: BridgeErrorCode;
	readonly message: string;
	readonly detail?: string;
	readonly raw?: string;
	readonly frames?: number;
}> {}

export interface OgpMessage {
	readonly source: number;
	readonly kind: number;
	readonly payload: Uint8Array;
}

export interface OgpSessionConfig {
	readonly host: string;
	readonly port: number;
	readonly slot: number;
	readonly force: boolean;
	readonly timeoutMs: number;
	readonly debug?: boolean;
}

export interface OgpSnapshotResult {
	readonly bytes: RegisterSnapshot;
	readonly raw: string;
}

export interface PendingSnapshotHandle {
	readonly promise: Promise<Either.Either<OgpSnapshotResult, OgpError>>;
	readonly cancel: () => void;
}

function protocolError(message: string): OgpError {
	return new OgpError({ code: 'protocol', message });
}

function hasValidSync(bytes: Uint8Array, offset: number): boolean {
	return (
		bytes[offset] === OGP_SYNC[0] &&
		bytes[offset + 1] === OGP_SYNC[1] &&
		bytes[offset + 2] === OGP_SYNC[2] &&
		bytes[offset + 3] === OGP_SYNC[3]
	);
}

function concatBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
	if (left.length === 0) return right;
	if (right.length === 0) return left;
	const combined = new Uint8Array(left.length + right.length);
	combined.set(left, 0);
	combined.set(right, left.length);
	return combined;
}

export function encodeOgpFrame(
	destination: number,
	kind: number,
	payload: Uint8Array
): Either.Either<Uint8Array, OgpError> {
	if (payload.length > OGP_MAX_PAYLOAD) {
		return Either.left(protocolError('message exceeds the 8192-byte payload limit'));
	}
	const frame = new Uint8Array(OGP_HEADER_SIZE + payload.length);
	frame.set(OGP_SYNC, 0);
	frame[4] = 0;
	frame[5] = destination & 0xff;
	frame[6] = kind & 0xff;
	frame[7] = (payload.length >> 8) & 0xff;
	frame[8] = payload.length & 0xff;
	frame.set(payload, OGP_HEADER_SIZE);
	return Either.right(frame);
}

export function encodeHandshakeFrame(force: boolean): Uint8Array {
	const payload = new Uint8Array([0, 0xff, 0x03, 2, 0, force ? 1 : 0]);
	const encoded = encodeOgpFrame(OGP_CONTROLLER_ADDR, OGP_KIND_ADMISSION_REQ, payload);
	return Either.getOrThrow(encoded);
}

export function encodeCommandFrame(
	slot: number,
	command: string
): Either.Either<Uint8Array, OgpError> {
	if (!Number.isInteger(slot) || slot < 0 || slot > OGP_MAX_SLOT) {
		return Either.left(protocolError('slot must be between 0 and 45'));
	}
	if (command.length === 0 || command.includes('\0')) {
		return Either.left(protocolError('command must be nonempty and contain no NUL bytes'));
	}
	const encodedText = UTF8_ENCODER.encode(command);
	if (encodedText.length > OGP_MAX_COMMAND_BYTES) {
		return Either.left(protocolError('command exceeds the 259-byte text limit'));
	}
	const payload = new Uint8Array(encodedText.length + 1);
	payload.set(encodedText, 0);
	return encodeOgpFrame(OGP_CONTROLLER_ADDR + slot, OGP_KIND_COMMAND_REQ, payload);
}

export function isAdmissionResponse(message: OgpMessage): boolean {
	return (
		message.source === OGP_CONTROLLER_ADDR &&
		message.kind === OGP_KIND_ADMISSION_RES &&
		message.payload.length >= 3 &&
		message.payload[1] === 0xff &&
		message.payload[2] === 0x03
	);
}

function decodeRefusalReason(payload: Uint8Array): string {
	if (payload.length < 10) return 'unspecified reason';
	const code = (payload[8] << 8) | payload[9];
	switch (code) {
		case 0:
			return 'no connection available';
		case 1:
			return 'trusted authentication required';
		case 2:
			return 'password rejected';
		default:
			return 'unspecified reason';
	}
}

export function validateHandshakePayload(
	payload: Uint8Array,
	revokedOnRefusal = false
): Either.Either<void, OgpError> {
	if (payload.length < 6 || payload[3] !== payload.length - 4) {
		return Either.left(protocolError('malformed connection handshake response'));
	}
	const refusalCode: BridgeErrorCode = revokedOnRefusal ? 'revoked' : 'refused';
	if (payload[0] !== 0) {
		return Either.left(
			new OgpError({
				code: refusalCode,
				message: `connection handshake returned code ${payload[0]}`
			})
		);
	}
	if (((payload[4] << 8) | payload[5]) !== 0) {
		return Either.right(undefined);
	}
	return Either.left(
		new OgpError({
			code: refusalCode,
			message: `connection refused: ${decodeRefusalReason(payload)}`
		})
	);
}

export function parseAckPayload(payload: Uint8Array): Either.Either<void, OgpError> {
	if (payload.length !== 1) {
		return Either.left(protocolError('malformed command acknowledgement'));
	}
	if (payload[0] === 0) return Either.right(undefined);
	if (payload[0] === 1) {
		return Either.left(
			new OgpError({ code: 'nack', message: 'device does not support the command interface' })
		);
	}
	return Either.left(
		new OgpError({
			code: 'nack',
			message: `device rejected command request with code ${payload[0]}`
		})
	);
}

export function decodePrintPayload(payload: Uint8Array): Either.Either<string, OgpError> {
	if (payload.length === 0 || payload[payload.length - 1] !== 0) {
		return Either.left(protocolError('printed output is missing its terminating NUL'));
	}
	const body = payload.subarray(0, payload.length - 1);
	if (body.includes(0)) {
		return Either.left(protocolError('printed output contains an embedded NUL'));
	}
	const decoded = Effect.runSync(
		Effect.either(
			Effect.try({
				try: () => UTF8_FATAL_DECODER.decode(body),
				catch: () => protocolError('printed output is not valid UTF-8')
			})
		)
	);
	return decoded;
}

type FrameStep =
	| { readonly kind: 'need_more' }
	| { readonly kind: 'frame'; readonly message: OgpMessage; readonly nextOffset: number }
	| { readonly kind: 'error'; readonly error: OgpError };

function readFrameAt(bytes: Uint8Array, offset: number): FrameStep {
	const available = bytes.length - offset;
	if (available < 4) return { kind: 'need_more' };
	if (!hasValidSync(bytes, offset)) {
		return { kind: 'error', error: protocolError('invalid message synchronization bytes') };
	}
	if (available < OGP_HEADER_SIZE) return { kind: 'need_more' };

	const length = (bytes[offset + 7] << 8) | bytes[offset + 8];
	if (length > OGP_MAX_PAYLOAD) {
		return { kind: 'error', error: protocolError('received payload exceeds 8192 bytes') };
	}
	const frameEnd = offset + OGP_HEADER_SIZE + length;
	if (bytes.length < frameEnd) return { kind: 'need_more' };

	return {
		kind: 'frame',
		message: {
			source: bytes[offset + 4],
			kind: bytes[offset + 6],
			payload: bytes.slice(offset + OGP_HEADER_SIZE, frameEnd)
		},
		nextOffset: frameEnd
	};
}

export class OgpFrameDecoder {
	private buffer: Uint8Array = EMPTY_BYTES;

	push(chunk: Uint8Array): Either.Either<OgpMessage[], OgpError> {
		const combined = concatBytes(this.buffer, chunk);
		const messages: OgpMessage[] = [];
		let offset = 0;

		for (;;) {
			const step = readFrameAt(combined, offset);
			if (step.kind === 'error') {
				this.buffer = EMPTY_BYTES;
				return Either.left(step.error);
			}
			if (step.kind === 'need_more') break;
			messages.push(step.message);
			offset = step.nextOffset;
		}

		this.buffer = offset === combined.length ? EMPTY_BYTES : combined.slice(offset);
		return Either.right(messages);
	}

	reset(): void {
		this.buffer = EMPTY_BYTES;
	}
}

interface TcpConnection {
	socket: Bun.Socket<undefined> | null;
	readonly decoder: OgpFrameDecoder;
	readonly pendingWrites: Uint8Array[];
	handshakeComplete: boolean;
}

interface QueuedSnapshot {
	readonly resolve: (result: Either.Either<OgpSnapshotResult, OgpError>) => void;
	readonly assembler: RegisterDumpAssembler;
	timer: ReturnType<typeof setTimeout> | null;
	acknowledged: boolean;
	completedBytes: RegisterSnapshot | null;
	printFrameCount: number;
	raw: string;
	rawBytes: number;
	settled: boolean;
}

function readErrorCode(error: unknown): string | undefined {
	if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
	const code = (error as { readonly code?: unknown }).code;
	return typeof code === 'string' ? code : undefined;
}

function classifyConnectError(error: unknown): OgpError {
	const code = readErrorCode(error);
	const message = error instanceof Error ? error.message : String(error);
	if ((code !== undefined && DNS_ERROR_CODES.has(code)) || message.includes('getaddrinfo')) {
		return new OgpError({ code: 'dns', message: `host lookup failed: ${message}` });
	}
	if (code === 'ETIMEDOUT') {
		return new OgpError({ code: 'timeout', message: `connection timed out: ${message}` });
	}
	return new OgpError({ code: 'refused', message: `connection failed: ${message}` });
}

function terminateSocket(socket: Bun.Socket<undefined> | null): void {
	if (!socket) return;
	Effect.runSync(Effect.ignore(Effect.try(() => socket.terminate())));
}

function formatIncompleteMessage(assembler: RegisterDumpAssembler, prefix: string): string {
	const received = assembler.receivedRowCount();
	const missing = assembler.missingRows().map((offset) => `0x${formatHexByte(offset)}`);
	return `${prefix} (${received}/16 rows; missing ${missing.join(', ')})`;
}

function withRequestDiagnostics(error: OgpError, request: QueuedSnapshot): OgpError {
	const raw = error.raw ?? (request.raw.length > 0 ? request.raw : undefined);
	const frames = error.frames ?? request.printFrameCount;
	if (raw === error.raw && frames === error.frames) return error;
	return new OgpError({
		code: error.code,
		message: error.message,
		...(error.detail !== undefined ? { detail: error.detail } : {}),
		...(raw !== undefined ? { raw } : {}),
		frames
	});
}

export class OgpSession {
	private readonly config: OgpSessionConfig;
	private readonly commandFrame: Uint8Array;
	private readonly handshakeFrame: Uint8Array;
	private readonly cardSource: number;
	private conn: TcpConnection | null = null;
	private active: QueuedSnapshot | null = null;
	private readonly queue: QueuedSnapshot[] = [];

	constructor(config: OgpSessionConfig) {
		this.config = config;
		this.cardSource = OGP_CONTROLLER_ADDR + config.slot;
		this.handshakeFrame = encodeHandshakeFrame(config.force);
		this.commandFrame = Either.getOrThrow(encodeCommandFrame(config.slot, OGP_COMMAND_TEXT));
	}

	requestSnapshot(): PendingSnapshotHandle {
		let resolveRequest!: (result: Either.Either<OgpSnapshotResult, OgpError>) => void;
		const promise = new Promise<Either.Either<OgpSnapshotResult, OgpError>>((resolve) => {
			resolveRequest = resolve;
		});

		const request: QueuedSnapshot = {
			resolve: resolveRequest,
			assembler: new RegisterDumpAssembler(),
			timer: null,
			acknowledged: false,
			completedBytes: null,
			printFrameCount: 0,
			raw: '',
			rawBytes: 0,
			settled: false
		};

		if (this.active === null) {
			this.startRequest(request);
		} else {
			this.queue.push(request);
		}

		return {
			promise,
			cancel: () => this.cancelRequest(request)
		};
	}

	close(): void {
		const cancelled = new OgpError({ code: 'protocol', message: 'bridge session closed' });
		this.destroyConnection();

		if (this.active) {
			const current = this.active;
			this.active = null;
			this.settleRequest(current, Either.left(cancelled));
		}

		while (this.queue.length > 0) {
			const queued = this.queue.shift();
			if (queued) this.settleRequest(queued, Either.left(cancelled));
		}
	}

	private cancelRequest(request: QueuedSnapshot): void {
		if (request.settled) return;
		const cancelled = new OgpError({ code: 'timeout', message: 'snapshot request cancelled' });

		if (this.active === request) {
			this.active = null;
			this.destroyConnection();
			this.settleRequest(request, Either.left(cancelled));
			queueMicrotask(() => this.pumpQueue());
			return;
		}

		const queueIndex = this.queue.indexOf(request);
		if (queueIndex !== -1) this.queue.splice(queueIndex, 1);
		this.settleRequest(request, Either.left(cancelled));
	}

	private startRequest(request: QueuedSnapshot): void {
		this.active = request;
		this.resetRequestTimer(request);

		if (this.conn !== null && this.conn.handshakeComplete) {
			if (this.writeBytes(this.conn, this.commandFrame)) return;
			this.destroyConnection();
		}

		this.connectAndHandshake();
	}

	private resetRequestTimer(request: QueuedSnapshot): void {
		if (request.timer !== null) clearTimeout(request.timer);
		request.timer = setTimeout(() => {
			this.handleRequestTimeout(request);
		}, this.config.timeoutMs);
	}

	private handleRequestTimeout(request: QueuedSnapshot): void {
		if (this.active !== request || request.settled) return;
		const handshakeDone = this.conn?.handshakeComplete ?? false;
		this.destroyConnection();

		if (!handshakeDone) {
			this.failActive(new OgpError({ code: 'timeout', message: 'connection handshake timed out' }));
			return;
		}
		if (!request.acknowledged) {
			this.failActive(
				new OgpError({ code: 'timeout', message: 'timed out waiting for command acknowledgement' })
			);
			return;
		}
		this.failActive(
			new OgpError({
				code: 'incomplete',
				message: formatIncompleteMessage(request.assembler, 'incomplete register dump'),
				detail: `${request.assembler.receivedRowCount()}/16`
			})
		);
	}

	private connectAndHandshake(): void {
		const conn: TcpConnection = {
			socket: null,
			decoder: new OgpFrameDecoder(),
			pendingWrites: [],
			handshakeComplete: false
		};
		this.conn = conn;

		void Bun.connect({
			hostname: this.config.host,
			port: this.config.port,
			socket: {
				binaryType: 'uint8array',
				open: (socket) => this.handleSocketOpen(conn, socket),
				data: (_socket, data) => this.handleSocketData(conn, data),
				drain: () => this.flushPendingWrites(conn),
				end: () => this.handleSocketClosed(conn),
				close: () => this.handleSocketClosed(conn),
				error: (_socket, error) => this.handleSocketError(conn, error),
				connectError: (_socket, error) => this.handleConnectError(conn, error)
			}
		})
			.then((socket) => {
				if (this.conn !== conn) terminateSocket(socket);
			})
			.catch((error: unknown) => {
				this.handleConnectError(conn, error);
			});
	}

	private handleSocketOpen(conn: TcpConnection, socket: Bun.Socket<undefined>): void {
		if (this.conn !== conn) {
			terminateSocket(socket);
			return;
		}
		conn.socket = socket;
		this.trace(`tcp open ${this.config.host}:${this.config.port} slot=${this.config.slot}`);
		Effect.runSync(Effect.ignore(Effect.try(() => socket.setNoDelay(true))));
		if (!this.writeBytes(conn, this.handshakeFrame)) {
			this.destroyConnection();
			this.failActive(protocolError('connection closed before sending handshake'));
		}
	}

	private handleConnectError(conn: TcpConnection, error: unknown): void {
		if (this.conn !== conn) return;
		const classified = classifyConnectError(error);
		this.trace(
			`tcp connect-error code=${classified.code} message=${JSON.stringify(classified.message)}`
		);
		this.destroyConnection();
		this.failActive(classified);
	}

	private handleSocketError(conn: TcpConnection, error: Error): void {
		if (this.conn !== conn) return;
		const hadHandshake = conn.handshakeComplete;
		this.trace(
			`tcp error handshake=${String(hadHandshake)} message=${JSON.stringify(error.message)}`
		);
		this.destroyConnection();
		if (!this.active) return;
		this.failActive(
			hadHandshake ? protocolError(`network error: ${error.message}`) : classifyConnectError(error)
		);
	}

	private handleSocketClosed(conn: TcpConnection): void {
		if (this.conn !== conn) return;
		const hadHandshake = conn.handshakeComplete;
		this.trace(`tcp close handshake=${String(hadHandshake)}`);
		this.destroyConnection();
		if (!this.active) return;

		if (!hadHandshake) {
			this.failActive(protocolError('connection closed before handshake completed'));
			return;
		}
		if (this.active.acknowledged || this.active.assembler.receivedRowCount() > 0) {
			this.failActive(
				new OgpError({
					code: 'incomplete',
					message: formatIncompleteMessage(
						this.active.assembler,
						'connection closed before register dump completed'
					),
					detail: `${this.active.assembler.receivedRowCount()}/16`
				})
			);
			return;
		}
		this.failActive(protocolError('connection closed before snapshot completed'));
	}

	private handleSocketData(conn: TcpConnection, chunk: Uint8Array): void {
		if (this.conn !== conn) return;
		const decoded = conn.decoder.push(chunk);
		if (Either.isLeft(decoded)) {
			this.destroyConnection();
			this.failActive(decoded.left);
			return;
		}

		for (const message of decoded.right) {
			if (this.conn !== conn) return;
			this.dispatchMessage(conn, message);
		}
	}

	private dispatchMessage(conn: TcpConnection, message: OgpMessage): void {
		this.traceFrame(message);
		if (!conn.handshakeComplete) {
			this.handleHandshakeMessage(conn, message);
			return;
		}
		if (isAdmissionResponse(message)) {
			this.handleRevocationMessage(message);
			return;
		}
		if (this.active && message.source === this.cardSource) {
			this.handleCardMessage(this.active, message);
		}
	}

	private handleHandshakeMessage(conn: TcpConnection, message: OgpMessage): void {
		if (!isAdmissionResponse(message)) return;
		const valid = validateHandshakePayload(message.payload, false);
		if (Either.isLeft(valid)) {
			this.trace(
				`handshake fail code=${valid.left.code} message=${JSON.stringify(valid.left.message)}`
			);
			this.destroyConnection();
			this.failActive(valid.left);
			return;
		}
		conn.handshakeComplete = true;
		this.trace(`handshake ok slot=${this.config.slot} force=${String(this.config.force)}`);
		if (!this.active) return;
		if (!this.writeBytes(conn, this.commandFrame)) {
			this.destroyConnection();
			this.failActive(protocolError('connection closed before sending command'));
		}
	}

	private handleRevocationMessage(message: OgpMessage): void {
		const valid = validateHandshakePayload(message.payload, true);
		if (Either.isRight(valid)) return;
		this.destroyConnection();
		this.failActive(valid.left);
	}

	private handleCardMessage(request: QueuedSnapshot, message: OgpMessage): void {
		if (message.kind === OGP_KIND_COMMAND_ACK) {
			this.handleAckMessage(request, message.payload);
			return;
		}
		if (message.kind === OGP_KIND_PRINT) {
			this.handlePrintMessage(request, message.payload);
		}
	}

	private handleAckMessage(request: QueuedSnapshot, payload: Uint8Array): void {
		const ack = parseAckPayload(payload);
		if (Either.isLeft(ack)) {
			this.destroyConnection();
			this.failActive(ack.left);
			return;
		}
		const firstAck = !request.acknowledged;
		request.acknowledged = true;
		if (request.completedBytes !== null) {
			this.succeedActive({ bytes: request.completedBytes, raw: request.raw });
			return;
		}
		if (firstAck) {
			this.resetRequestTimer(request);
		}
	}

	private handlePrintMessage(request: QueuedSnapshot, payload: Uint8Array): void {
		const text = decodePrintPayload(payload);
		if (Either.isLeft(text)) {
			this.destroyConnection();
			this.failActive(text.left);
			return;
		}
		const hasNewline = text.right.endsWith('\n');
		const normalized = hasNewline ? text.right : `${text.right}\n`;
		const chunkBytes = Math.max(0, payload.length - 1) + (hasNewline ? 0 : 1);
		if (request.rawBytes + chunkBytes > OGP_MAX_RAW_BYTES) {
			this.destroyConnection();
			this.failActive(protocolError('printed output exceeds 65536-byte limit'));
			return;
		}
		request.printFrameCount += 1;
		request.rawBytes += chunkBytes;
		request.raw += normalized;
		const snapshots = request.assembler.push(normalized);
		if (snapshots.length > 0) {
			request.completedBytes = snapshots[snapshots.length - 1];
		}
		if (request.acknowledged && request.completedBytes !== null) {
			this.succeedActive({ bytes: request.completedBytes, raw: request.raw });
		}
	}

	private writeBytes(conn: TcpConnection, bytes: Uint8Array): boolean {
		if (!conn.socket) return false;
		if (conn.pendingWrites.length > 0) {
			conn.pendingWrites.push(bytes);
			return true;
		}
		const written = conn.socket.write(bytes);
		if (written < 0) return false;
		if (written < bytes.length) conn.pendingWrites.push(bytes.subarray(written));
		conn.socket.flush();
		return true;
	}

	private flushPendingWrites(conn: TcpConnection): void {
		if (this.conn !== conn || !conn.socket) return;
		while (conn.pendingWrites.length > 0) {
			const next = conn.pendingWrites[0];
			const written = conn.socket.write(next);
			if (written < 0) {
				this.handleSocketClosed(conn);
				return;
			}
			if (written < next.length) {
				conn.pendingWrites[0] = next.subarray(written);
				return;
			}
			conn.pendingWrites.shift();
		}
		conn.socket.flush();
	}

	private destroyConnection(): void {
		const conn = this.conn;
		this.conn = null;
		if (!conn) return;
		const socket = conn.socket;
		conn.socket = null;
		terminateSocket(socket);
	}

	private settleRequest(
		request: QueuedSnapshot,
		result: Either.Either<OgpSnapshotResult, OgpError>
	): void {
		if (request.settled) return;
		request.settled = true;
		if (request.timer !== null) {
			clearTimeout(request.timer);
			request.timer = null;
		}
		request.resolve(result);
	}

	private succeedActive(result: OgpSnapshotResult): void {
		const request = this.active;
		if (!request) return;
		this.active = null;
		this.trace(`snapshot ok frames=${request.printFrameCount} bytes=${result.raw.length}`);
		this.settleRequest(request, Either.right(result));
		queueMicrotask(() => this.pumpQueue());
	}

	private failActive(error: OgpError): void {
		const request = this.active;
		if (!request) return;
		this.active = null;
		const diagnosed = withRequestDiagnostics(error, request);
		const detail = diagnosed.detail ? ` detail=${diagnosed.detail}` : '';
		this.trace(
			`snapshot error code=${diagnosed.code}${detail} frames=${diagnosed.frames ?? 0} message=${JSON.stringify(diagnosed.message)}`
		);
		this.settleRequest(request, Either.left(diagnosed));
		queueMicrotask(() => this.pumpQueue());
	}

	private trace(event: string): void {
		if (!this.config.debug) return;
		console.error(`[bridge:debug] ${event}`);
	}

	private traceFrame(message: OgpMessage): void {
		if (!this.config.debug) return;
		const base = `frame src=0x${formatHexByte(message.source)} kind=0x${formatHexByte(message.kind)} len=${message.payload.length}`;
		if (message.kind !== OGP_KIND_PRINT) {
			this.trace(base);
			return;
		}
		const decoded = decodePrintPayload(message.payload);
		const detail = Either.isRight(decoded)
			? ` text=${JSON.stringify(decoded.right)}`
			: ` invalid=${JSON.stringify(decoded.left.message)}`;
		this.trace(`${base}${detail}`);
	}

	private pumpQueue(): void {
		if (this.active !== null) return;
		const next = this.queue.shift();
		if (next) this.startRequest(next);
	}
}
