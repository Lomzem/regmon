import {
	decodeOgpFrame,
	encodeOgpFrame,
	OGP_COMMAND_ACK,
	OGP_COMMAND_REQ,
	OGP_HANDSHAKE_ACK,
	OGP_HANDSHAKE_REQ,
	OGP_PRINT_FRAME,
	type OgpFrame
} from './ogp';

interface StubConfig {
	host: string;
	port: number;
	timeoutMs: number;
	command: string;
}

const DURATION_RE = /^(\d+)(ns|us|µs|ms|s|m|h)$/;

function parseDurationMs(raw: string): number {
	const match = DURATION_RE.exec(raw.trim());
	if (!match) return 2_000;
	const amount = Number.parseInt(match[1], 10);
	switch (match[2]) {
		case 'ns':
			return Math.max(1, amount / 1_000_000);
		case 'us':
		case 'µs':
			return Math.max(1, amount / 1_000);
		case 'ms':
			return amount;
		case 's':
			return amount * 1_000;
		case 'm':
			return amount * 60_000;
		case 'h':
			return amount * 3_600_000;
		default:
			return 2_000;
	}
}

function parseStubArgs(argv: readonly string[]): StubConfig {
	const config: StubConfig = {
		host: '127.0.0.1',
		port: 5253,
		timeoutMs: 2_000,
		command: 'fpgara'
	};
	for (let index = 0; index < argv.length; index += 1) {
		const token = argv[index];
		const next = argv[index + 1];
		if (token === '--host' && next) {
			config.host = next;
			index += 1;
		} else if (token === '--port' && next) {
			config.port = Number.parseInt(next, 10);
			index += 1;
		} else if (token === '--timeout' && next) {
			config.timeoutMs = parseDurationMs(next);
			index += 1;
		} else if (token === 'command' && next) {
			config.command = next;
			index += 1;
		}
	}
	return config;
}

async function runStub(): Promise<void> {
	const config = parseStubArgs(process.argv.slice(2));
	let buffer = Buffer.alloc(0);
	const queue: OgpFrame[] = [];
	let resolver: ((frame: OgpFrame) => void) | undefined;

	const socket = await Bun.connect({
		hostname: config.host,
		port: config.port,
		socket: {
			data(_sock, chunk) {
				buffer = Buffer.concat([buffer, chunk]);
				for (;;) {
					const frame = decodeOgpFrame(buffer);
					if (!frame) return;
					buffer = buffer.subarray(frame.length);
					if (resolver) {
						const resolve = resolver;
						resolver = undefined;
						resolve(frame);
					} else {
						queue.push(frame);
					}
				}
			}
		}
	});
	socket.setNoDelay(true);

	const nextFrame = (): Promise<OgpFrame> => {
		const queued = queue.shift();
		if (queued) return Promise.resolve(queued);
		return new Promise<OgpFrame>((resolve) => {
			resolver = resolve;
		});
	};

	const send = (payload: Buffer): void => {
		socket.write(payload);
		socket.flush();
	};

	send(encodeOgpFrame(0, 0x10, OGP_HANDSHAKE_REQ, Buffer.from([0, 255, 3, 2, 0, 1])));
	const handshake = await nextFrame();
	if (handshake.kind !== OGP_HANDSHAKE_ACK) {
		throw new Error(`Unexpected handshake kind: ${handshake.kind}`);
	}

	send(encodeOgpFrame(0, 0x12, OGP_COMMAND_REQ, Buffer.from(`${config.command}\0`, 'utf8')));
	let acked = false;
	while (!acked) {
		const frame = await nextFrame();
		if (frame.kind === OGP_PRINT_FRAME) {
			const end = frame.payload.at(-1) === 0 ? frame.payload.length - 1 : frame.payload.length;
			process.stdout.write(Buffer.from(frame.payload.subarray(0, end)).toString('utf8'));
		}
		if (frame.kind === OGP_COMMAND_ACK) {
			acked = true;
		}
	}

	// Match ogreg/src/session.rs receive window: keep listening for config.timeoutMs after ACK.
	await Bun.sleep(config.timeoutMs);
	socket.end();
}

void runStub();
