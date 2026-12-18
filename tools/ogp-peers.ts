/// <reference types="bun" />
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Either } from 'effect';
import {
	OGP_CONTROLLER_ADDR,
	OGP_KIND_ADMISSION_REQ,
	OGP_KIND_ADMISSION_RES,
	OGP_KIND_COMMAND_ACK,
	OGP_KIND_COMMAND_REQ,
	OGP_KIND_PRINT,
	OgpFrameDecoder,
	encodeOgpFrame
} from '../src/lib/features/device-server/ogp';

export const FPGARA_FIXTURE = readFileSync(
	join(resolve(process.cwd()), 'examples', 'fpgara_output.txt'),
	'utf8'
);

interface MockSocketData {
	readonly decoder: OgpFrameDecoder;
	readonly connection: number;
}

export interface MockOgpTargetServer {
	readonly port: number;
	readonly commands: string[];
	readonly connectionCount: () => number;
	readonly stop: () => void;
}

export interface PeerAddress {
	readonly hostname: string;
	readonly port: number;
}

const LOOPBACK_ANY_PORT: PeerAddress = { hostname: '127.0.0.1', port: 0 };

export interface MockOgpOptions {
	/** Delay before answering the handshake on the given TCP connection (1 is the first). */
	readonly admissionDelayMs?: (connection: number) => number;
}

function peerFrame(source: number, kind: number, payload: Uint8Array): Uint8Array {
	const frame = Either.getOrThrow(encodeOgpFrame(1, kind, payload));
	frame[4] = source & 0xff;
	return frame;
}

export function printFrame(slot: number, text: string): Uint8Array {
	const encoded = new TextEncoder().encode(text);
	const payload = new Uint8Array(encoded.length + 1);
	payload.set(encoded, 0);
	return peerFrame(OGP_CONTROLLER_ADDR + slot, OGP_KIND_PRINT, payload);
}

export function ackFrame(slot: number, code = 0): Uint8Array {
	return peerFrame(OGP_CONTROLLER_ADDR + slot, OGP_KIND_COMMAND_ACK, new Uint8Array([code]));
}

function admissionOkFrame(): Uint8Array {
	return peerFrame(
		OGP_CONTROLLER_ADDR,
		OGP_KIND_ADMISSION_RES,
		new Uint8Array([0, 0xff, 3, 2, 0, 1])
	);
}

export function startMockOgpServer(
	onCommand: (commandText: string, write: (bytes: Uint8Array) => void) => void,
	address: PeerAddress = LOOPBACK_ANY_PORT,
	options: MockOgpOptions = {}
): MockOgpTargetServer {
	let tcpConnections = 0;
	const commands: string[] = [];

	const admit = (socket: Bun.Socket<MockSocketData>): void => {
		const delayMs = options.admissionDelayMs?.(socket.data.connection) ?? 0;
		if (delayMs === 0) socket.write(admissionOkFrame());
		else setTimeout(() => socket.write(admissionOkFrame()), delayMs);
	};

	const listener = Bun.listen<MockSocketData>({
		hostname: address.hostname,
		port: address.port,
		socket: {
			binaryType: 'uint8array',
			open(socket) {
				tcpConnections += 1;
				socket.data = { decoder: new OgpFrameDecoder(), connection: tcpConnections };
			},
			data(socket, chunk) {
				const decoded = socket.data.decoder.push(chunk);
				if (Either.isLeft(decoded)) return;
				for (const message of decoded.right) {
					if (message.kind === OGP_KIND_ADMISSION_REQ) {
						admit(socket);
						continue;
					}
					if (message.kind !== OGP_KIND_COMMAND_REQ) continue;
					const end = message.payload[message.payload.length - 1] === 0 ? -1 : undefined;
					const commandText = new TextDecoder().decode(message.payload.slice(0, end));
					commands.push(commandText);
					onCommand(commandText, (bytes) => {
						socket.write(bytes);
					});
				}
			}
		}
	});

	return {
		port: listener.port,
		commands,
		connectionCount: () => tcpConnections,
		stop: () => listener.stop(true)
	};
}

export function startFpgaraMock(
	slot: number,
	delayMs = 0,
	address: PeerAddress = LOOPBACK_ANY_PORT
): MockOgpTargetServer {
	const splitAt = Math.floor(FPGARA_FIXTURE.length / 2);
	return startMockOgpServer((_commandText, write) => {
		const sendDump = (): void => {
			write(printFrame(slot, FPGARA_FIXTURE.slice(0, splitAt)));
			write(printFrame(slot, FPGARA_FIXTURE.slice(splitAt)));
			write(ackFrame(slot, 0));
		};
		if (delayMs > 0) {
			setTimeout(sendDump, delayMs);
			return;
		}
		sendDump();
	}, address);
}

/** A device that accepts TCP connections and never answers, so every OGP request times out. */
export function startSilentTarget(address: PeerAddress): MockOgpTargetServer {
	let tcpConnections = 0;
	const listener = Bun.listen<undefined>({
		hostname: address.hostname,
		port: address.port,
		socket: {
			open() {
				tcpConnections += 1;
			},
			data() {}
		}
	});
	return {
		port: listener.port,
		commands: [],
		connectionCount: () => tcpConnections,
		stop: () => listener.stop(true)
	};
}
