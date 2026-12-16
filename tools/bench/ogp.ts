import {
	checksumBytes,
	formatFpgaraDump,
	formatLowerHexByte,
	mutateSingleByte,
	summarize,
	type NumericSummary
} from './stats';

export const OGP_SYNC = 0xbad2ace5;
export const OGP_CONTROLLER_ADDR = 0x10;
export const OGP_HANDSHAKE_REQ = 0x4a;
export const OGP_HANDSHAKE_ACK = 0xca;
export const OGP_COMMAND_REQ = 0x44;
export const OGP_PRINT_FRAME = 0x00;
export const OGP_COMMAND_ACK = 0xc4;

export const DEFAULT_FPGARA_SLOT = 1;
export const DEFAULT_REG_READ_SLOT = 14;

export type MockOgpPayloadMode = 'baseline' | 'increment' | 'raw-log' | 'sparse' | 'unrelated';

export interface OgpFrame {
	readonly source: number;
	readonly dest: number;
	readonly kind: number;
	readonly payload: Uint8Array;
	readonly length: number;
}

export interface SparseMutationState {
	readonly address: number;
	readonly value: number;
	readonly sequence: number;
}

export interface MockOgpPeerOptions {
	readonly fpgaraSlot?: number;
	readonly regReadSlot?: number;
	readonly regReadBytes?: Uint8Array;
	readonly mode?: MockOgpPayloadMode;
	readonly delayMs?: number;
}

export interface MockOgpPeerMetrics {
	readonly connections: number;
	readonly totalConnections: number;
	readonly commands: number;
	readonly fpgaraCommands: number;
	readonly fpgaraAttemptsOnRegReadSlot: number;
	readonly fpgarrCommands: number;
	readonly frames: number;
	readonly serviceMs: NumericSummary;
	readonly lastChecksum: number;
}

export interface MockOgpPeerHandle {
	readonly port: number;
	readonly fpgaraSlot: number;
	readonly regReadSlot: number;
	readonly nextExpectedFpgaraSnapshot: () => {
		readonly bytes: Uint8Array;
		readonly checksum: number;
	};
	readonly regReadExpectedSnapshot: () => {
		readonly bytes: Uint8Array;
		readonly checksum: number;
	};
	readonly setMode: (mode: MockOgpPayloadMode) => void;
	readonly setDelayMs: (delayMs: number) => void;
	readonly resetSparse: () => void;
	readonly getCommandCount: () => number;
	readonly getLastSparseMutation: () => SparseMutationState | null;
	readonly getLastRawLogLine0: () => string | null;
	readonly emittedChecksums: () => ReadonlySet<number>;
	readonly waitForCommandCount: (target: number, timeoutMs?: number) => Promise<void>;
	readonly metrics: () => MockOgpPeerMetrics;
	readonly resetMetrics: () => void;
	readonly stop: () => void;
}

interface PeerSocketData {
	buffer: Buffer;
	closed: boolean;
}

const REG_READ_CMD_RE = /^fpgarr\s+0x([0-9a-fA-F]+)$/;
const EMPTY_SUMMARY: NumericSummary = { n: 0, median: 0, p95: 0, min: 0, max: 0, samples: [] };

export function encodeOgpFrame(
	source: number,
	dest: number,
	kind: number,
	payload: Uint8Array
): Buffer {
	const buf = Buffer.alloc(9 + payload.length);
	buf.writeUInt32BE(OGP_SYNC, 0);
	buf[4] = source & 0xff;
	buf[5] = dest & 0xff;
	buf[6] = kind & 0xff;
	buf.writeUInt16BE(payload.length, 7);
	buf.set(payload, 9);
	return buf;
}

