/// <reference types="bun" />
import { Data, Effect, Either } from 'effect';
import { type DeviceErrorCode } from '../../contracts/device-api';
import { RegisterDumpAssembler } from '../../contracts/register-dump';
import {
	REGISTER_COUNT,
	formatHexByte,
	type RegisterSnapshot
} from '../../contracts/register-values';

export const OGP_SYNC = new Uint8Array([0xba, 0xd2, 0xac, 0xe5]);
export const OGP_HEADER_SIZE = 9;
export const OGP_MAX_PAYLOAD = 8192;
export const OGP_CONTROLLER_ADDR = 0x10;
export const OGP_KIND_ADMISSION_REQ = 0x4a;
export const OGP_KIND_ADMISSION_RES = 0xca;
export const OGP_KIND_COMMAND_REQ = 0x44;
export const OGP_KIND_COMMAND_ACK = 0xc4;
export const OGP_KIND_PRINT = 0x00;
export const OGP_MAX_RAW_BYTES = 65_536;
export const REG_READ_CONCURRENCY_MIN = 1;
export const REG_READ_CONCURRENCY_MAX = 32;

const OGP_DUMP_COMMAND = 'fpgara';
const OGP_UNSUPPORTED_FPGARA_TEXT = 'Unrecognized input: fpgara';
const OGP_MAX_SLOT = 45;
const OGP_MAX_COMMAND_BYTES = 259;
const REG_ADDRESS_MAX = 0xff_ff_ff;
const UNSUPPORTED_ACK_DRAIN_MS = 50;
const REG_READ_PRINT_RE = /^\s*Register\s+0x([0-9a-fA-F]+)\s+=\s+0x([0-9a-fA-F]+)\s*$/;
const REG_READ_PREFIX_RE = /^Register(?:\s|$)/;
const EMPTY_BYTES = new Uint8Array(0);
const UTF8_ENCODER = new TextEncoder();
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });
const UNREACHABLE_ERROR_CODES = new Set([
	'ENOTFOUND',
	'EAI_AGAIN',
	'EAI_NONAME',
	'EAI_NODATA',
	'EAI_FAIL',
	'EHOSTUNREACH',
	'ENETUNREACH'
]);

