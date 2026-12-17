import { spawn } from 'node:child_process';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { resolve } from 'node:path';
import { Either } from 'effect';
import { afterAll, describe, expect, it } from 'vitest';
import { bytesToHex } from '../../contracts/register-values';
import {
	OGP_CONTROLLER_ADDR,
	OGP_KIND_ADMISSION_REQ,
	OGP_KIND_ADMISSION_RES,
	OGP_KIND_COMMAND_ACK,
	OGP_KIND_COMMAND_REQ,
	OGP_KIND_PRINT,
	OGP_SYNC,
	OgpFrameDecoder,
	decodePrintPayload,
	encodeCommandFrame,
	encodeHandshakeFrame,
	encodeOgpFrame,
	encodeRegReadCommand,
	encodeRegWriteCommand,
	isAdmissionResponse,
	isUnsupportedFpgaraPrint,
	parseAckPayload,
	parseRegReadPrint,
	validateHandshakePayload,
	type OgpMessage
} from './ogp';

const OGP_MODULE_PATH = resolve(process.cwd(), 'src/lib/features/device-server/ogp.ts');

const REAL_HARDWARE_DUMP_FRAMES = [
	'    00 01 02 03 04 05 06 07 08 09 0a 0b 0c 0d 0e 0f \n----------------------------------------------------',
	'00: 2e 00 07 00 00 40 00 43 00 00 00 00 00 00 0a 00 \n 10: 93 00 00 00 00 10 10 00 34 21 aa 9b 96 19 fc 08 ',
	'20: ac 8a 08 39 13 3d 42 40 e8 03 05 00 e8 03 90 01 \n 30: 40 05 43 12 00 00 00 00 00 01 00 00 00 00 00 00 ',
	'40: 00 00 00 00 00 00 00 00 11 00 00 00 20 20 04 12 \n 50: c3 0c a0 ff 00 00 30 00 e3 0c f8 50 00 00 00 00 ',
	'60: 37 0c e3 0c f8 50 a0 00 00 00 00 00 00 00 00 00 \n 70: c0 00 30 8c 00 00 00 00 00 00 00 28 4e 01 00 e4 ',
	'80: 90 00 00 00 23 00 00 22 04 20 01 22 04 50 0c 23 \n 90: 00 00 28 11 41 84 49 00 01 00 0f 00 00 20 20 12 ',
	'a0: c3 25 1b 98 3a 30 75 4c 1d b8 0b 00 7d 74 40 13 \n b0: 3d 42 40 e8 03 05 00 e8 03 90 01 00 00 1b 03 34 ',
	'c0: 21 aa 9b 96 19 fc 08 ac 8a 08 39 13 3d 42 40 e8 \n d0: 03 05 00 e8 03 90 01 00 00 00 22 04 10 01 43 08 ',
	'e0: 00 00 23 03 40 05 c3 00 00 00 00 00 00 00 00 00 \n f0: 00 5a 02 3c 0a 00 00 00 00 00 00 00 00 00 00 00 '
] as const;

const REAL_HARDWARE_EXPECTED_HEX = [
	'2e000700004000430000000000000a00',
	'93000000001010003421aa9b9619fc08',
	'ac8a0839133d4240e8030500e8039001',
	'40054312000000000001000000000000',
	'00000000000000001100000020200412',
	'c30ca0ff00003000e30cf85000000000',
	'370ce30cf850a0000000000000000000',
	'c000308c00000000000000284e0100e4',
	'90000000230000220420012204500c23',
	'000028114184490001000f0000202012',
	'c3251b983a30754c1db80b007d744013',
	'3d4240e8030500e803900100001b0334',
	'21aa9b9619fc08ac8a0839133d4240e8',
	'030500e8039001000000220410014308',
	'000023034005c3000000000000000000',
	'005a023c0a0000000000000000000000'
]
	.join('')
	.toUpperCase();

interface MockPeerCommand {
	readonly socket: Socket;
	readonly connectionIndex: number;
	readonly commandText: string;
	readonly slot: number;
}

interface MockOgpPeer {
	readonly port: number;
	readonly commands: string[];
	readonly dropAllSockets: () => void;
	readonly connectionCount: () => number;
	readonly close: () => Promise<void>;
}

const activePeers: MockOgpPeer[] = [];

afterAll(async () => {
	const peers = activePeers.splice(0);
	await Promise.all(peers.map((peer) => peer.close()));
});

function peerFrame(source: number, kind: number, payload: Uint8Array): Uint8Array {
	const frame = Either.getOrThrow(encodeOgpFrame(1, kind, payload));
	frame[4] = source & 0xff;
	return frame;
}

function printFrame(slot: number, text: string): Uint8Array {
	const body = new TextEncoder().encode(text);
	const payload = new Uint8Array(body.length + 1);
	payload.set(body, 0);
	return peerFrame(OGP_CONTROLLER_ADDR + slot, OGP_KIND_PRINT, payload);
}

function ackFrame(slot: number, code = 0): Uint8Array {
	return peerFrame(OGP_CONTROLLER_ADDR + slot, OGP_KIND_COMMAND_ACK, new Uint8Array([code]));
}

function admissionOkFrame(): Uint8Array {
	return peerFrame(
		OGP_CONTROLLER_ADDR,
		OGP_KIND_ADMISSION_RES,
		new Uint8Array([0, 0xff, 3, 2, 0, 1])
	);
}

function admissionRevokedFrame(): Uint8Array {
	return peerFrame(
		OGP_CONTROLLER_ADDR,
		OGP_KIND_ADMISSION_RES,
		new Uint8Array([0, 0xff, 3, 6, 0, 0, 0, 0, 0, 0])
	);
}

function decodeCommandText(payload: Uint8Array): string {
	const end = payload[payload.length - 1] === 0 ? -1 : undefined;
	return new TextDecoder().decode(payload.slice(0, end));
}

function createMockOgpPeer(
	slot: number,
	onCommand: (cmd: MockPeerCommand) => void
): Promise<MockOgpPeer> {
	return new Promise((resolvePeer, rejectPeer) => {
		const sockets = new Set<Socket>();
		const commands: string[] = [];
		let connections = 0;

		const handleMessage = (socket: Socket, connectionIndex: number, message: OgpMessage): void => {
			if (message.kind === OGP_KIND_ADMISSION_REQ) {
				socket.write(admissionOkFrame());
				return;
			}
			if (message.kind !== OGP_KIND_COMMAND_REQ) return;
			const commandText = decodeCommandText(message.payload);
			commands.push(commandText);
			onCommand({ socket, connectionIndex, commandText, slot });
		};

		const server: Server = createServer((socket) => {
			socket.setNoDelay(true);
			connections += 1;
			const connectionIndex = connections;
			sockets.add(socket);
			const decoder = new OgpFrameDecoder();

			socket.on('data', (chunk: Buffer) => {
				const decoded = decoder.push(new Uint8Array(chunk));
				if (Either.isLeft(decoded)) return;
				for (const message of decoded.right) {
					handleMessage(socket, connectionIndex, message);
				}
			});
			socket.on('error', () => undefined);
			socket.on('close', () => {
				sockets.delete(socket);
			});
		});

		server.once('error', rejectPeer);
		server.listen(0, '127.0.0.1', () => {
			const address = server.address() as AddressInfo;
			const peer: MockOgpPeer = {
				port: address.port,
				commands,
				dropAllSockets: () => {
					for (const socket of sockets) socket.destroy();
				},
				connectionCount: () => connections,
				close: () =>
					new Promise<void>((resolveClose) => {
						for (const socket of sockets) socket.destroy();
						sockets.clear();
						server.close(() => resolveClose());
					})
			};
			activePeers.push(peer);
			resolvePeer(peer);
		});
	});
}