export function decodeOgpFrame(data: Buffer): OgpFrame | null {
	if (data.length < 9) return null;
	if (data.readUInt32BE(0) !== OGP_SYNC) {
		throw new Error(`Invalid OGP frame sync: 0x${data.readUInt32BE(0).toString(16)}`);
	}
	const payloadLength = data.readUInt16BE(7);
	if (data.length < 9 + payloadLength) return null;
	return {
		source: data[4],
		dest: data[5],
		kind: data[6],
		payload: data.subarray(9, 9 + payloadLength),
		length: 9 + payloadLength
	};
}

function buildDefaultRegReadBytes(baseBytes: Uint8Array): Uint8Array {
	const out = new Uint8Array(256);
	for (let index = 0; index < 256; index += 1) {
		out[index] = (baseBytes[index] ^ ((index * 7) & 0xff) ^ 0x5a) & 0xff;
	}
	return out;
}

function buildNineFrameDump(
	source: number,
	dumpText: string
): {
	readonly reply: Buffer;
	readonly frameCount: number;
} {
	const lines = dumpText.trimEnd().split('\n');
	const parts: Buffer[] = [];
	for (let index = 0; index < lines.length; index += 2) {
		const chunk = `${lines.slice(index, index + 2).join('\n')}\n\0`;
		parts.push(encodeOgpFrame(source, 1, OGP_PRINT_FRAME, Buffer.from(chunk, 'utf8')));
	}
	parts.push(encodeOgpFrame(source, 1, OGP_COMMAND_ACK, Buffer.from([0])));
	return { reply: Buffer.concat(parts), frameCount: parts.length };
}

function buildRegReadRejectReply(source: number): {
	readonly reply: Buffer;
	readonly frameCount: number;
} {
	const parts = [
		encodeOgpFrame(source, 1, OGP_PRINT_FRAME, Buffer.from('Unrecognized input: fpgara\0', 'utf8')),
		encodeOgpFrame(
			source,
			1,
			OGP_PRINT_FRAME,
			Buffer.from('type "help" for list of available commands\0', 'utf8')
		),
		encodeOgpFrame(source, 1, OGP_COMMAND_ACK, Buffer.from([0]))
	];
	return { reply: Buffer.concat(parts), frameCount: parts.length };
}

function buildRegReadValueReply(
	source: number,
	address: number,
	value: number
): {
	readonly reply: Buffer;
	readonly frameCount: number;
} {
	const text = `Register 0x${address.toString(16)} = 0x${formatLowerHexByte(value)}\0`;
	const parts = [
		encodeOgpFrame(source, 1, OGP_PRINT_FRAME, Buffer.from(text, 'utf8')),
		encodeOgpFrame(source, 1, OGP_COMMAND_ACK, Buffer.from([0]))
	];
	return { reply: Buffer.concat(parts), frameCount: parts.length };
}

function writeFullBuffer(socket: Bun.Socket<PeerSocketData>, payload: Buffer): void {
	if (socket.data.closed) return;
	const written = socket.write(payload);
	if (written !== payload.length) {
		throw new Error(`Partial OGP mock socket write: ${written}/${payload.length}`);
	}
	socket.flush();
}

function stripNullTerminator(payload: Uint8Array): string {
	const end =
		payload.length > 0 && payload[payload.length - 1] === 0 ? payload.length - 1 : payload.length;
	return Buffer.from(payload.subarray(0, end)).toString('utf8');
}

