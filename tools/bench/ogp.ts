import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	checksumBytes,
	formatFpgaraDump,
	mutateSingleByte,
	summarize,
	type NumericSummary
} from './stats';

export const OGP_SYNC = 0xbad2ace5;
export const OGP_HANDSHAKE_REQ = 0x4a;
export const OGP_HANDSHAKE_ACK = 0xca;
export const OGP_COMMAND_REQ = 0x44;
export const OGP_PRINT_FRAME = 0x00;
export const OGP_COMMAND_ACK = 0xc4;

export interface OgpFrame {
	readonly source: number;
	readonly dest: number;
	readonly kind: number;
	readonly payload: Uint8Array;
	readonly length: number;
}

export interface MockOgpPeerMetrics {
	readonly connections: number;
	readonly totalConnections: number;
	readonly commands: number;
	readonly frames: number;
	readonly serviceMs: NumericSummary;
	readonly lastChecksum: number;
}

export interface MockOgpPeerHandle {
	readonly port: number;
	readonly nextExpectedSnapshot: () => {
		readonly bytes: Uint8Array;
		readonly checksum: number;
	};
	readonly metrics: () => MockOgpPeerMetrics;
	readonly resetMetrics: () => void;
	readonly stop: () => void;
}

export interface ResolvedOgregBinary {
	readonly path: string;
	readonly source: 'explicit' | 'real-ogreg' | 'stub';
}

interface PeerSocketData {
	buffer: Buffer;
}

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

function writeFullBuffer(socket: Bun.Socket<PeerSocketData>, payload: Buffer): void {
	const written = socket.write(payload);
	if (written !== payload.length) {
		throw new Error(`Partial OGP mock socket write: ${written}/${payload.length}`);
	}
	socket.flush();
}

export function startMockOgpPeer(baseBytes: Uint8Array): MockOgpPeerHandle {
	let connections = 0;
	let totalConnections = 0;
	let commands = 0;
	let frames = 0;
	let sequence = 0;
	let lastChecksum = 0;
	const serviceSamples: number[] = [];

	function buildReplyForFrame(frame: OgpFrame): Buffer {
		if (frame.kind === OGP_HANDSHAKE_REQ) {
			return encodeOgpFrame(0x10, 1, OGP_HANDSHAKE_ACK, Buffer.from([0, 255, 3, 2, 0, 1]));
		}
		if (frame.kind !== OGP_COMMAND_REQ) {
			throw new Error(`Unexpected OGP frame kind: 0x${frame.kind.toString(16)}`);
		}
		const commandText = Buffer.from(frame.payload).toString('utf8');
		if (commandText !== 'fpgara\0') {
			throw new Error(`Unexpected OGP command payload: ${JSON.stringify(commandText)}`);
		}
		sequence += 1;
		commands += 1;
		const nextBytes = mutateSingleByte(baseBytes, 0, sequence);
		lastChecksum = checksumBytes(nextBytes);
		const dumpPayload = Buffer.from(`${formatFpgaraDump(nextBytes)}\0`, 'utf8');
		frames += 2;
		return Buffer.concat([
			encodeOgpFrame(0x12, 1, OGP_PRINT_FRAME, dumpPayload),
			encodeOgpFrame(0x12, 1, OGP_COMMAND_ACK, Buffer.from([0]))
		]);
	}

	function drainFrames(socket: Bun.Socket<PeerSocketData>): void {
		for (;;) {
			const frame = decodeOgpFrame(socket.data.buffer);
			if (!frame) return;
			socket.data.buffer = socket.data.buffer.subarray(frame.length);
			const started = performance.now();
			const reply = buildReplyForFrame(frame);
			writeFullBuffer(socket, reply);
			serviceSamples.push(performance.now() - started);
		}
	}

	const server = Bun.listen<PeerSocketData>({
		hostname: '127.0.0.1',
		port: 0,
		socket: {
			open(socket) {
				connections += 1;
				totalConnections += 1;
				socket.data = { buffer: Buffer.alloc(0) };
				socket.setNoDelay(true);
			},
			data(socket, chunk) {
				socket.data.buffer = Buffer.concat([socket.data.buffer, chunk]);
				drainFrames(socket);
			}
		}
	});

	return {
		port: server.port,
		nextExpectedSnapshot: () => {
			const bytes = mutateSingleByte(baseBytes, 0, sequence + 1);
			return { bytes, checksum: checksumBytes(bytes) };
		},
		metrics: () => ({
			connections,
			totalConnections,
			commands,
			frames,
			serviceMs:
				serviceSamples.length > 0
					? summarize(serviceSamples)
					: { n: 0, median: 0, p95: 0, min: 0, max: 0, samples: [] },
			lastChecksum
		}),
		resetMetrics: () => {
			connections = 0;
			commands = 0;
			frames = 0;
			serviceSamples.length = 0;
		},
		stop: () => {
			server.stop(true);
		}
	};
}

export function resolveOgregBinary(rootDir: string, explicitPath?: string): ResolvedOgregBinary {
	if (explicitPath && explicitPath.length > 0) {
		return { path: explicitPath, source: 'explicit' };
	}
	const envPath = process.env.OGREG_BIN;
	if (envPath && existsSync(envPath)) {
		return { path: envPath, source: 'explicit' };
	}
	const auditBinary = '/tmp/regmon-ux-perf/ogreg-target/release/ogreg';
	if (existsSync(auditBinary)) {
		return { path: auditBinary, source: 'real-ogreg' };
	}
	const onPath = Bun.which('ogreg');
	if (onPath) {
		return { path: onPath, source: 'real-ogreg' };
	}
	const wrapperPath = join(tmpdir(), 'regmon-bench-ogreg-stub.sh');
	const stubScript = join(rootDir, 'tools', 'bench', 'ogreg-stub.ts');
	const bunBin = process.execPath;
	writeFileSync(wrapperPath, `#!/usr/bin/env sh\nexec "${bunBin}" "${stubScript}" "$@"\n`, 'utf8');
	chmodSync(wrapperPath, 0o755);
	return { path: wrapperPath, source: 'stub' };
}