interface BunCaptureReport {
	readonly ok: boolean;
	readonly hex?: string;
	readonly raw?: string;
	readonly code?: string;
	readonly elapsedMs: number;
	readonly connectedAfter: boolean;
}

interface BunRunResult {
	readonly results: readonly BunCaptureReport[];
}

function runBunClientCaptures(params: {
	readonly port: number;
	readonly slot: number;
	readonly timeoutMs: number;
	readonly regReadConcurrency?: number;
	readonly captures: readonly { readonly includeRaw?: boolean; readonly delayBeforeMs?: number }[];
	readonly onAfterFirstCapture?: () => void;
}): Promise<BunRunResult> {
	const script = `
		import { Either } from 'effect';
		import { OgpTargetClient } from ${JSON.stringify(OGP_MODULE_PATH)};
		import { bytesToHex } from ${JSON.stringify(resolve(process.cwd(), 'src/lib/contracts/register-values.ts'))};

		const cfg = JSON.parse(process.env.REGMON_TEST_CFG);
		const client = new OgpTargetClient({
			host: '127.0.0.1',
			port: cfg.port,
			slot: cfg.slot,
			force: true,
			timeoutMs: cfg.timeoutMs,
			regReadConcurrency: cfg.regReadConcurrency
		});

		const results = [];
		for (let i = 0; i < cfg.captures.length; i += 1) {
			const step = cfg.captures[i];
			if (step.delayBeforeMs) await Bun.sleep(step.delayBeforeMs);
			const start = performance.now();
			const res = await client.captureSnapshot({ includeRaw: step.includeRaw });
			const elapsedMs = Math.round(performance.now() - start);
			const connectedAfter = client.isConnected();
			if (Either.isRight(res)) {
				results.push({ ok: true, hex: bytesToHex(res.right.bytes), raw: res.right.raw, elapsedMs, connectedAfter });
			} else {
				results.push({ ok: false, code: res.left.code, elapsedMs, connectedAfter });
			}
			if (i === 0) process.stderr.write('FIRST_DONE\\n');
		}
		client.close();
		process.stdout.write(JSON.stringify({ results }));
	`;

	return new Promise((resolveRun, rejectRun) => {
		const child = spawn('bun', ['-e', script], {
			cwd: process.cwd(),
			env: {
				...process.env,
				REGMON_TEST_CFG: JSON.stringify({
					port: params.port,
					slot: params.slot,
					timeoutMs: params.timeoutMs,
					regReadConcurrency: params.regReadConcurrency,
					captures: params.captures
				})
			},
			stdio: ['ignore', 'pipe', 'pipe']
		});

		let stdout = '';
		let stderr = '';
		let firstNotified = false;

		child.stdout.on('data', (chunk: Buffer) => {
			stdout += chunk.toString('utf8');
		});
		child.stderr.on('data', (chunk: Buffer) => {
			stderr += chunk.toString('utf8');
			if (!firstNotified && stderr.includes('FIRST_DONE')) {
				firstNotified = true;
				params.onAfterFirstCapture?.();
			}
		});
		child.once('error', rejectRun);
		child.once('close', (code) => {
			if (code !== 0) {
				rejectRun(new Error(`Bun test runner exited ${String(code)}: ${stderr}`));
				return;
			}
			resolveRun(JSON.parse(stdout) as BunRunResult);
		});
	});
}