export function startMockOgpPeer(
	baseBytes: Uint8Array,
	options: MockOgpPeerOptions = {}
): MockOgpPeerHandle {
	const fpgaraSlot = options.fpgaraSlot ?? DEFAULT_FPGARA_SLOT;
	const regReadSlot = options.regReadSlot ?? DEFAULT_REG_READ_SLOT;
	const regReadBytes = (options.regReadBytes ?? buildDefaultRegReadBytes(baseBytes)).slice();
	const regReadChecksum = checksumBytes(regReadBytes);

	let mode: MockOgpPayloadMode = options.mode ?? 'increment';
	let delayMs = options.delayMs ?? 0;
	let connections = 0;
	let totalConnections = 0;
	let commands = 0;
	let fpgaraCommands = 0;
	let fpgaraAttemptsOnRegReadSlot = 0;
	let fpgarrCommands = 0;
	let frames = 0;
	let sequence = 0;
	let rawSeq = 0;
	let sparseIndex = 0;
	let sparseBytes: Uint8Array = baseBytes.slice();
	let lastSparseMutation: SparseMutationState | null = null;
	let lastRawLogLine0: string | null = null;
	let lastChecksum = 0;
	const emittedChecksums = new Set<number>();
	const serviceSamples: number[] = [];
	const waiters = new Set<() => void>();
	const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

	function notifyWaiters(): void {
		for (const wake of waiters) {
			wake();
		}
	}

	function nextFpgaraBytes(): Uint8Array {
		if (mode === 'baseline') return baseBytes.slice();
		if (mode === 'increment') {
			sequence += 1;
			return mutateSingleByte(baseBytes, 0, sequence);
		}
		if (mode === 'raw-log') {
			rawSeq += 1;
			return mutateSingleByte(baseBytes, 0, rawSeq);
		}
		const address = mode === 'unrelated' ? 0x10 + (sparseIndex % 100) : sparseIndex & 0xff;
		sparseIndex += 1;
		sparseBytes = mutateSingleByte(sparseBytes, address, 1);
		lastSparseMutation = { address, value: sparseBytes[address], sequence: sparseIndex };
		return sparseBytes.slice();
	}

	function handleRegReadSlotCommand(
		source: number,
		commandText: string
	): { readonly reply: Buffer; readonly frameCount: number } {
		if (commandText === 'fpgara') {
			fpgaraAttemptsOnRegReadSlot += 1;
			commands += 1;
			return buildRegReadRejectReply(source);
		}
		const match = REG_READ_CMD_RE.exec(commandText);
		if (!match) {
			throw new Error(`Unexpected reg-read slot command: ${JSON.stringify(commandText)}`);
		}
		const addr = Number.parseInt(match[1], 16);
		if (addr < 0 || addr > 255) {
			throw new Error(`Out-of-range reg-read address: 0x${addr.toString(16)}`);
		}
		fpgarrCommands += 1;
		commands += 1;
		return buildRegReadValueReply(source, addr, regReadBytes[addr]);
	}

	function handleFpgaraSlotCommand(
		source: number,
		commandText: string
	): { readonly reply: Buffer; readonly frameCount: number } {
		if (commandText !== 'fpgara') {
			throw new Error(`Unexpected fpgara slot command: ${JSON.stringify(commandText)}`);
		}
		fpgaraCommands += 1;
		commands += 1;
		const nextBytes = nextFpgaraBytes();
		lastChecksum = checksumBytes(nextBytes);
		emittedChecksums.add(lastChecksum);
		const dumpText = formatFpgaraDump(nextBytes);
		const row0Match = /^00:\s+.+$/m.exec(dumpText);
		lastRawLogLine0 = row0Match ? row0Match[0].trim() : null;
		return buildNineFrameDump(source, dumpText);
	}

	function buildReplyForFrame(frame: OgpFrame): {
		readonly reply: Buffer;
		readonly frameCount: number;
		readonly isCommand: boolean;
	} {
		if (frame.kind === OGP_HANDSHAKE_REQ) {
			return {
				reply: encodeOgpFrame(
					OGP_CONTROLLER_ADDR,
					1,
					OGP_HANDSHAKE_ACK,
					Buffer.from([0, 255, 3, 2, 0, 1])
				),
				frameCount: 1,
				isCommand: false
			};
		}
		if (frame.kind !== OGP_COMMAND_REQ) {
			throw new Error(`Unexpected OGP frame kind: 0x${frame.kind.toString(16)}`);
		}
		const slot = frame.dest - OGP_CONTROLLER_ADDR;
		const commandText = stripNullTerminator(frame.payload);
		const result =
			slot === regReadSlot
				? handleRegReadSlotCommand(frame.dest, commandText)
				: handleFpgaraSlotCommand(frame.dest, commandText);
		return { ...result, isCommand: true };
	}

	function dispatchReply(
		socket: Bun.Socket<PeerSocketData>,
		reply: Buffer,
		isCommand: boolean,
		started: number
	): void {
		const sendNow = (): void => {
			writeFullBuffer(socket, reply);
			serviceSamples.push(performance.now() - started);
			if (isCommand) notifyWaiters();
		};
		if (isCommand && delayMs > 0) {
			const timer = setTimeout(() => {
				pendingTimers.delete(timer);
				sendNow();
			}, delayMs);
			pendingTimers.add(timer);
			return;
		}
		sendNow();
	}

	function drainFrames(socket: Bun.Socket<PeerSocketData>): void {
		for (;;) {
			const frame = decodeOgpFrame(socket.data.buffer);
			if (!frame) return;
			socket.data.buffer = socket.data.buffer.subarray(frame.length);
			const started = performance.now();
			const built = buildReplyForFrame(frame);
			frames += built.frameCount;
			dispatchReply(socket, built.reply, built.isCommand, started);
		}
	}

	const server = Bun.listen<PeerSocketData>({
		hostname: '127.0.0.1',
		port: 0,
		socket: {
			open(socket) {
				connections += 1;
				totalConnections += 1;
				socket.data = { buffer: Buffer.alloc(0), closed: false };
				socket.setNoDelay(true);
			},
			data(socket, chunk) {
				socket.data.buffer = Buffer.concat([socket.data.buffer, chunk]);
				drainFrames(socket);
			},
			close(socket) {
				socket.data.closed = true;
			}
		}
	});

	return {
		port: server.port,
		fpgaraSlot,
		regReadSlot,
		nextExpectedFpgaraSnapshot: () => {
			const bytes =
				mode === 'baseline' ? baseBytes.slice() : mutateSingleByte(baseBytes, 0, sequence + 1);
			return { bytes, checksum: checksumBytes(bytes) };
		},
		regReadExpectedSnapshot: () => ({
			bytes: regReadBytes.slice(),
			checksum: regReadChecksum
		}),
		setMode: (nextMode) => {
			mode = nextMode;
		},
		setDelayMs: (nextDelayMs) => {
			delayMs = Math.max(0, nextDelayMs);
		},
		resetSparse: () => {
			sparseIndex = 0;
			sparseBytes = baseBytes.slice();
			lastSparseMutation = null;
		},
		getCommandCount: () => commands,
		getLastSparseMutation: () => lastSparseMutation,
		getLastRawLogLine0: () => lastRawLogLine0,
		emittedChecksums: () => emittedChecksums,
		waitForCommandCount: (target, timeoutMs = 5_000) => {
			if (commands >= target) return Promise.resolve();
			return new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => {
					waiters.delete(check);
					reject(new Error(`Timed out waiting for OGP command ${target} (at ${commands})`));
				}, timeoutMs);
				const check = (): void => {
					if (commands < target) return;
					clearTimeout(timer);
					waiters.delete(check);
					resolve();
				};
				waiters.add(check);
			});
		},
		metrics: () => ({
			connections,
			totalConnections,
			commands,
			fpgaraCommands,
			fpgaraAttemptsOnRegReadSlot,
			fpgarrCommands,
			frames,
			serviceMs: serviceSamples.length > 0 ? summarize(serviceSamples) : EMPTY_SUMMARY,
			lastChecksum
		}),
		resetMetrics: () => {
			connections = 0;
			commands = 0;
			fpgaraCommands = 0;
			fpgaraAttemptsOnRegReadSlot = 0;
			fpgarrCommands = 0;
			frames = 0;
			serviceSamples.length = 0;
		},
		stop: () => {
			for (const timer of pendingTimers) {
				clearTimeout(timer);
			}
			pendingTimers.clear();
			server.stop(true);
		}
	};
}
