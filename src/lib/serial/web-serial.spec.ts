import { Effect, Either } from 'effect';
import { describe, expect, it } from 'vitest';
import { requestRegisterSnapshot } from '$lib/monitor/protocol';
import { openSerialPort } from './web-serial';

function dump(): Uint8Array {
	const text = Array.from({ length: 16 }, (_, row) => {
		const offset = row * 16;
		const bytes = Array.from({ length: 16 }, (_, column) =>
			((offset + column) & 0xff).toString(16).padStart(2, '0')
		).join(' ');
		return `${offset.toString(16).padStart(2, '0')}: ${bytes}\r\n`;
	}).join('');
	return new TextEncoder().encode(text);
}

function recoverablePort(errorMessage: string): {
	port: SerialPort;
	writes: string[];
	secondStreamReady: Promise<void>;
} {
	let controller: ReadableStreamDefaultController<Uint8Array>;
	let streamCount = 0;
	let resolveSecondStream!: () => void;
	const secondStreamReady = new Promise<void>((resolve) => {
		resolveSecondStream = resolve;
	});
	let readable = makeReadable();
	let writeCount = 0;
	const writes: string[] = [];

	function makeReadable(): ReadableStream<Uint8Array> {
		streamCount += 1;
		const currentStream = streamCount;
		return new ReadableStream<Uint8Array>({
			start(nextController) {
				controller = nextController;
			},
			pull() {
				if (currentStream === 2) resolveSecondStream();
			}
		});
	}

	const writable = new WritableStream<Uint8Array>({
		write(value) {
			writes.push(new TextDecoder().decode(value));
			writeCount += 1;
			if (writeCount === 1) {
				const failedController = controller;
				readable = makeReadable();
				failedController.error(new Error(errorMessage));
			} else {
				controller.enqueue(dump());
			}
		}
	});

	const port = {
		get readable() {
			return readable;
		},
		writable,
		open: async () => undefined,
		close: async () => undefined
	} as unknown as SerialPort;

	return { port, writes, secondStreamReady };
}

describe.each(['Framing error', 'Buffer overrun'])('recoverable serial error: %s', (message) => {
	it('reacquires the readable stream and frames the next command response', async () => {
		const { port, writes, secondStreamReady } = recoverablePort(message);

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const connection = yield* openSerialPort(port);
					const first = yield* Effect.either(
						requestRegisterSnapshot(connection, { timeoutMs: 500 })
					);
					expect(Either.isLeft(first)).toBe(true);
					if (Either.isLeft(first)) {
						expect(first.left._tag).toBe('SerialReadError');
						expect(first.left.message).toContain(message);
					}

					yield* Effect.promise(() => secondStreamReady);
					const snapshot = yield* requestRegisterSnapshot(connection, { timeoutMs: 500 });
					expect(snapshot).toEqual(Uint8Array.from({ length: 256 }, (_, index) => index));
				})
			)
		);

		expect(writes).toEqual(['r 1 1\r\n', 'r 1 1\r\n']);
	});
});

it('removes a timed-out read before framing the next response', async () => {
	let controller: ReadableStreamDefaultController<Uint8Array>;
	let writeCount = 0;
	const readable = new ReadableStream<Uint8Array>({
		start(nextController) {
			controller = nextController;
		}
	});
	const writable = new WritableStream<Uint8Array>({
		write() {
			writeCount += 1;
			if (writeCount === 2) controller.enqueue(dump());
		}
	});
	const port = {
		readable,
		writable,
		open: async () => undefined,
		close: async () => undefined
	} as unknown as SerialPort;

	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const connection = yield* openSerialPort(port);
				const first = yield* Effect.either(requestRegisterSnapshot(connection, { timeoutMs: 10 }));
				expect(Either.isLeft(first)).toBe(true);
				if (Either.isLeft(first)) {
					expect(first.left).toMatchObject({
						_tag: 'ResponseTimeoutError',
						timeoutMs: 10
					});
				}

				const snapshot = yield* requestRegisterSnapshot(connection, { timeoutMs: 500 });
				expect(snapshot).toEqual(Uint8Array.from({ length: 256 }, (_, index) => index));
			})
		)
	);
});