describe('OGP binary codec and reg-read parser', () => {
	it('encodes admission handshake, dump command, and fpgarr commands with exact wire bytes', () => {
		for (const force of [false, true]) {
			const handshake = encodeHandshakeFrame(force);
			expect(Array.from(handshake.slice(0, 4))).toEqual(Array.from(OGP_SYNC));
			expect(Array.from(handshake.slice(4))).toEqual([
				0,
				OGP_CONTROLLER_ADDR,
				OGP_KIND_ADMISSION_REQ,
				0,
				6,
				0,
				0xff,
				0x03,
				2,
				0,
				force ? 1 : 0
			]);
		}

		expect(encodeRegReadCommand(0x0)).toBe('fpgarr 0x0');
		expect(encodeRegReadCommand(0x43)).toBe('fpgarr 0x43');
		expect(encodeRegReadCommand(0xff)).toBe('fpgarr 0xff');
		expect(encodeRegReadCommand(0x123456)).toBe('fpgarr 0x123456');
		expect(() => encodeRegReadCommand(-1)).toThrow(RangeError);
		expect(() => encodeRegReadCommand(0x1_00_00_00)).toThrow(RangeError);

		const regReadFrame = Either.getOrThrow(encodeCommandFrame(14, encodeRegReadCommand(0x43)));
		expect(Array.from(regReadFrame)).toEqual([
			0xba, 0xd2, 0xac, 0xe5, 0x00, 0x1e, 0x44, 0x00, 0x0c, 0x66, 0x70, 0x67, 0x61, 0x72, 0x72,
			0x20, 0x30, 0x78, 0x34, 0x33, 0x00
		]);

		expect(encodeRegWriteCommand(0x0, 0x0)).toBe('fpgarw 0x0 0x0');
		expect(encodeRegWriteCommand(0x20, 0x11)).toBe('fpgarw 0x20 0x11');
		expect(encodeRegWriteCommand(0xff, 0xff)).toBe('fpgarw 0xff 0xff');
		expect(() => encodeRegWriteCommand(-1, 0)).toThrow(RangeError);
		expect(() => encodeRegWriteCommand(0, -1)).toThrow(RangeError);
		expect(() => encodeRegWriteCommand(0, 256)).toThrow(RangeError);

		const regWriteFrame = Either.getOrThrow(
			encodeCommandFrame(1, encodeRegWriteCommand(0x20, 0x11))
		);
		expect(Array.from(regWriteFrame)).toEqual([
			0xba, 0xd2, 0xac, 0xe5, 0x00, 0x11, 0x44, 0x00, 0x11, 0x66, 0x70, 0x67, 0x61, 0x72, 0x77,
			0x20, 0x30, 0x78, 0x32, 0x30, 0x20, 0x30, 0x78, 0x31, 0x31, 0x00
		]);
	});

	it('parses Register print lines strictly matching ogreg rules', () => {
		expect(parseRegReadPrint('Register 0x43 = 0x00')).toEqual({ address: 0x43, value: 0x00 });
		expect(parseRegReadPrint('  Register 0x123456 = 0x0a\r\n')).toEqual({
			address: 0x123456,
			value: 0x0a
		});
		expect(parseRegReadPrint('Register 0x000000 = 0x00ff\n')).toEqual({
			address: 0x00,
			value: 0xff
		});

		for (const invalid of [
			'register 0x43 = 0x00',
			'Register 0X43 = 0x00',
			'Register 0x43 = 0X00',
			'Register 0x43 = 0x100',
			'Register 0x1000000 = 0x00',
			'Register 0x43=0x00',
			'Register 0x43 = 0x00 extra',
			'type "help" for list of available commands',
			'Unrecognized input: fpgara'
		]) {
			expect(parseRegReadPrint(invalid)).toBeNull();
		}

		expect(isUnsupportedFpgaraPrint('Unrecognized input: fpgara')).toBe(true);
		expect(isUnsupportedFpgaraPrint('  Unrecognized input: fpgara\r\n')).toBe(true);
		expect(isUnsupportedFpgaraPrint('type "help" for list of available commands')).toBe(false);
		expect(isUnsupportedFpgaraPrint('Unrecognized input: other')).toBe(false);
	});

	it('preserves frame boundaries across every byte split and joined frames', () => {
		const first = peerFrame(0x13, OGP_KIND_PRINT, new TextEncoder().encode('value\0'));
		const second = peerFrame(0x13, OGP_KIND_COMMAND_ACK, new Uint8Array([0]));

		for (let split = 0; split < first.length; split += 1) {
			const decoder = new OgpFrameDecoder();
			expect(Either.getOrThrow(decoder.push(first.slice(0, split)))).toEqual([]);

			const tailAndSecond = new Uint8Array(first.length - split + second.length);
			tailAndSecond.set(first.slice(split), 0);
			tailAndSecond.set(second, first.length - split);

			const decoded = Either.getOrThrow(decoder.push(tailAndSecond));
			expect(decoded).toHaveLength(2);
			expect(decoded[0].kind).toBe(OGP_KIND_PRINT);
			expect(decoded[1].kind).toBe(OGP_KIND_COMMAND_ACK);
		}
	});

	it('validates admission handshake, revocation, ACK codes, and PRINT NUL/UTF-8 rules', () => {
		const okPayload = new Uint8Array([0, 0xff, 3, 2, 0, 1]);
		expect(
			isAdmissionResponse({
				source: OGP_CONTROLLER_ADDR,
				kind: OGP_KIND_ADMISSION_RES,
				payload: okPayload
			})
		).toBe(true);
		expect(Either.isRight(validateHandshakePayload(okPayload))).toBe(true);

		const refusal = new Uint8Array([0, 0xff, 3, 6, 0, 0, 0, 0, 0, 0]);
		const refused = validateHandshakePayload(refusal, false);
		expect(Either.isLeft(refused) && refused.left.code).toBe('refused');
		const revoked = validateHandshakePayload(refusal, true);
		expect(Either.isLeft(revoked) && revoked.left.code).toBe('revoked');

		expect(Either.isRight(parseAckPayload(new Uint8Array([0])))).toBe(true);
		const unsupportedAck = parseAckPayload(new Uint8Array([1]));
		expect(Either.isLeft(unsupportedAck) && unsupportedAck.left.code).toBe('unsupported');
		const otherAck = parseAckPayload(new Uint8Array([7]));
		expect(Either.isLeft(otherAck) && otherAck.left.code).toBe('protocol');

		expect(Either.getOrThrow(decodePrintPayload(new TextEncoder().encode('hello\0')))).toBe(
			'hello'
		);
		for (const bad of [
			new TextEncoder().encode('no-nul'),
			new TextEncoder().encode('a\0b\0'),
			new Uint8Array([0xff, 0x00])
		]) {
			const res = decodePrintPayload(bad);
			expect(Either.isLeft(res) && res.left.code).toBe('protocol');
		}
	});
});