export class OgpError extends Data.TaggedError('OgpError')<{
	readonly code: DeviceErrorCode;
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

export interface OgpTargetClientConfig {
	readonly host: string;
	readonly port: number;
	readonly slot: number;
	readonly force: boolean;
	readonly timeoutMs: number;
	readonly regReadConcurrency?: number;
	readonly debug?: boolean;
}

export interface OgpCaptureOptions {
	readonly includeRaw?: boolean;
}

export interface OgpSnapshotResult {
	readonly bytes: RegisterSnapshot;
	readonly raw: string;
}

export interface OgpWriteResult {
	readonly address: number;
	readonly requested: number;
	readonly reported: number;
	readonly at: number;
	readonly raw: string;
}

export interface ParsedRegReadPrint {
	readonly address: number;
	readonly value: number;
}

function protocolError(message: string, detail?: string): OgpError {
	return new OgpError({
		code: 'protocol',
		message,
		...(detail !== undefined ? { detail } : {})
	});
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
	return Either.getOrThrow(encodeOgpFrame(OGP_CONTROLLER_ADDR, OGP_KIND_ADMISSION_REQ, payload));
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

export function encodeRegReadCommand(address: number): string {
	if (!Number.isInteger(address) || address < 0 || address > REG_ADDRESS_MAX) {
		throw new RangeError(`Register address must be an integer in 0..0xffffff, got ${address}`);
	}
	return `fpgarr 0x${address.toString(16)}`;
}

export function encodeRegWriteCommand(address: number, value: number): string {
	if (!Number.isInteger(address) || address < 0 || address > REG_ADDRESS_MAX) {
		throw new RangeError(`Register address must be an integer in 0..0xffffff, got ${address}`);
	}
	if (!Number.isInteger(value) || value < 0 || value > 0xff) {
		throw new RangeError(`Register value must be an integer in 0..0xff, got ${value}`);
	}
	return `fpgarw 0x${address.toString(16)} 0x${value.toString(16)}`;
}

export function parseRegReadPrint(text: string): ParsedRegReadPrint | null {
	const match = REG_READ_PRINT_RE.exec(text);
	if (!match) return null;

	const addrHex = match[1].replace(/^0+(?=[0-9a-fA-F])/, '');
	const valHex = match[2].replace(/^0+(?=[0-9a-fA-F])/, '');
	if (addrHex.length > 6 || valHex.length > 2) return null;

	return {
		address: Number.parseInt(addrHex, 16),
		value: Number.parseInt(valHex, 16)
	};
}

export function isUnsupportedFpgaraPrint(text: string): boolean {
	return text.trim() === OGP_UNSUPPORTED_FPGARA_TEXT;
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
	const refusalCode: DeviceErrorCode = revokedOnRefusal ? 'revoked' : 'refused';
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
			new OgpError({
				code: 'unsupported',
				message: 'device does not support the command interface'
			})
		);
	}
	return Either.left(
		protocolError(`device rejected command request with code ${payload[0]}`, `ack-${payload[0]}`)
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
	return Effect.runSync(
		Effect.either(
			Effect.try({
				try: () => UTF8_FATAL_DECODER.decode(body),
				catch: () => protocolError('printed output is not valid UTF-8')
			})
		)
	);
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

	hasPendingBytes(): boolean {
		return this.buffer.length > 0;
	}

	reset(): void {
		this.buffer = EMPTY_BYTES;
	}
}

type AcquisitionStrategy = 'unknown' | 'fpgara' | 'reg-read';

interface TcpConnection {
	readonly generation: number;
	socket: Bun.Socket<undefined> | null;
	readonly decoder: OgpFrameDecoder;
	readonly pendingWrites: Uint8Array[];
	handshakeComplete: boolean;
	strategy: AcquisitionStrategy;
}

interface DumpMode {
	readonly kind: 'dump';
	readonly assembler: RegisterDumpAssembler;
	acknowledged: boolean;
	sawValidDumpRow: boolean;
	completedBytes: RegisterSnapshot | null;
	printFrameCount: number;
	raw: string;
	rawBytes: number;
}

interface DrainingAckMode {
	readonly kind: 'draining-ack';
	readonly assembler: RegisterDumpAssembler;
}

interface ReconnectingRegReadMode {
	readonly kind: 'reconnecting-reg-read';
}

interface RegReadMode {
	readonly kind: 'reg-read';
	readonly bytes: Uint8Array;
	readonly inFlightPrints: Set<number>;
	readonly rawLines: string[] | null;
	nextToSend: number;
	outstandingAcks: number;
	printFrameCount: number;
}

interface WriteMode {
	readonly kind: 'write';
	readonly address: number;
	readonly value: number;
	readonly commandText: string;
	readonly commandFrame: Uint8Array;
	acknowledged: boolean;
	reported: number | null;
	lastOutput: string | null;
	raw: string;
	rawBytes: number;
	sentOnWire: boolean;
}

type SnapshotMode = DumpMode | DrainingAckMode | ReconnectingRegReadMode | RegReadMode;

interface ActiveOp {
	readonly resolve: (result: Either.Either<OgpSnapshotResult, OgpError>) => void;
	readonly includeRaw: boolean;
	mode: SnapshotMode;
	deferred: boolean;
	retriedWarmWrite: boolean;
	timer: ReturnType<typeof setTimeout> | null;
	settled: boolean;
}

interface ActiveWriteOp {
	readonly resolve: (result: Either.Either<OgpWriteResult, OgpError>) => void;
	readonly mode: WriteMode;
	timer: ReturnType<typeof setTimeout> | null;
	settled: boolean;
}

function createDumpMode(): DumpMode {
	return {
		kind: 'dump',
		assembler: new RegisterDumpAssembler(),
		acknowledged: false,
		sawValidDumpRow: false,
		completedBytes: null,
		printFrameCount: 0,
		raw: '',
		rawBytes: 0
	};
}

function createRegReadMode(includeRaw: boolean): RegReadMode {
	return {
		kind: 'reg-read',
		bytes: new Uint8Array(REGISTER_COUNT),
		inFlightPrints: new Set<number>(),
		rawLines: includeRaw ? Array.from({ length: REGISTER_COUNT }, () => '') : null,
		nextToSend: 0,
		outstandingAcks: 0,
		printFrameCount: 0
	};
}

function createWriteMode(
	address: number,
	value: number,
	commandText: string,
	commandFrame: Uint8Array
): WriteMode {
	const header = `${commandText}\n`;
	return {
		kind: 'write',
		address,
		value,
		commandText,
		commandFrame,
		acknowledged: false,
		reported: null,
		lastOutput: null,
		raw: header,
		rawBytes: UTF8_ENCODER.encode(header).byteLength,
		sentOnWire: false
	};
}

function readErrorCode(error: unknown): string | undefined {
	if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
	const code = (error as { readonly code?: unknown }).code;
	return typeof code === 'string' ? code : undefined;
}

function classifyConnectError(error: unknown): OgpError {
	const code = readErrorCode(error);
	const message = error instanceof Error ? error.message : String(error);
	if (code === 'ETIMEDOUT') {
		return new OgpError({ code: 'timeout', message: `connection timed out: ${message}` });
	}
	if (code === 'ECONNREFUSED') {
		return new OgpError({ code: 'refused', message: `connection refused: ${message}` });
	}
	if (
		(code !== undefined && UNREACHABLE_ERROR_CODES.has(code)) ||
		message.includes('getaddrinfo')
	) {
		return new OgpError({ code: 'unreachable', message: `host unreachable: ${message}` });
	}
	return new OgpError({ code: 'unreachable', message: `connection failed: ${message}` });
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

function withOpDiagnostics(error: OgpError, op: ActiveOp): OgpError {
	if (op.mode.kind !== 'dump') return error;
	const raw = error.raw ?? (op.mode.raw.length > 0 ? op.mode.raw : undefined);
	const frames = error.frames ?? op.mode.printFrameCount;
	if (raw === error.raw && frames === error.frames) return error;
	return new OgpError({
		code: error.code,
		message: error.message,
		...(error.detail !== undefined ? { detail: error.detail } : {}),
		...(raw !== undefined ? { raw } : {}),
		frames
	});
}

function withWriteDiagnostics(error: OgpError, op: ActiveWriteOp): OgpError {
	const raw = error.raw ?? (op.mode.raw.length > 0 ? op.mode.raw : undefined);
	if (raw === error.raw) return error;
	return new OgpError({
		code: error.code,
		message: error.message,
		...(error.detail !== undefined ? { detail: error.detail } : {}),
		...(raw !== undefined ? { raw } : {})
	});
}

function isRegReadAtBatchBoundary(op: ActiveOp): boolean {
	return (
		!op.deferred &&
		op.mode.kind === 'reg-read' &&
		op.mode.inFlightPrints.size === 0 &&
		op.mode.outstandingAcks === 0
	);
}

function clampConcurrency(value: number | undefined): number {
	const raw = value ?? REG_READ_CONCURRENCY_MIN;
	if (!Number.isFinite(raw)) return REG_READ_CONCURRENCY_MIN;
	return Math.min(REG_READ_CONCURRENCY_MAX, Math.max(REG_READ_CONCURRENCY_MIN, Math.trunc(raw)));
}

export class OgpTargetClient {
	private readonly config: OgpTargetClientConfig;
	private readonly regReadConcurrency: number;
	private readonly cardSource: number;
	private readonly handshakeFrame: Uint8Array;
	private readonly dumpCommandFrame: Uint8Array;
	private regReadFrames: readonly Uint8Array[] | null = null;
	private conn: TcpConnection | null = null;
	private generation = 0;
	private activeOp: ActiveOp | null = null;
	private activeWrite: ActiveWriteOp | null = null;
	private readonly writeQueue: ActiveWriteOp[] = [];
	private inDataLoop = false;

	constructor(config: OgpTargetClientConfig) {
		this.config = config;
		this.regReadConcurrency = clampConcurrency(config.regReadConcurrency);
		this.cardSource = OGP_CONTROLLER_ADDR + config.slot;
		this.handshakeFrame = encodeHandshakeFrame(config.force);
		this.dumpCommandFrame = Either.getOrThrow(encodeCommandFrame(config.slot, OGP_DUMP_COMMAND));
	}

	isConnected(): boolean {
		return this.conn !== null && this.conn.handshakeComplete;
	}

	writeRegister(address: number, value: number): Promise<Either.Either<OgpWriteResult, OgpError>> {
		if (
			!Number.isInteger(address) ||
			address < 0 ||
			address >= REGISTER_COUNT ||
			!Number.isInteger(value) ||
			value < 0 ||
			value > 0xff
		) {
			return Promise.resolve(
				Either.left(
					new OgpError({
						code: 'invalid-target',
						message: `invalid register write address=${String(address)} value=${String(value)}`
					})
				)
			);
		}

		let resolveWrite!: (result: Either.Either<OgpWriteResult, OgpError>) => void;
		const promise = new Promise<Either.Either<OgpWriteResult, OgpError>>((resolve) => {
			resolveWrite = resolve;
		});

		const commandText = encodeRegWriteCommand(address, value);
		const commandFrame = Either.getOrThrow(encodeCommandFrame(this.config.slot, commandText));
		const writeOp: ActiveWriteOp = {
			resolve: resolveWrite,
			mode: createWriteMode(address, value, commandText, commandFrame),
			timer: null,
			settled: false
		};
		this.writeQueue.push(writeOp);
		this.scheduleNextPendingWork();
		return promise;
	}

	captureSnapshot(
		options: OgpCaptureOptions = {}
	): Promise<Either.Either<OgpSnapshotResult, OgpError>> {
		if (this.activeOp !== null) {
			return Promise.resolve(
				Either.left(
					new OgpError({ code: 'server-error', message: 'acquisition already in progress' })
				)
			);
		}

		let resolveOp!: (result: Either.Either<OgpSnapshotResult, OgpError>) => void;
		const promise = new Promise<Either.Either<OgpSnapshotResult, OgpError>>((resolve) => {
			resolveOp = resolve;
		});

		const includeRaw = options.includeRaw ?? false;
		const hasPendingWrites = this.activeWrite !== null || this.writeQueue.length > 0;
		const useCachedRegRead =
			this.conn !== null && this.conn.handshakeComplete && this.conn.strategy === 'reg-read';

		const op: ActiveOp = {
			resolve: resolveOp,
			includeRaw,
			mode: useCachedRegRead ? createRegReadMode(includeRaw) : createDumpMode(),
			deferred: hasPendingWrites,
			retriedWarmWrite: false,
			timer: null,
			settled: false
		};
		this.activeOp = op;

		if (hasPendingWrites) return promise;

		this.beginSnapshotOp(op);
		return promise;
	}

	close(): void {
		this.destroyConnection();
		const closedError = protocolError('target client closed');
		if (this.activeWrite !== null) {
			const currentWrite = this.activeWrite;
			this.activeWrite = null;
			this.settleWriteOp(currentWrite, Either.left(closedError));
		}
		while (this.writeQueue.length > 0) {
			const queued = this.writeQueue.shift();
			if (queued) this.settleWriteOp(queued, Either.left(closedError));
		}
		if (!this.activeOp) return;
		const current = this.activeOp;
		this.activeOp = null;
		this.settleOp(current, Either.left(closedError));
	}

	private beginSnapshotOp(op: ActiveOp): void {
		op.deferred = false;
		if (this.conn !== null && this.conn.handshakeComplete) {
			if (op.mode.kind === 'reconnecting-reg-read') {
				this.conn.strategy = 'reg-read';
				op.mode = createRegReadMode(op.includeRaw);
			} else {
				op.mode =
					this.conn.strategy === 'reg-read' ? createRegReadMode(op.includeRaw) : createDumpMode();
			}
			this.resetOpTimer(op, this.config.timeoutMs);
			this.startOperationOnConnection(this.conn, op);
			return;
		}
		if (op.mode.kind !== 'reconnecting-reg-read') {
			op.mode = createDumpMode();
		}
		this.resetOpTimer(op, this.config.timeoutMs);
		this.connectAndHandshake();
	}

	private deferPausedSnapshotForReconnect(): void {
		if (this.activeOp === null || this.activeOp.deferred) return;
		this.pauseSnapshotOp(this.activeOp);
		this.activeOp.mode =
			this.activeOp.mode.kind === 'reg-read' ? { kind: 'reconnecting-reg-read' } : createDumpMode();
		this.activeOp.deferred = true;
	}

	private pauseSnapshotOp(op: ActiveOp): void {
		if (op.timer === null) return;
		clearTimeout(op.timer);
		op.timer = null;
	}

	private scheduleNextPendingWork(): void {
		if (this.inDataLoop || this.activeWrite !== null) return;
		if (this.writeQueue.length > 0) {
			this.tryStartQueuedWrite();
			return;
		}
		if (this.activeOp === null) return;
		if (this.activeOp.deferred) {
			this.beginSnapshotOp(this.activeOp);
			return;
		}
		if (
			this.conn !== null &&
			this.conn.handshakeComplete &&
			isRegReadAtBatchBoundary(this.activeOp)
		) {
			this.resumeRegReadSweep(this.conn, this.activeOp);
		}
	}

	private tryStartQueuedWrite(): void {
		if (this.activeOp !== null && !this.activeOp.deferred) {
			if (!isRegReadAtBatchBoundary(this.activeOp)) return;
			this.pauseSnapshotOp(this.activeOp);
		}
		const writeOp = this.writeQueue.shift();
		if (!writeOp) return;
		this.activeWrite = writeOp;

		if (this.conn !== null && this.conn.handshakeComplete) {
			this.startWriteOnWarmConnection(this.conn, writeOp);
			return;
		}

		this.resetWriteTimer(writeOp, this.config.timeoutMs);
		if (this.conn === null) {
			this.connectAndHandshake();
		}
	}

	private startWriteOnWarmConnection(conn: TcpConnection, writeOp: ActiveWriteOp): void {
		if (!conn.decoder.hasPendingBytes()) {
			this.sendWriteOnConnection(conn, writeOp);
			return;
		}
		this.destroyConnection();
		this.deferPausedSnapshotForReconnect();
		this.resetWriteTimer(writeOp, this.config.timeoutMs);
		this.connectAndHandshake();
	}

	private sendWriteOnConnection(conn: TcpConnection, writeOp: ActiveWriteOp): void {
		writeOp.mode.sentOnWire = true;
		this.resetWriteTimer(writeOp, this.config.timeoutMs);
		if (this.writeBytes(conn, writeOp.mode.commandFrame)) return;
		this.destroyConnection();
		this.failActiveWrite(protocolError('connection closed before sending write command'));
	}

	private resumeRegReadSweep(conn: TcpConnection, op: ActiveOp): void {
		if (op.mode.kind !== 'reg-read') return;
		if (conn.decoder.hasPendingBytes()) {
			if (op.mode.nextToSend === 0) {
				this.reconnectForRegRead(op);
				return;
			}
			this.destroyConnection();
			this.failActive(protocolError('trailing partial OGP frame during register read'));
			return;
		}
		this.pumpRegReadBatch(conn, op, op.mode);
	}

	private getRegReadFrames(): readonly Uint8Array[] {
		if (this.regReadFrames !== null) return this.regReadFrames;
		const frames: Uint8Array[] = Array.from({ length: REGISTER_COUNT }, (_, addr) =>
			Either.getOrThrow(encodeCommandFrame(this.config.slot, encodeRegReadCommand(addr)))
		);
		this.regReadFrames = frames;
		return frames;
	}

	private startOperationOnConnection(conn: TcpConnection, op: ActiveOp): void {
		if (op.mode.kind === 'reconnecting-reg-read') {
			conn.strategy = 'reg-read';
			op.mode = createRegReadMode(op.includeRaw);
		}
		if (op.mode.kind === 'reg-read') {
			this.pumpRegReadBatch(conn, op, op.mode);
			return;
		}
		if (this.writeBytes(conn, this.dumpCommandFrame)) return;
		if (!op.retriedWarmWrite) {
			op.retriedWarmWrite = true;
			this.destroyConnection();
			this.connectAndHandshake();
			return;
		}
		this.destroyConnection();
		this.failActive(protocolError('connection closed before sending dump command'));
	}

	private reconnectForRegRead(op: ActiveOp): void {
		this.destroyConnection();
		op.mode = { kind: 'reconnecting-reg-read' };
		this.resetOpTimer(op, this.config.timeoutMs);
		this.connectAndHandshake();
	}

	private resetOpTimer(op: ActiveOp, delayMs: number): void {
		if (op.timer !== null) clearTimeout(op.timer);
		op.timer = setTimeout(() => {
			this.handleOpTimeout(op);
		}, delayMs);
	}

	private resetWriteTimer(writeOp: ActiveWriteOp, delayMs: number): void {
		if (writeOp.timer !== null) clearTimeout(writeOp.timer);
		writeOp.timer = setTimeout(() => {
			this.handleWriteTimeout(writeOp);
		}, delayMs);
	}

	private handleWriteTimeout(writeOp: ActiveWriteOp): void {
		if (this.activeWrite !== writeOp || writeOp.settled) return;
		const sent = writeOp.mode.sentOnWire;
		this.destroyConnection();

		if (!sent) {
			this.failActiveWrite(
				new OgpError({ code: 'timeout', message: 'connection handshake timed out' })
			);
			return;
		}
		if (!writeOp.mode.acknowledged) {
			this.failActiveWrite(
				new OgpError({ code: 'timeout', message: 'timed out waiting for command acknowledgement' })
			);
			return;
		}
		const base = `timed out waiting for register 0x${writeOp.mode.address.toString(16)}`;
		const suffix =
			writeOp.mode.lastOutput !== null
				? `; last device output: ${JSON.stringify(writeOp.mode.lastOutput)}`
				: '';
		this.failActiveWrite(new OgpError({ code: 'timeout', message: `${base}${suffix}` }));
	}

	private handleOpTimeout(op: ActiveOp): void {
		if (this.activeOp !== op || op.settled) return;

		if (op.mode.kind === 'draining-ack') {
			this.trace('unsupported fpgara ACK drain elapsed; reconnecting for reg-read');
			this.reconnectForRegRead(op);
			return;
		}

		const handshakeDone = this.conn?.handshakeComplete ?? false;
		this.destroyConnection();

		if (!handshakeDone) {
			this.failActive(new OgpError({ code: 'timeout', message: 'connection handshake timed out' }));
			return;
		}
		if (op.mode.kind === 'dump' && op.mode.acknowledged) {
			this.failActive(
				new OgpError({
					code: 'incomplete',
					message: formatIncompleteMessage(op.mode.assembler, 'incomplete register dump'),
					detail: `${op.mode.assembler.receivedRowCount()}/16`
				})
			);
			return;
		}
		this.failActive(
			new OgpError({ code: 'timeout', message: 'timed out waiting for device response' })
		);
	}

	private connectAndHandshake(): void {
		this.generation += 1;
		const conn: TcpConnection = {
			generation: this.generation,
			socket: null,
			decoder: new OgpFrameDecoder(),
			pendingWrites: [],
			handshakeComplete: false,
			strategy: 'unknown'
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
		}).then(
			(socket) => {
				if (this.conn !== conn) terminateSocket(socket);
			},
			(error: unknown) => {
				this.handleConnectError(conn, error);
			}
		);
	}

	private handleSocketOpen(conn: TcpConnection, socket: Bun.Socket<undefined>): void {
		if (this.conn !== conn) {
			terminateSocket(socket);
			return;
		}
		conn.socket = socket;
		this.trace(
			`tcp open gen=${conn.generation} ${this.config.host}:${this.config.port} slot=${this.config.slot}`
		);
		Effect.runSync(Effect.ignore(Effect.try(() => socket.setNoDelay(true))));
		if (!this.writeBytes(conn, this.handshakeFrame)) {
			this.destroyConnection();
			this.failCurrentConnectionOps(protocolError('connection closed before sending handshake'));
		}
	}

	private handleConnectError(conn: TcpConnection, error: unknown): void {
		if (this.conn !== conn) return;
		const classified = classifyConnectError(error);
		this.trace(
			`tcp connect-error gen=${conn.generation} code=${classified.code} message=${JSON.stringify(classified.message)}`
		);
		this.destroyConnection();
		this.failCurrentConnectionOps(classified);
	}

	private handleSocketError(conn: TcpConnection, error: Error): void {
		if (this.conn !== conn) return;
		const hadHandshake = conn.handshakeComplete;
		this.trace(
			`tcp error gen=${conn.generation} handshake=${String(hadHandshake)} message=${JSON.stringify(error.message)}`
		);
		this.destroyConnection();
		if (this.activeWrite !== null) {
			this.failActiveWrite(
				hadHandshake
					? protocolError(`network error: ${error.message}`)
					: classifyConnectError(error)
			);
			return;
		}
		if (!this.activeOp || this.activeOp.deferred) {
			this.scheduleNextPendingWork();
			return;
		}
		if (hadHandshake && this.activeOp.mode.kind === 'draining-ack') {
			this.trace('socket error during unsupported fpgara ACK drain; reconnecting for reg-read');
			this.reconnectForRegRead(this.activeOp);
			return;
		}
		this.failActive(
			hadHandshake ? protocolError(`network error: ${error.message}`) : classifyConnectError(error)
		);
	}

	private handleSocketClosed(conn: TcpConnection): void {
		if (this.conn !== conn) return;
		const hadHandshake = conn.handshakeComplete;
		this.trace(`tcp close gen=${conn.generation} handshake=${String(hadHandshake)}`);
		this.destroyConnection();
		if (this.activeWrite !== null) {
			this.failActiveWrite(
				protocolError(
					hadHandshake
						? 'connection closed before write completed'
						: 'connection closed before handshake completed'
				)
			);
			return;
		}
		if (!this.activeOp || this.activeOp.deferred) {
			this.scheduleNextPendingWork();
			return;
		}

		if (!hadHandshake) {
			this.failActive(protocolError('connection closed before handshake completed'));
			return;
		}
		if (this.activeOp.mode.kind === 'draining-ack') {
			this.trace('socket closed during unsupported fpgara ACK drain; reconnecting for reg-read');
			this.reconnectForRegRead(this.activeOp);
			return;
		}
		if (
			this.activeOp.mode.kind === 'dump' &&
			(this.activeOp.mode.acknowledged || this.activeOp.mode.assembler.receivedRowCount() > 0)
		) {
			const assembler = this.activeOp.mode.assembler;
			this.failActive(
				new OgpError({
					code: 'incomplete',
					message: formatIncompleteMessage(
						assembler,
						'connection closed before register dump completed'
					),
					detail: `${assembler.receivedRowCount()}/16`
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
			this.failCurrentConnectionOps(decoded.left);
			return;
		}

		this.inDataLoop = true;
		for (const message of decoded.right) {
			if (this.conn !== conn) break;
			if (this.dispatchMessage(conn, message)) break;
		}
		this.inDataLoop = false;

		this.scheduleNextPendingWork();
	}

	private dispatchMessage(conn: TcpConnection, message: OgpMessage): boolean {
		this.traceFrame(message);
		if (!conn.handshakeComplete) {
			return this.handleHandshakeMessage(conn, message);
		}
		if (isAdmissionResponse(message)) {
			return this.handleRevocationMessage(message);
		}
		if (message.source !== this.cardSource) return false;
		if (this.activeWrite !== null) {
			return this.handleWriteCardMessage(this.activeWrite, message);
		}
		if (this.activeOp !== null && !this.activeOp.deferred) {
			return this.handleCardMessage(conn, this.activeOp, message);
		}
		return false;
	}

	private handleHandshakeMessage(conn: TcpConnection, message: OgpMessage): boolean {
		if (!isAdmissionResponse(message)) return false;
		const valid = validateHandshakePayload(message.payload, false);
		if (Either.isLeft(valid)) {
			this.trace(
				`handshake fail gen=${conn.generation} code=${valid.left.code} message=${JSON.stringify(valid.left.message)}`
			);
			this.destroyConnection();
			this.failCurrentConnectionOps(valid.left);
			return true;
		}
		conn.handshakeComplete = true;
		this.trace(
			`handshake ok gen=${conn.generation} slot=${this.config.slot} force=${String(this.config.force)}`
		);
		if (this.activeWrite !== null) {
			this.sendWriteOnConnection(conn, this.activeWrite);
			return true;
		}
		if (!this.activeOp || this.activeOp.deferred) return false;
		this.startOperationOnConnection(conn, this.activeOp);
		return true;
	}

	private handleRevocationMessage(message: OgpMessage): boolean {
		const valid = validateHandshakePayload(message.payload, true);
		if (Either.isRight(valid)) return false;
		this.destroyConnection();
		this.failCurrentConnectionOps(valid.left);
		return true;
	}

	private handleWriteCardMessage(writeOp: ActiveWriteOp, message: OgpMessage): boolean {
		if (message.kind === OGP_KIND_COMMAND_ACK) {
			return this.handleWriteAck(writeOp, message.payload);
		}
		if (message.kind === OGP_KIND_PRINT) {
			return this.handleWritePrint(writeOp, message.payload);
		}
		return false;
	}

	private handleWriteAck(writeOp: ActiveWriteOp, payload: Uint8Array): boolean {
		const ack = parseAckPayload(payload);
		if (Either.isLeft(ack)) {
			const validNak = payload.length === 1 && payload[0] !== 0;
			if (!validNak) {
				this.destroyConnection();
			}
			this.failActiveWrite(ack.left);
			return !validNak;
		}
		writeOp.mode.acknowledged = true;
		if (writeOp.mode.reported !== null) {
			this.succeedActiveWrite(writeOp);
		}
		return false;
	}

	private handleWritePrint(writeOp: ActiveWriteOp, payload: Uint8Array): boolean {
		const decoded = decodePrintPayload(payload);
		if (Either.isLeft(decoded)) {
			this.destroyConnection();
			this.failActiveWrite(decoded.left);
			return true;
		}

		const hasNewline = decoded.right.endsWith('\n');
		const normalized = hasNewline ? decoded.right : `${decoded.right}\n`;
		const chunkBytes = Math.max(0, payload.length - 1) + (hasNewline ? 0 : 1);
		if (writeOp.mode.rawBytes + chunkBytes > OGP_MAX_RAW_BYTES) {
			this.destroyConnection();
			this.failActiveWrite(protocolError('printed output exceeds 65536-byte limit'));
			return true;
		}
		writeOp.mode.rawBytes += chunkBytes;
		writeOp.mode.raw += normalized;

		const parsed = parseRegReadPrint(decoded.right);
		if (parsed === null) {
			return this.handleNonRegisterWritePrint(writeOp, decoded.right);
		}
		if (parsed.address !== writeOp.mode.address) {
			writeOp.mode.lastOutput = decoded.right.trim();
			return false;
		}
		if (writeOp.mode.reported === null) {
			writeOp.mode.reported = parsed.value;
		}
		if (writeOp.mode.acknowledged && writeOp.mode.reported !== null) {
			this.succeedActiveWrite(writeOp);
		}
		return false;
	}

	private handleNonRegisterWritePrint(writeOp: ActiveWriteOp, text: string): boolean {
		const trimmed = text.trim();
		if (REG_READ_PREFIX_RE.test(trimmed)) {
			this.destroyConnection();
			this.failActiveWrite(protocolError('malformed register write output'));
			return true;
		}
		if (trimmed.length > 0) {
			writeOp.mode.lastOutput = trimmed;
		}
		return false;
	}

	private handleCardMessage(conn: TcpConnection, op: ActiveOp, message: OgpMessage): boolean {
		if (op.mode.kind === 'dump') {
			return this.handleDumpCardMessage(conn, op, op.mode, message);
		}
		if (op.mode.kind === 'draining-ack') {
			return this.handleDrainingAckMessage(conn, op, op.mode, message);
		}
		if (op.mode.kind === 'reg-read') {
			return this.handleRegReadCardMessage(conn, op, op.mode, message);
		}
		return false;
	}

	private handleDumpCardMessage(
		conn: TcpConnection,
		op: ActiveOp,
		mode: DumpMode,
		message: OgpMessage
	): boolean {
		if (message.kind === OGP_KIND_COMMAND_ACK) {
			return this.handleDumpAck(conn, op, mode, message.payload);
		}
		if (message.kind === OGP_KIND_PRINT) {
			return this.handleDumpPrint(conn, op, mode, message.payload);
		}
		return false;
	}

	private handleDumpAck(
		conn: TcpConnection,
		op: ActiveOp,
		mode: DumpMode,
		payload: Uint8Array
	): boolean {
		const ack = parseAckPayload(payload);
		if (Either.isLeft(ack)) {
			this.destroyConnection();
			this.failActive(ack.left);
			return true;
		}
		const firstAck = !mode.acknowledged;
		mode.acknowledged = true;
		if (mode.completedBytes !== null) {
			conn.strategy = 'fpgara';
			this.succeedActive(
				{ bytes: mode.completedBytes, raw: mode.raw },
				mode.printFrameCount,
				conn.strategy
			);
			return false;
		}
		if (firstAck) this.resetOpTimer(op, this.config.timeoutMs);
		return false;
	}

	private handleDumpPrint(
		conn: TcpConnection,
		op: ActiveOp,
		mode: DumpMode,
		payload: Uint8Array
	): boolean {
		const decoded = decodePrintPayload(payload);
		if (Either.isLeft(decoded)) {
			this.destroyConnection();
			this.failActive(decoded.left);
			return true;
		}

		if (isUnsupportedFpgaraPrint(decoded.right)) {
			return this.handleUnsupportedFpgara(conn, op, mode);
		}

		const hasNewline = decoded.right.endsWith('\n');
		const normalized = hasNewline ? decoded.right : `${decoded.right}\n`;
		const chunkBytes = Math.max(0, payload.length - 1) + (hasNewline ? 0 : 1);
		if (mode.rawBytes + chunkBytes > OGP_MAX_RAW_BYTES) {
			this.destroyConnection();
			this.failActive(protocolError('printed output exceeds 65536-byte limit'));
			return true;
		}

		mode.printFrameCount += 1;
		mode.rawBytes += chunkBytes;
		mode.raw += normalized;
		const snapshots = mode.assembler.push(normalized);
		if (snapshots.length > 0 || mode.assembler.hasParsedRow()) {
			mode.sawValidDumpRow = true;
		}
		if (snapshots.length > 0) {
			mode.completedBytes = snapshots[snapshots.length - 1];
		}
		if (mode.acknowledged && mode.completedBytes !== null) {
			conn.strategy = 'fpgara';
			this.succeedActive(
				{ bytes: mode.completedBytes, raw: mode.raw },
				mode.printFrameCount,
				conn.strategy
			);
			return false;
		}
		return false;
	}

	private handleUnsupportedFpgara(conn: TcpConnection, op: ActiveOp, mode: DumpMode): boolean {
		if (mode.sawValidDumpRow) {
			this.destroyConnection();
			this.failActive(protocolError('contradictory command rejection after register rows'));
			return true;
		}
		if (mode.acknowledged) {
			this.trace('unsupported fpgara detected after ACK; switching to reg-read immediately');
			this.beginRegReadSweep(conn, op);
			return true;
		}
		this.trace('unsupported fpgara detected before ACK; draining command ACK');
		op.mode = { kind: 'draining-ack', assembler: mode.assembler };
		this.resetOpTimer(op, UNSUPPORTED_ACK_DRAIN_MS);
		return false;
	}

	private handleDrainingAckMessage(
		conn: TcpConnection,
		op: ActiveOp,
		mode: DrainingAckMode,
		message: OgpMessage
	): boolean {
		if (message.kind === OGP_KIND_PRINT) {
			return this.handleDrainingAckPrint(mode, message.payload);
		}
		if (message.kind !== OGP_KIND_COMMAND_ACK) return false;
		const ack = parseAckPayload(message.payload);
		if (Either.isLeft(ack)) {
			this.destroyConnection();
			this.failActive(ack.left);
			return true;
		}
		this.trace('received fpgara ACK during drain; starting reg-read on warm connection');
		this.beginRegReadSweep(conn, op);
		return true;
	}

	private handleDrainingAckPrint(mode: DrainingAckMode, payload: Uint8Array): boolean {
		const decoded = decodePrintPayload(payload);
		if (Either.isLeft(decoded)) {
			this.destroyConnection();
			this.failActive(decoded.left);
			return true;
		}
		const normalized = decoded.right.endsWith('\n') ? decoded.right : `${decoded.right}\n`;
		const snapshots = mode.assembler.push(normalized);
		if (snapshots.length > 0 || mode.assembler.hasParsedRow()) {
			this.destroyConnection();
			this.failActive(protocolError('contradictory register rows after command rejection'));
			return true;
		}
		return false;
	}

	private beginRegReadSweep(conn: TcpConnection, op: ActiveOp): void {
		if (conn.decoder.hasPendingBytes()) {
			this.trace('trailing partial OGP frame on fpgara fallback; reconnecting for reg-read');
			this.reconnectForRegRead(op);
			return;
		}
		conn.strategy = 'reg-read';
		const regMode = createRegReadMode(op.includeRaw);
		op.mode = regMode;
		if (this.writeQueue.length > 0) {
			this.pauseSnapshotOp(op);
			return;
		}
		this.resetOpTimer(op, this.config.timeoutMs);
		if (!this.inDataLoop) {
			this.pumpRegReadBatch(conn, op, regMode);
		}
	}

	private pumpRegReadBatch(conn: TcpConnection, op: ActiveOp, mode: RegReadMode): boolean {
		if (mode.inFlightPrints.size > 0 || mode.outstandingAcks > 0) return false;
		if (mode.nextToSend >= REGISTER_COUNT) return false;
		if (this.writeQueue.length > 0) {
			this.pauseSnapshotOp(op);
			this.scheduleNextPendingWork();
			return false;
		}

		const frames = this.getRegReadFrames();
		const batchSize = Math.min(this.regReadConcurrency, REGISTER_COUNT - mode.nextToSend);
		for (let step = 0; step < batchSize; step += 1) {
			const addr = mode.nextToSend;
			if (!this.writeBytes(conn, frames[addr])) {
				return this.handleRegReadWriteFailure(op, addr);
			}
			mode.inFlightPrints.add(addr);
			mode.outstandingAcks += 1;
			mode.nextToSend += 1;
		}
		if (op.mode === mode) {
			this.resetOpTimer(op, this.config.timeoutMs);
		}
		return true;
	}

	private handleRegReadWriteFailure(op: ActiveOp, addr: number): boolean {
		if (addr === 0 && !op.retriedWarmWrite) {
			op.retriedWarmWrite = true;
			this.reconnectForRegRead(op);
			return true;
		}
		this.destroyConnection();
		this.failActive(protocolError('connection closed during register read'));
		return true;
	}

	private handleRegReadCardMessage(
		conn: TcpConnection,
		op: ActiveOp,
		mode: RegReadMode,
		message: OgpMessage
	): boolean {
		if (message.kind === OGP_KIND_COMMAND_ACK) {
			return this.handleRegReadAck(conn, op, mode, message.payload);
		}
		if (message.kind === OGP_KIND_PRINT) {
			return this.handleRegReadPrint(conn, op, mode, message.payload);
		}
		return false;
	}

	private handleRegReadAck(
		conn: TcpConnection,
		op: ActiveOp,
		mode: RegReadMode,
		payload: Uint8Array
	): boolean {
		const ack = parseAckPayload(payload);
		if (Either.isLeft(ack)) {
			this.destroyConnection();
			this.failActive(ack.left);
			return true;
		}
		if (mode.outstandingAcks <= 0) {
			this.destroyConnection();
			this.failActive(protocolError('unexpected command acknowledgement'));
			return true;
		}
		mode.outstandingAcks -= 1;
		return this.advanceRegRead(conn, op, mode);
	}

	private handleRegReadPrint(
		conn: TcpConnection,
		op: ActiveOp,
		mode: RegReadMode,
		payload: Uint8Array
	): boolean {
		const decoded = decodePrintPayload(payload);
		if (Either.isLeft(decoded)) {
			this.destroyConnection();
			this.failActive(decoded.left);
			return true;
		}
		const parsed = parseRegReadPrint(decoded.right);
		if (parsed === null) {
			if (REG_READ_PREFIX_RE.test(decoded.right.trim())) {
				this.destroyConnection();
				this.failActive(protocolError('malformed register read output'));
				return true;
			}
			return false;
		}
		if (!mode.inFlightPrints.has(parsed.address)) return false;

		mode.bytes[parsed.address] = parsed.value;
		if (mode.rawLines !== null) {
			mode.rawLines[parsed.address] = decoded.right.trimEnd();
		}
		mode.inFlightPrints.delete(parsed.address);
		mode.printFrameCount += 1;
		return this.advanceRegRead(conn, op, mode);
	}

	private advanceRegRead(conn: TcpConnection, op: ActiveOp, mode: RegReadMode): boolean {
		if (
			mode.nextToSend === REGISTER_COUNT &&
			mode.inFlightPrints.size === 0 &&
			mode.outstandingAcks === 0
		) {
			const raw = mode.rawLines !== null ? `${mode.rawLines.join('\n')}\n` : '';
			this.succeedActive({ bytes: mode.bytes, raw }, mode.printFrameCount, conn.strategy);
			return false;
		}
		if (this.inDataLoop) return false;
		return this.pumpRegReadBatch(conn, op, mode);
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

	private settleOp(op: ActiveOp, result: Either.Either<OgpSnapshotResult, OgpError>): void {
		if (op.settled) return;
		op.settled = true;
		if (op.timer !== null) {
			clearTimeout(op.timer);
			op.timer = null;
		}
		op.resolve(result);
	}

	private settleWriteOp(
		writeOp: ActiveWriteOp,
		result: Either.Either<OgpWriteResult, OgpError>
	): void {
		if (writeOp.settled) return;
		writeOp.settled = true;
		if (writeOp.timer !== null) {
			clearTimeout(writeOp.timer);
			writeOp.timer = null;
		}
		writeOp.resolve(result);
	}

	private patchPausedRegRead(address: number, reported: number): void {
		const op = this.activeOp;
		if (op === null || op.deferred || op.mode.kind !== 'reg-read') return;
		if (address >= op.mode.nextToSend) return;
		op.mode.bytes[address] = reported;
		if (op.mode.rawLines !== null) {
			op.mode.rawLines[address] =
				`Register 0x${address.toString(16)} = 0x${formatHexByte(reported).toLowerCase()}`;
		}
	}

	private succeedActiveWrite(writeOp: ActiveWriteOp): void {
		if (this.activeWrite !== writeOp || writeOp.settled) return;
		this.activeWrite = null;
		const reported = writeOp.mode.reported ?? 0;
		const result: OgpWriteResult = {
			address: writeOp.mode.address,
			requested: writeOp.mode.value,
			reported,
			at: Date.now(),
			raw: writeOp.mode.raw
		};
		this.patchPausedRegRead(result.address, result.reported);
		this.trace(
			`write ok addr=0x${formatHexByte(result.address)} req=0x${formatHexByte(result.requested)} rep=0x${formatHexByte(result.reported)}`
		);
		this.settleWriteOp(writeOp, Either.right(result));
		this.scheduleNextPendingWork();
	}

	private failActiveWrite(error: OgpError): void {
		const writeOp = this.activeWrite;
		if (writeOp === null) return;
		this.activeWrite = null;
		const diagnosed = withWriteDiagnostics(error, writeOp);
		const detail = diagnosed.detail ? ` detail=${diagnosed.detail}` : '';
		this.trace(
			`write error code=${diagnosed.code}${detail} message=${JSON.stringify(diagnosed.message)}`
		);
		this.settleWriteOp(writeOp, Either.left(diagnosed));
		if (this.conn === null) {
			this.deferPausedSnapshotForReconnect();
		}
		this.scheduleNextPendingWork();
	}

	private failCurrentConnectionOps(error: OgpError): void {
		if (this.activeWrite !== null) {
			this.failActiveWrite(error);
			return;
		}
		if (this.activeOp !== null && !this.activeOp.deferred) {
			this.failActive(error);
			return;
		}
		this.scheduleNextPendingWork();
	}

	private succeedActive(
		result: OgpSnapshotResult,
		frames: number,
		strategy: AcquisitionStrategy
	): void {
		const op = this.activeOp;
		if (!op) return;
		this.activeOp = null;
		this.trace(`snapshot ok strategy=${strategy} frames=${frames} rawBytes=${result.raw.length}`);
		this.settleOp(op, Either.right(result));
		this.scheduleNextPendingWork();
	}

	private failActive(error: OgpError): void {
		const op = this.activeOp;
		if (!op) return;
		this.activeOp = null;
		const diagnosed = withOpDiagnostics(error, op);
		const detail = diagnosed.detail ? ` detail=${diagnosed.detail}` : '';
		this.trace(
			`snapshot error code=${diagnosed.code}${detail} frames=${diagnosed.frames ?? 0} message=${JSON.stringify(diagnosed.message)}`
		);
		this.settleOp(op, Either.left(diagnosed));
		this.scheduleNextPendingWork();
	}

	private trace(event: string): void {
		if (!this.config.debug) return;
		console.error(`[device-server:debug] ${event}`);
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
}