describe('openSerialPort acquisition and cleanup', () => {
	it('opens with 115200 8N1 options, releases stream locks, and closes the port on scope exit', async () => {
		let openedWith: SerialOptions | undefined;
		let closeCount = 0;
		let resolvePulled!: () => void;
		const pulled = new Promise<void>((resolve) => {
			resolvePulled = resolve;
		});

		const readable = new ReadableStream<Uint8Array>({
			pull() {
				resolvePulled();
			}
		});
		const writable = new WritableStream<Uint8Array>();
		const port = {
			readable,
			writable,
			open: async (options: SerialOptions) => {
				openedWith = options;
			},
			close: async () => {
				closeCount += 1;
			}
		} as unknown as SerialPort;

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					yield* openSerialPort(port);
					yield* Effect.promise(() => pulled);
					expect(readable.locked).toBe(true);
					expect(writable.locked).toBe(true);
				})
			)
		);

		expect(openedWith).toEqual({
			baudRate: 115_200,
			dataBits: 8,
			stopBits: 1,
			parity: 'none',
			flowControl: 'none'
		});
		expect(readable.locked).toBe(false);
		expect(writable.locked).toBe(false);
		expect(closeCount).toBe(1);
	});

	it('continues cleanup and closes the port when reader.cancel rejects', async () => {
		let closeCount = 0;
		let resolvePulled!: () => void;
		const pulled = new Promise<void>((resolve) => {
			resolvePulled = resolve;
		});

		const readable = new ReadableStream<Uint8Array>({
			pull() {
				resolvePulled();
			},
			cancel() {
				return Promise.reject(new Error('device detached'));
			}
		});
		const writable = new WritableStream<Uint8Array>();
		const port = {
			readable,
			writable,
			open: async () => undefined,
			close: async () => {
				closeCount += 1;
			}
		} as unknown as SerialPort;

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					yield* openSerialPort(port);
					yield* Effect.promise(() => pulled);
				})
			)
		);

		expect(writable.locked).toBe(false);
		expect(closeCount).toBe(1);
	});

	it('closes the port and fails with SerialOpenError when streams are unavailable', async () => {
		let closeCount = 0;
		const port = {
			readable: null,
			writable: null,
			open: async () => undefined,
			close: async () => {
				closeCount += 1;
			}
		} as unknown as SerialPort;

		const result = await Effect.runPromise(Effect.scoped(Effect.either(openSerialPort(port))));

		expect(Either.isLeft(result)).toBe(true);
		if (Either.isLeft(result)) {
			expect(result.left._tag).toBe('SerialOpenError');
		}
		expect(closeCount).toBe(1);
	});

	it('rejects new writes while a prior write is stalled and aborts the writer on teardown', async () => {
		let writeStarts = 0;
		let abortCount = 0;
		let closeCount = 0;

		const readable = new ReadableStream<Uint8Array>({});
		const writable = new WritableStream<Uint8Array>({
			write(_chunk, controller) {
				writeStarts += 1;
				return new Promise<void>((_resolve, reject) => {
					controller.signal.addEventListener('abort', () => reject(new Error('writer aborted')), {
						once: true
					});
				});
			},
			abort() {
				abortCount += 1;
			}
		});
		const port = {
			readable,
			writable,
			open: async () => undefined,
			close: async () => {
				closeCount += 1;
			}
		} as unknown as SerialPort;

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const connection = yield* openSerialPort(port);
					const first = yield* Effect.either(
						requestRegisterSnapshot(connection, { timeoutMs: 25 })
					);
					expect(Either.isLeft(first)).toBe(true);
					if (Either.isLeft(first)) {
						expect(first.left._tag).toBe('ResponseTimeoutError');
					}

					const second = yield* Effect.either(connection.writeText('r 1 1\r\n'));
					expect(Either.isLeft(second)).toBe(true);
					if (Either.isLeft(second)) {
						expect(second.left._tag).toBe('SerialWriteError');
						expect(second.left.message).toContain('still pending');
					}
					expect(writeStarts).toBe(1);
				})
			)
		);

		expect(writeStarts).toBe(1);
		expect(abortCount).toBe(1);
		expect(writable.locked).toBe(false);
		expect(closeCount).toBe(1);
	});

	it('completes scope teardown promptly when stalled write and abort never settle', async () => {
		let signalAborted = false;
		let closeCount = 0;

		const readable = new ReadableStream<Uint8Array>({});
		const writable = new WritableStream<Uint8Array>({
			write(_chunk, controller) {
				controller.signal.addEventListener(
					'abort',
					() => {
						signalAborted = true;
					},
					{ once: true }
				);
				return new Promise<void>(() => undefined);
			},
			abort() {
				return new Promise<void>(() => undefined);
			}
		});
		const port = {
			readable,
			writable,
			open: async () => undefined,
			close: async () => {
				closeCount += 1;
			}
		} as unknown as SerialPort;

		const startedAt = Date.now();
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const connection = yield* openSerialPort(port);
					const first = yield* Effect.either(
						requestRegisterSnapshot(connection, { timeoutMs: 25 })
					);
					expect(Either.isLeft(first)).toBe(true);
					if (Either.isLeft(first)) {
						expect(first.left._tag).toBe('ResponseTimeoutError');
					}
				})
			)
		);
		const elapsedMs = Date.now() - startedAt;

		expect(elapsedMs).toBeLessThan(400);
		expect(signalAborted).toBe(true);
		expect(writable.locked).toBe(false);
		expect(closeCount).toBe(1);
	});
});