describe.concurrent('OgpTargetClient acquisition behavior', () => {
	it('falls back immediately on Unrecognized input: fpgara, caches reg-read, and resets on disconnect', async () => {
		const cardMemory = Uint8Array.from({ length: 256 }, (_, addr) => (addr * 5 + 3) & 0xff);
		const expectedHex = bytesToHex(cardMemory);

		let fpgaraReceivedAt = 0;
		let firstRegReadAt = 0;

		const peer = await createMockOgpPeer(14, ({ socket, commandText, slot }) => {
			if (commandText === 'fpgara') {
				fpgaraReceivedAt = performance.now();
				socket.write(ackFrame(slot, 0));
				socket.write(printFrame(slot, 'Unrecognized input: fpgara'));
				socket.write(printFrame(slot, 'type "help" for list of available commands'));
				return;
			}
			const match = /^fpgarr 0x([0-9a-f]+)$/.exec(commandText);
			if (!match) return;
			const addr = Number.parseInt(match[1], 16);
			if (firstRegReadAt === 0 && addr === 0) firstRegReadAt = performance.now();
			const valueHex = cardMemory[addr].toString(16).padStart(2, '0');
			const print = printFrame(slot, `Register 0x${addr.toString(16)} = 0x${valueHex}\r\n`);
			const ack = ackFrame(slot, 0);
			// Exercise both PRINT-before-ACK and ACK-before-PRINT ordering
			if (addr % 2 === 0) {
				socket.write(print);
				socket.write(ack);
			} else {
				socket.write(ack);
				socket.write(print);
			}
		});

		const run = await runBunClientCaptures({
			port: peer.port,
			slot: 14,
			timeoutMs: 2000,
			captures: [
				{ includeRaw: false },
				{ includeRaw: true },
				{ delayBeforeMs: 40, includeRaw: false }
			]
		});

		expect(run.results).toHaveLength(3);
		expect(run.results[0].ok).toBe(true);
		expect(run.results[0].hex).toBe(expectedHex);
		expect(run.results[0].raw).toBe('');
		expect(firstRegReadAt - fpgaraReceivedAt).toBeLessThan(100);
		expect(run.results[0].elapsedMs).toBeLessThan(1000);

		expect(run.results[1].ok).toBe(true);
		expect(run.results[1].hex).toBe(expectedHex);
		expect(run.results[1].raw).toContain('Register 0x0 = 0x03');
		expect(run.results[1].raw).toContain('Register 0xff = 0xfe');

		// Exactly 1 fpgara probe across all 3 captures on the same warm TCP connection
		expect(peer.commands.filter((cmd) => cmd === 'fpgara')).toHaveLength(1);
		expect(peer.commands.filter((cmd) => cmd.startsWith('fpgarr '))).toHaveLength(256 * 3);
		expect(peer.connectionCount()).toBe(1);

		// Now test disconnect resets strategy so the next capture re-probes fpgara
		let dropDone = false;
		const peer2 = await createMockOgpPeer(14, ({ socket, commandText, slot }) => {
			if (commandText === 'fpgara') {
				socket.write(printFrame(slot, 'Unrecognized input: fpgara'));
				socket.write(ackFrame(slot, 0));
				return;
			}
			const match = /^fpgarr 0x([0-9a-f]+)$/.exec(commandText);
			if (!match) return;
			const addr = Number.parseInt(match[1], 16);
			socket.write(
				printFrame(
					slot,
					`Register 0x${addr.toString(16)} = 0x${cardMemory[addr].toString(16).padStart(2, '0')}`
				)
			);
			socket.write(ackFrame(slot, 0));
		});

		const runAfterDisconnect = await runBunClientCaptures({
			port: peer2.port,
			slot: 14,
			timeoutMs: 2000,
			captures: [{}, { delayBeforeMs: 50 }],
			onAfterFirstCapture: () => {
				if (dropDone) return;
				dropDone = true;
				peer2.dropAllSockets();
			}
		});

		expect(runAfterDisconnect.results[0].ok).toBe(true);
		expect(runAfterDisconnect.results[1].ok).toBe(true);
		expect(peer2.connectionCount()).toBe(2);
		expect(peer2.commands.filter((cmd) => cmd === 'fpgara')).toHaveLength(2);
	});

	it('reconnects cleanly when Unrecognized input: fpgara arrives without a command ACK', async () => {
		const cardMemory = Uint8Array.from({ length: 256 }, (_, addr) => (addr * 11 + 7) & 0xff);
		let fpgaraAt = 0;
		let firstRegReadAt = 0;

		const peer = await createMockOgpPeer(14, ({ socket, commandText, slot }) => {
			if (commandText === 'fpgara') {
				fpgaraAt = performance.now();
				// Deliberately omit command ACK to exercise the 50ms drain + clean reconnect path
				socket.write(printFrame(slot, 'Unrecognized input: fpgara'));
				return;
			}
			const match = /^fpgarr 0x([0-9a-f]+)$/.exec(commandText);
			if (!match) return;
			const addr = Number.parseInt(match[1], 16);
			if (firstRegReadAt === 0 && addr === 0) firstRegReadAt = performance.now();
			const valueHex = cardMemory[addr].toString(16).padStart(2, '0');
			socket.write(printFrame(slot, `Register 0x${addr.toString(16)} = 0x${valueHex}`));
			socket.write(ackFrame(slot, 0));
		});

		const run = await runBunClientCaptures({
			port: peer.port,
			slot: 14,
			timeoutMs: 2000,
			captures: [{ includeRaw: false }, { includeRaw: false }]
		});

		expect(run.results).toHaveLength(2);
		expect(run.results[0].ok).toBe(true);
		expect(run.results[0].hex).toBe(bytesToHex(cardMemory));
		expect(firstRegReadAt - fpgaraAt).toBeLessThan(500);
		expect(run.results[0].elapsedMs).toBeLessThan(1500);
		expect(run.results[1].ok).toBe(true);
		expect(run.results[1].hex).toBe(bytesToHex(cardMemory));
		// Reconnected cleanly once after missing fpgara ACK, then stayed warm for second capture
		expect(peer.connectionCount()).toBe(2);
		expect(peer.commands.filter((cmd) => cmd === 'fpgara')).toHaveLength(1);
	});

	it('returns unsupported on command-interface NACK (code 1) without attempting reg-read', async () => {
		const peer = await createMockOgpPeer(1, ({ socket, slot }) => {
			socket.write(ackFrame(slot, 1));
		});

		const run = await runBunClientCaptures({
			port: peer.port,
			slot: 1,
			timeoutMs: 1000,
			captures: [{}]
		});

		expect(run.results).toHaveLength(1);
		expect(run.results[0].ok).toBe(false);
		expect(run.results[0].code).toBe('unsupported');
		expect(peer.commands).toEqual(['fpgara']);
	});

	it('normalizes multi-row real-hardware PRINT frames and resets deadline on command ACK', async () => {
		const peer = await createMockOgpPeer(3, ({ socket, slot }) => {
			setTimeout(() => {
				socket.write(ackFrame(slot, 0));
			}, 60);
			setTimeout(() => {
				for (const frameText of REAL_HARDWARE_DUMP_FRAMES) {
					socket.write(printFrame(slot, frameText));
				}
			}, 115);
		});

		const run = await runBunClientCaptures({
			port: peer.port,
			slot: 3,
			timeoutMs: 130,
			captures: [{ includeRaw: true }]
		});

		expect(run.results).toHaveLength(1);
		expect(run.results[0].ok).toBe(true);
		expect(run.results[0].hex).toBe(REAL_HARDWARE_EXPECTED_HEX);
		expect(run.results[0].raw).toContain('00: 2e 00 07');
	});

	it('completes 256-register sweep with bounded concurrency window even when replies arrive out of order', async () => {
		const cardMemory = Uint8Array.from({ length: 256 }, (_, addr) => (255 - addr) & 0xff);
		const pendingBatch: number[] = [];

		const peer = await createMockOgpPeer(5, ({ socket, commandText, slot }) => {
			if (commandText === 'fpgara') {
				socket.write(ackFrame(slot, 0));
				socket.write(printFrame(slot, 'Unrecognized input: fpgara'));
				return;
			}
			const match = /^fpgarr 0x([0-9a-f]+)$/.exec(commandText);
			if (!match) return;
			pendingBatch.push(Number.parseInt(match[1], 16));
			if (pendingBatch.length < 4) return;
			// Flush batch in reverse order to prove out-of-order correlation
			while (pendingBatch.length > 0) {
				const addr = pendingBatch.pop();
				if (addr === undefined) break;
				const val = cardMemory[addr].toString(16).padStart(2, '0');
				socket.write(printFrame(slot, `Register 0x${addr.toString(16)} = 0x${val}`));
				socket.write(ackFrame(slot, 0));
			}
		});

		const run = await runBunClientCaptures({
			port: peer.port,
			slot: 5,
			timeoutMs: 2000,
			regReadConcurrency: 4,
			captures: [{}]
		});

		expect(run.results).toHaveLength(1);
		expect(run.results[0].ok).toBe(true);
		expect(run.results[0].hex).toBe(bytesToHex(cardMemory));
		expect(peer.commands.filter((cmd) => cmd.startsWith('fpgarr '))).toHaveLength(256);
	});

	it('does not poison fpgarr 0x0 from trailing Register PRINT in the same TCP chunk as fpgara rejection', async () => {
		const cardMemory = Uint8Array.from({ length: 256 }, (_, addr) => (addr === 0 ? 0x42 : addr));
		const peer = await createMockOgpPeer(14, ({ socket, commandText, slot }) => {
			if (commandText === 'fpgara') {
				socket.write(
					Buffer.concat([
						printFrame(slot, 'Unrecognized input: fpgara'),
						ackFrame(slot, 0),
						printFrame(slot, 'Register 0x0 = 0xde')
					])
				);
				return;
			}
			const match = /^fpgarr 0x([0-9a-f]+)$/.exec(commandText);
			if (!match) return;
			const addr = Number.parseInt(match[1], 16);
			const val = cardMemory[addr].toString(16).padStart(2, '0');
			socket.write(printFrame(slot, `Register 0x${addr.toString(16)} = 0x${val}`));
			socket.write(ackFrame(slot, 0));
		});

		const run = await runBunClientCaptures({
			port: peer.port,
			slot: 14,
			timeoutMs: 2000,
			captures: [{}]
		});

		expect(run.results).toHaveLength(1);
		expect(run.results[0].ok).toBe(true);
		expect(run.results[0].hex).toBe(bytesToHex(cardMemory));
	});

	it('reconnects for reg-read when peer closes connection during draining-ack', async () => {
		const cardMemory = Uint8Array.from({ length: 256 }, (_, addr) => (addr ^ 0x33) & 0xff);
		const peer = await createMockOgpPeer(14, ({ socket, commandText, slot }) => {
			if (commandText === 'fpgara') {
				socket.write(printFrame(slot, 'Unrecognized input: fpgara'));
				socket.end();
				return;
			}
			const match = /^fpgarr 0x([0-9a-f]+)$/.exec(commandText);
			if (!match) return;
			const addr = Number.parseInt(match[1], 16);
			const val = cardMemory[addr].toString(16).padStart(2, '0');
			socket.write(printFrame(slot, `Register 0x${addr.toString(16)} = 0x${val}`));
			socket.write(ackFrame(slot, 0));
		});

		const run = await runBunClientCaptures({
			port: peer.port,
			slot: 14,
			timeoutMs: 2000,
			captures: [{}]
		});

		expect(run.results).toHaveLength(1);
		expect(run.results[0].ok).toBe(true);
		expect(run.results[0].hex).toBe(bytesToHex(cardMemory));
		expect(peer.connectionCount()).toBe(2);
		expect(peer.commands.filter((cmd) => cmd === 'fpgara')).toHaveLength(1);
	});

	it('fails with protocol on contradictory fpgara rejection after valid register dump rows', async () => {
		const peer = await createMockOgpPeer(3, ({ socket, slot }) => {
			for (const frameText of REAL_HARDWARE_DUMP_FRAMES) {
				socket.write(printFrame(slot, frameText));
			}
			socket.write(printFrame(slot, 'Unrecognized input: fpgara'));
		});

		const run = await runBunClientCaptures({
			port: peer.port,
			slot: 3,
			timeoutMs: 1000,
			captures: [{}]
		});

		expect(run.results).toHaveLength(1);
		expect(run.results[0].ok).toBe(false);
		expect(run.results[0].code).toBe('protocol');
		expect(peer.commands).toEqual(['fpgara']);
	});

	it('never issues more than W incomplete fpgarr commands when PRINT and ACK interleave across batch', async () => {
		const cardMemory = Uint8Array.from({ length: 256 }, (_, addr) => (addr + 0x10) & 0xff);
		let sawThirdBeforeBatchDone = false;
		let batch0Completed = false;

		const peer = await createMockOgpPeer(5, ({ socket, commandText, slot }) => {
			if (commandText === 'fpgara') {
				socket.write(ackFrame(slot, 0));
				socket.write(printFrame(slot, 'Unrecognized input: fpgara'));
				return;
			}
			const match = /^fpgarr 0x([0-9a-f]+)$/.exec(commandText);
			if (!match) return;
			const addr = Number.parseInt(match[1], 16);
			const val = cardMemory[addr].toString(16).padStart(2, '0');
			if (addr === 0) {
				socket.write(printFrame(slot, `Register 0x0 = 0x${val}`));
				return;
			}
			if (addr === 1) {
				socket.write(ackFrame(slot, 0));
				setTimeout(() => {
					batch0Completed = true;
					socket.write(ackFrame(slot, 0));
					socket.write(printFrame(slot, `Register 0x1 = 0x${val}`));
				}, 35);
				return;
			}
			if (addr === 2 && !batch0Completed) {
				sawThirdBeforeBatchDone = true;
			}
			socket.write(printFrame(slot, `Register 0x${addr.toString(16)} = 0x${val}`));
			socket.write(ackFrame(slot, 0));
		});

		const run = await runBunClientCaptures({
			port: peer.port,
			slot: 5,
			timeoutMs: 2000,
			regReadConcurrency: 2,
			captures: [{}]
		});

		expect(run.results).toHaveLength(1);
		expect(run.results[0].ok).toBe(true);
		expect(run.results[0].hex).toBe(bytesToHex(cardMemory));
		expect(sawThirdBeforeBatchDone).toBe(false);
	});

	it('fails fast with protocol on malformed Register PRINT line without waiting for timeout', async () => {
		const peer = await createMockOgpPeer(14, ({ socket, commandText, slot }) => {
			if (commandText === 'fpgara') {
				socket.write(ackFrame(slot, 0));
				socket.write(printFrame(slot, 'Unrecognized input: fpgara'));
				return;
			}
			socket.write(printFrame(slot, 'Register 0x0 = 0xZZ'));
			socket.write(ackFrame(slot, 0));
		});

		const run = await runBunClientCaptures({
			port: peer.port,
			slot: 14,
			timeoutMs: 2000,
			captures: [{}]
		});

		expect(run.results).toHaveLength(1);
		expect(run.results[0].ok).toBe(false);
		expect(run.results[0].code).toBe('protocol');
		expect(run.results[0].elapsedMs).toBeLessThan(500);
	});

	it('reconnects instead of poisoning fpgarr 0x0 when an unsolicited Register PRINT is split across TCP chunks after fpgara rejection', async () => {
		const cardMemory = Uint8Array.from({ length: 256 }, (_, addr) => (addr === 0 ? 0x01 : addr));
		const peer = await createMockOgpPeer(14, ({ socket, commandText, slot }) => {
			if (commandText === 'fpgara') {
				const poison = printFrame(slot, 'Register 0x0 = 0xde');
				const head = poison.subarray(0, 12);
				const tail = poison.subarray(12);
				socket.write(
					Buffer.concat([printFrame(slot, 'Unrecognized input: fpgara'), ackFrame(slot, 0), head])
				);
				setTimeout(() => {
					if (!socket.destroyed) socket.write(tail);
				}, 10);
				return;
			}
			const match = /^fpgarr 0x([0-9a-f]+)$/.exec(commandText);
			if (!match) return;
			const addr = Number.parseInt(match[1], 16);
			const val = cardMemory[addr].toString(16).padStart(2, '0');
			socket.write(printFrame(slot, `Register 0x${addr.toString(16)} = 0x${val}`));
			socket.write(ackFrame(slot, 0));
		});

		const run = await runBunClientCaptures({
			port: peer.port,
			slot: 14,
			timeoutMs: 2000,
			captures: [{}]
		});

		expect(run.results).toHaveLength(1);
		expect(run.results[0].ok).toBe(true);
		expect(run.results[0].hex).toBe(bytesToHex(cardMemory));
		expect(peer.connectionCount()).toBe(2);
	});

	it('drops the connection immediately when a trailing ADMISSION_RES revocation is coalesced in the same TCP chunk as dump completion', async () => {
		const peer = await createMockOgpPeer(3, ({ socket, connectionIndex, slot }) => {
			const frames = [
				...REAL_HARDWARE_DUMP_FRAMES.map((text) => printFrame(slot, text)),
				ackFrame(slot, 0)
			];
			if (connectionIndex === 1) {
				frames.push(admissionRevokedFrame());
			}
			socket.write(Buffer.concat(frames));
		});

		const run = await runBunClientCaptures({
			port: peer.port,
			slot: 3,
			timeoutMs: 2000,
			captures: [{}, {}]
		});

		expect(run.results).toHaveLength(2);
		expect(run.results[0].ok).toBe(true);
		expect(run.results[0].hex).toBe(REAL_HARDWARE_EXPECTED_HEX);
		expect(run.results[0].connectedAfter).toBe(false);
		expect(run.results[1].ok).toBe(true);
		expect(run.results[1].hex).toBe(REAL_HARDWARE_EXPECTED_HEX);
		expect(run.results[1].connectedAfter).toBe(true);
		expect(peer.connectionCount()).toBe(2);
	});

	it('fails with protocol on contradictory valid dump row arriving after Unrecognized input: fpgara before ACK', async () => {
		const peer = await createMockOgpPeer(3, ({ socket, slot }) => {
			socket.write(printFrame(slot, 'Unrecognized input: fpgara'));
			socket.write(printFrame(slot, REAL_HARDWARE_DUMP_FRAMES[1]));
			socket.write(ackFrame(slot, 0));
		});

		const run = await runBunClientCaptures({
			port: peer.port,
			slot: 3,
			timeoutMs: 1000,
			captures: [{}]
		});

		expect(run.results).toHaveLength(1);
		expect(run.results[0].ok).toBe(false);
		expect(run.results[0].code).toBe('protocol');
		expect(peer.commands).toEqual(['fpgara']);
	});
});

function runBunWriteScenario<T>(scriptBody: string, cfg: Record<string, unknown>): Promise<T> {
	const script = `
		import { Either } from 'effect';
		import { OgpTargetClient } from ${JSON.stringify(OGP_MODULE_PATH)};
		import { bytesToHex } from ${JSON.stringify(resolve(process.cwd(), 'src/lib/contracts/register-values.ts'))};
		const cfg = JSON.parse(process.env.REGMON_TEST_CFG);
		const output = await (async () => {
			${scriptBody}
		})();
		process.stdout.write(JSON.stringify(output));
	`;

	return new Promise((resolveRun, rejectRun) => {
		const child = spawn('bun', ['-e', script], {
			cwd: process.cwd(),
			env: { ...process.env, REGMON_TEST_CFG: JSON.stringify(cfg) },
			stdio: ['ignore', 'pipe', 'pipe']
		});
		let stdout = '';
		let stderr = '';
		child.stdout.on('data', (chunk: Buffer) => {
			stdout += chunk.toString('utf8');
		});
		child.stderr.on('data', (chunk: Buffer) => {
			stderr += chunk.toString('utf8');
		});
		child.once('error', rejectRun);
		child.once('close', (code) => {
			if (code !== 0) {
				rejectRun(new Error(`Bun write runner exited ${String(code)}: ${stderr}`));
				return;
			}
			resolveRun(JSON.parse(stdout) as T);
		});
	});
}

describe.concurrent('OgpTargetClient register write behavior', () => {
	it('handles ACK-then-PRINT, PRINT-then-ACK, readback mismatch without retry, and coalesced revocation', async () => {
		let writeCount = 0;
		const peer = await createMockOgpPeer(1, ({ socket, commandText, slot }) => {
			const match = /^fpgarw 0x([0-9a-f]+) 0x([0-9a-f]+)$/.exec(commandText);
			if (!match) return;
			writeCount += 1;
			const addr = Number.parseInt(match[1], 16);
			const val = Number.parseInt(match[2], 16);

			if (writeCount === 1) {
				// ACK then diagnostic noise + wrong address + matching PRINT
				socket.write(ackFrame(slot, 0));
				socket.write(printFrame(slot, 'writing fpga register'));
				socket.write(printFrame(slot, 'Register 0x99 = 0xff'));
				socket.write(
					printFrame(slot, `Register 0x${addr.toString(16)} = 0x${val.toString(16)}\r\n`)
				);
				return;
			}
			if (writeCount === 2) {
				// PRINT before ACK with readback mismatch (0x11 requested -> 0x10 reported)
				socket.write(printFrame(slot, `Register 0x${addr.toString(16)} = 0x10`));
				socket.write(ackFrame(slot, 0));
				return;
			}
			// Third write: completion coalesced with ADMISSION_RES revocation
			socket.write(
				Buffer.concat([
					ackFrame(slot, 0),
					printFrame(slot, `Register 0x${addr.toString(16)} = 0x${val.toString(16)}`),
					admissionRevokedFrame()
				])
			);
		});

		const report = await runBunWriteScenario<{
			readonly results: ReadonlyArray<{
				readonly ok: boolean;
				readonly address?: number;
				readonly requested?: number;
				readonly reported?: number;
				readonly raw?: string;
				readonly connectedAfter: boolean;
			}>;
		}>(
			`
			const client = new OgpTargetClient({
				host: '127.0.0.1',
				port: cfg.port,
				slot: cfg.slot,
				force: true,
				timeoutMs: 1000
			});
			const ops = [
				[0x20, 0x11],
				[0x20, 0x11],
				[0x21, 0xaa]
			];
			const results = [];
			for (const [address, value] of ops) {
				const res = await client.writeRegister(address, value);
				if (Either.isRight(res)) {
					results.push({
						ok: true,
						address: res.right.address,
						requested: res.right.requested,
						reported: res.right.reported,
						raw: res.right.raw,
						connectedAfter: client.isConnected()
					});
				} else {
					results.push({ ok: false, connectedAfter: client.isConnected() });
				}
			}
			client.close();
			return { results };
			`,
			{ port: peer.port, slot: 1 }
		);

		expect(report.results).toHaveLength(3);
		expect(report.results[0]).toMatchObject({
			ok: true,
			address: 0x20,
			requested: 0x11,
			reported: 0x11,
			connectedAfter: true
		});
		expect(report.results[0].raw).toContain('fpgarw 0x20 0x11');
		expect(report.results[0].raw).toContain('Register 0x20 = 0x11');

		expect(report.results[1]).toMatchObject({
			ok: true,
			address: 0x20,
			requested: 0x11,
			reported: 0x10,
			connectedAfter: true
		});

		expect(report.results[2]).toMatchObject({
			ok: true,
			address: 0x21,
			requested: 0xaa,
			reported: 0xaa,
			connectedAfter: false
		});

		expect(peer.commands).toEqual(['fpgarw 0x20 0x11', 'fpgarw 0x20 0x11', 'fpgarw 0x21 0xaa']);
		expect(peer.connectionCount()).toBe(1);
	});

	it('preempts a 256-register fpgarr sweep between batches so queued writes finish before the sweep', async () => {
		const cardMemory = Uint8Array.from({ length: 256 }, (_, addr) => addr & 0xff);
		const peer = await createMockOgpPeer(14, ({ socket, commandText, slot }) => {
			if (commandText === 'fpgara') {
				socket.write(ackFrame(slot, 0));
				socket.write(printFrame(slot, 'Unrecognized input: fpgara'));
				return;
			}
			const readMatch = /^fpgarr 0x([0-9a-f]+)$/.exec(commandText);
			if (readMatch) {
				const addr = Number.parseInt(readMatch[1], 16);
				setTimeout(() => {
					if (socket.destroyed) return;
					const val = cardMemory[addr].toString(16).padStart(2, '0');
					socket.write(ackFrame(slot, 0));
					socket.write(printFrame(slot, `Register 0x${addr.toString(16)} = 0x${val}`));
				}, 3);
				return;
			}
			const writeMatch = /^fpgarw 0x([0-9a-f]+) 0x([0-9a-f]+)$/.exec(commandText);
			if (writeMatch) {
				const addr = Number.parseInt(writeMatch[1], 16);
				const val = Number.parseInt(writeMatch[2], 16);
				cardMemory[addr] = val;
				socket.write(ackFrame(slot, 0));
				socket.write(
					printFrame(
						slot,
						`Register 0x${addr.toString(16)} = 0x${val.toString(16).padStart(2, '0')}`
					)
				);
			}
		});

		const report = await runBunWriteScenario<{
			readonly writeOk: boolean;
			readonly writeReported: number;
			readonly writeFinishedAt: number;
			readonly sweepOk: boolean;
			readonly sweepFinishedAt: number;
			readonly sweepByte0: number;
			readonly sweepByte200: number;
		}>(
			`
			const client = new OgpTargetClient({
				host: '127.0.0.1',
				port: cfg.port,
				slot: cfg.slot,
				force: true,
				timeoutMs: 4000,
				regReadConcurrency: 4
			});
			const start = performance.now();
			const sweepPromise = client.captureSnapshot();
			await Bun.sleep(30);
			const writePromise = client.writeRegister(0x00, 0xab).then((res) => ({
				res,
				at: Math.round(performance.now() - start)
			}));
			const writeOutcome = await writePromise;
			const sweepOutcome = await sweepPromise;
			const sweepFinishedAt = Math.round(performance.now() - start);
			client.close();
			return {
				writeOk: Either.isRight(writeOutcome.res),
				writeReported: Either.isRight(writeOutcome.res) ? writeOutcome.res.right.reported : -1,
				writeFinishedAt: writeOutcome.at,
				sweepOk: Either.isRight(sweepOutcome),
				sweepFinishedAt,
				sweepByte0: Either.isRight(sweepOutcome) ? sweepOutcome.right.bytes[0x00] : -1,
				sweepByte200: Either.isRight(sweepOutcome) ? sweepOutcome.right.bytes[0xc8] : -1
			};
			`,
			{ port: peer.port, slot: 14 }
		);

		expect(report.writeOk).toBe(true);
		expect(report.writeReported).toBe(0xab);
		expect(report.sweepOk).toBe(true);
		expect(report.writeFinishedAt).toBeLessThan(report.sweepFinishedAt - 60);
		// Swept byte 0x00 (read before the write) was patched to 0xab so completing sweep never regresses it
		expect(report.sweepByte0).toBe(0xab);
		expect(report.sweepByte200).toBe(0xc8);

		const writeIdx = peer.commands.indexOf('fpgarw 0x0 0xab');
		const lastReadIdx = peer.commands.indexOf('fpgarr 0xff');
		expect(writeIdx).toBeGreaterThan(0);
		expect(writeIdx).toBeLessThan(lastReadIdx);
		expect(peer.connectionCount()).toBe(1);
	});

	it('fails writes on timeout (missing ACK / missing PRINT with lastOutput), NAK, malformed Register PRINT, and disconnect with zero retries', async () => {
		const [missingAckPeer, missingPrintPeer, nakPeer, malformedPeer, dropPeer] = await Promise.all([
			createMockOgpPeer(2, ({ socket, slot }) => {
				socket.write(printFrame(slot, 'Register 0x10 = 0x55'));
			}),
			createMockOgpPeer(2, ({ socket, slot }) => {
				socket.write(ackFrame(slot, 0));
				socket.write(printFrame(slot, 'write blocked by hardware lock'));
			}),
			createMockOgpPeer(2, ({ socket, slot }) => {
				socket.write(ackFrame(slot, 1));
			}),
			createMockOgpPeer(2, ({ socket, slot }) => {
				socket.write(ackFrame(slot, 0));
				socket.write(printFrame(slot, 'Register 0x10 = 0xZZ'));
			}),
			createMockOgpPeer(2, ({ socket }) => {
				socket.destroy();
			})
		]);

		const report = await runBunWriteScenario<{
			readonly missingAck: { readonly code: string; readonly message: string };
			readonly missingPrint: {
				readonly code: string;
				readonly message: string;
				readonly raw?: string;
			};
			readonly nak: { readonly code: string };
			readonly malformed: { readonly code: string; readonly elapsedMs: number };
			readonly drop: { readonly code: string };
		}>(
			`
			const runOne = async (port, timeoutMs) => {
				const client = new OgpTargetClient({
					host: '127.0.0.1',
					port,
					slot: 2,
					force: true,
					timeoutMs
				});
				const start = performance.now();
				const res = await client.writeRegister(0x10, 0x55);
				const elapsedMs = Math.round(performance.now() - start);
				client.close();
				if (Either.isLeft(res)) {
					return { code: res.left.code, message: res.left.message, raw: res.left.raw, elapsedMs };
				}
				return { code: 'ok', message: '', elapsedMs };
			};
			const [missingAck, missingPrint, nak, malformed, drop] = await Promise.all([
				runOne(cfg.missingAckPort, 100),
				runOne(cfg.missingPrintPort, 100),
				runOne(cfg.nakPort, 1000),
				runOne(cfg.malformedPort, 2000),
				runOne(cfg.dropPort, 1000)
			]);
			return { missingAck, missingPrint, nak, malformed, drop };
			`,
			{
				missingAckPort: missingAckPeer.port,
				missingPrintPort: missingPrintPeer.port,
				nakPort: nakPeer.port,
				malformedPort: malformedPeer.port,
				dropPort: dropPeer.port
			}
		);

		expect(report.missingAck.code).toBe('timeout');
		expect(report.missingAck.message).toContain('acknowledgement');
		expect(missingAckPeer.commands).toEqual(['fpgarw 0x10 0x55']);

		expect(report.missingPrint.code).toBe('timeout');
		expect(report.missingPrint.message).toContain('write blocked by hardware lock');
		expect(report.missingPrint.raw).toContain('write blocked by hardware lock');
		expect(missingPrintPeer.commands).toEqual(['fpgarw 0x10 0x55']);

		expect(report.nak.code).toBe('unsupported');
		expect(nakPeer.commands).toEqual(['fpgarw 0x10 0x55']);

		expect(report.malformed.code).toBe('protocol');
		expect(report.malformed.elapsedMs).toBeLessThan(500);
		expect(malformedPeer.commands).toEqual(['fpgarw 0x10 0x55']);

		expect(report.drop.code).toBe('protocol');
		expect(dropPeer.commands).toEqual(['fpgarw 0x10 0x55']);
		expect(dropPeer.connectionCount()).toBe(1);
	});

	it('isolates mid-sweep write NAK (keeps TCP open), write timeout (reconnects sweep), and dual-write preemption', async () => {
		// (a) Write NAK during fpgarr sweep -> write fails unsupported, connection stays open, sweep completes
		const nakCardMemory = Uint8Array.from({ length: 256 }, (_, addr) => (addr + 0x10) & 0xff);
		const nakPeer = await createMockOgpPeer(14, ({ socket, commandText, slot }) => {
			if (commandText === 'fpgara') {
				socket.write(ackFrame(slot, 0));
				socket.write(printFrame(slot, 'Unrecognized input: fpgara'));
				return;
			}
			const readMatch = /^fpgarr 0x([0-9a-f]+)$/.exec(commandText);
			if (readMatch) {
				const addr = Number.parseInt(readMatch[1], 16);
				setTimeout(() => {
					if (socket.destroyed) return;
					const val = nakCardMemory[addr].toString(16).padStart(2, '0');
					socket.write(ackFrame(slot, 0));
					socket.write(printFrame(slot, `Register 0x${addr.toString(16)} = 0x${val}`));
				}, 2);
				return;
			}
			if (commandText.startsWith('fpgarw ')) {
				socket.write(ackFrame(slot, 1));
			}
		});

		// (b) Write timeout during fpgarr sweep -> write fails timeout, sweep reconnects and completes
		const timeoutCardMemory = Uint8Array.from({ length: 256 }, (_, addr) => (addr ^ 0x5a) & 0xff);
		const timeoutPeer = await createMockOgpPeer(14, ({ socket, commandText, slot }) => {
			if (commandText === 'fpgara') {
				socket.write(ackFrame(slot, 0));
				socket.write(printFrame(slot, 'Unrecognized input: fpgara'));
				return;
			}
			const readMatch = /^fpgarr 0x([0-9a-f]+)$/.exec(commandText);
			if (readMatch) {
				const addr = Number.parseInt(readMatch[1], 16);
				setTimeout(() => {
					if (socket.destroyed) return;
					const val = timeoutCardMemory[addr].toString(16).padStart(2, '0');
					socket.write(ackFrame(slot, 0));
					socket.write(printFrame(slot, `Register 0x${addr.toString(16)} = 0x${val}`));
				}, 2);
				return;
			}
			// Silently drop fpgarw to trigger write timeout
		});

		// (c) Two writes preempt the same fpgarr sweep (already-read 0x00 + unread 0xc8)
		const dualCardMemory = Uint8Array.from({ length: 256 }, (_, addr) => addr & 0xff);
		const dualPeer = await createMockOgpPeer(14, ({ socket, commandText, slot }) => {
			if (commandText === 'fpgara') {
				socket.write(ackFrame(slot, 0));
				socket.write(printFrame(slot, 'Unrecognized input: fpgara'));
				return;
			}
			const readMatch = /^fpgarr 0x([0-9a-f]+)$/.exec(commandText);
			if (readMatch) {
				const addr = Number.parseInt(readMatch[1], 16);
				setTimeout(() => {
					if (socket.destroyed) return;
					const val = dualCardMemory[addr].toString(16).padStart(2, '0');
					socket.write(ackFrame(slot, 0));
					socket.write(printFrame(slot, `Register 0x${addr.toString(16)} = 0x${val}`));
				}, 2);
				return;
			}
			const writeMatch = /^fpgarw 0x([0-9a-f]+) 0x([0-9a-f]+)$/.exec(commandText);
			if (writeMatch) {
				const addr = Number.parseInt(writeMatch[1], 16);
				const val = Number.parseInt(writeMatch[2], 16);
				dualCardMemory[addr] = val;
				socket.write(ackFrame(slot, 0));
				socket.write(
					printFrame(
						slot,
						`Register 0x${addr.toString(16)} = 0x${val.toString(16).padStart(2, '0')}`
					)
				);
			}
		});

		const report = await runBunWriteScenario<{
			readonly nakWriteCode: string;
			readonly nakSweepOk: boolean;
			readonly nakSweepHex: string;
			readonly timeoutWriteCode: string;
			readonly timeoutSweepOk: boolean;
			readonly timeoutSweepHex: string;
			readonly dualWrite1Ok: boolean;
			readonly dualWrite2Ok: boolean;
			readonly dualSweepOk: boolean;
			readonly dualByte0: number;
			readonly dualByteC8: number;
		}>(
			`
			const runNak = async () => {
				const client = new OgpTargetClient({
					host: '127.0.0.1',
					port: cfg.nakPort,
					slot: 14,
					force: true,
					timeoutMs: 2500,
					regReadConcurrency: 4
				});
				const sweepPromise = client.captureSnapshot();
				await Bun.sleep(25);
				const writeRes = await client.writeRegister(0x10, 0xaa);
				const sweepRes = await sweepPromise;
				client.close();
				return {
					nakWriteCode: Either.isLeft(writeRes) ? writeRes.left.code : 'ok',
					nakSweepOk: Either.isRight(sweepRes),
					nakSweepHex: Either.isRight(sweepRes) ? bytesToHex(sweepRes.right.bytes) : ''
				};
			};

			const runTimeout = async () => {
				const client = new OgpTargetClient({
					host: '127.0.0.1',
					port: cfg.timeoutPort,
					slot: 14,
					force: true,
					timeoutMs: 120,
					regReadConcurrency: 4
				});
				const sweepPromise = client.captureSnapshot();
				await Bun.sleep(25);
				const writeRes = await client.writeRegister(0x10, 0xbb);
				const sweepRes = await sweepPromise;
				client.close();
				return {
					timeoutWriteCode: Either.isLeft(writeRes) ? writeRes.left.code : 'ok',
					timeoutSweepOk: Either.isRight(sweepRes),
					timeoutSweepHex: Either.isRight(sweepRes) ? bytesToHex(sweepRes.right.bytes) : ''
				};
			};

			const runDual = async () => {
				const client = new OgpTargetClient({
					host: '127.0.0.1',
					port: cfg.dualPort,
					slot: 14,
					force: true,
					timeoutMs: 2500,
					regReadConcurrency: 4
				});
				const sweepPromise = client.captureSnapshot();
				await Bun.sleep(25);
				const [w1, w2] = await Promise.all([
					client.writeRegister(0x00, 0xde),
					client.writeRegister(0xc8, 0xad)
				]);
				const sweepRes = await sweepPromise;
				client.close();
				return {
					dualWrite1Ok: Either.isRight(w1),
					dualWrite2Ok: Either.isRight(w2),
					dualSweepOk: Either.isRight(sweepRes),
					dualByte0: Either.isRight(sweepRes) ? sweepRes.right.bytes[0x00] : -1,
					dualByteC8: Either.isRight(sweepRes) ? sweepRes.right.bytes[0xc8] : -1
				};
			};

			const [a, b, c] = await Promise.all([runNak(), runTimeout(), runDual()]);
			return { ...a, ...b, ...c };
			`,
			{ nakPort: nakPeer.port, timeoutPort: timeoutPeer.port, dualPort: dualPeer.port }
		);

		expect(report.nakWriteCode).toBe('unsupported');
		expect(report.nakSweepOk).toBe(true);
		expect(report.nakSweepHex).toBe(bytesToHex(nakCardMemory));
		expect(nakPeer.connectionCount()).toBe(1);

		expect(report.timeoutWriteCode).toBe('timeout');
		expect(report.timeoutSweepOk).toBe(true);
		expect(report.timeoutSweepHex).toBe(bytesToHex(timeoutCardMemory));
		expect(timeoutPeer.connectionCount()).toBe(2);

		expect(report.dualWrite1Ok).toBe(true);
		expect(report.dualWrite2Ok).toBe(true);
		expect(report.dualSweepOk).toBe(true);
		expect(report.dualByte0).toBe(0xde);
		expect(report.dualByteC8).toBe(0xad);
		expect(dualPeer.connectionCount()).toBe(1);
	});
});
