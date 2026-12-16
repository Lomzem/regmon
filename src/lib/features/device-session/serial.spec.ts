import { Effect, Either, Fiber } from 'effect';
import { describe, expect, it } from 'vitest';
import {
	classifySerialError,
	openSerialPort,
	SerialOpenError,
	SerialReadError,
	SerialSelectionError,
	SerialTimeoutError,
	SerialUnsupportedError
} from './serial';
import { requestSerialSnapshot } from './serial-request';

function dumpRows(rowCount = 16): Uint8Array {
	const text = Array.from({ length: rowCount }, (_, row) => {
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
				return;
			}
			controller.enqueue(dumpRows(16));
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

describe('openSerialPort and requestSerialSnapshot', () => {
	it('opens with 115200 8N1, releases stream locks, and closes the port on scope exit', async () => {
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

	it.each(['Framing error', 'Buffer overrun'])(
		'reacquires readable stream after %s and frames the next snapshot',
		async (message) => {
			const { port, writes, secondStreamReady } = recoverablePort(message);

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const connection = yield* openSerialPort(port);
						const first = yield* Effect.either(
							requestSerialSnapshot(connection, { timeoutMs: 500 })
						);
						expect(Either.isLeft(first)).toBe(true);
						if (Either.isLeft(first)) {
							expect(first.left._tag).toBe('SerialReadError');
						}

						yield* Effect.promise(() => secondStreamReady);
						const snapshot = yield* requestSerialSnapshot(connection, { timeoutMs: 500 });
						expect(snapshot.bytes).toEqual(Uint8Array.from({ length: 256 }, (_, index) => index));
					})
				)
			);

			expect(writes).toEqual(['r 1 1\r\n', 'r 1 1\r\n']);
		}
	);

	it('rejects concurrent writes while a prior write is stalled and bounds writer.abort on teardown', async () => {
		let writeStarts = 0;
		let signalAborted = false;
		let closeCount = 0;

		const readable = new ReadableStream<Uint8Array>({});
		const writable = new WritableStream<Uint8Array>({
			write(_chunk, controller) {
				writeStarts += 1;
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
					const first = yield* Effect.either(requestSerialSnapshot(connection, { timeoutMs: 25 }));
					expect(Either.isLeft(first)).toBe(true);
					if (Either.isLeft(first)) {
						expect(first.left._tag).toBe('SerialTimeoutError');
					}

					const second = yield* Effect.either(connection.writeText('r 1 1\r\n'));
					expect(Either.isLeft(second)).toBe(true);
					if (Either.isLeft(second)) {
						expect(second.left._tag).toBe('SerialWriteError');
					}
					expect(writeStarts).toBe(1);
				})
			)
		);
		const elapsedMs = Date.now() - startedAt;

		expect(elapsedMs).toBeLessThan(400);
		expect(signalAborted).toBe(true);
		expect(writable.locked).toBe(false);
		expect(closeCount).toBe(1);
	});

	it('bounds stalled reader.cancel() and port.close() during teardown', async () => {
		let cancelCalled = false;
		let closeCalled = false;
		let resolvePulled!: () => void;
		const pulled = new Promise<void>((resolve) => {
			resolvePulled = resolve;
		});

		const readable = new ReadableStream<Uint8Array>({
			pull() {
				resolvePulled();
				return new Promise<void>(() => undefined);
			},
			cancel() {
				cancelCalled = true;
				return new Promise<void>(() => undefined);
			}
		});
		const writable = new WritableStream<Uint8Array>();
		const port = {
			readable,
			writable,
			open: async () => undefined,
			close: () => {
				closeCalled = true;
				return new Promise<void>(() => undefined);
			}
		} as unknown as SerialPort;

		const startedAt = Date.now();
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					yield* openSerialPort(port);
					yield* Effect.promise(() => pulled);
				})
			)
		);
		const elapsedMs = Date.now() - startedAt;

		expect(cancelCalled).toBe(true);
		expect(closeCalled).toBe(true);
		expect(writable.locked).toBe(false);
		expect(elapsedMs).toBeLessThan(450);
	});

	it('bounds stalled port.close() when stream setup fails after port.open()', async () => {
		let closeCalled = false;
		const port = {
			readable: null,
			writable: null,
			open: async () => undefined,
			close: () => {
				closeCalled = true;
				return new Promise<void>(() => undefined);
			}
		} as unknown as SerialPort;

		const startedAt = Date.now();
		const result = await Effect.runPromise(Effect.either(Effect.scoped(openSerialPort(port))));
		const elapsedMs = Date.now() - startedAt;

		expect(Either.isLeft(result)).toBe(true);
		if (Either.isLeft(result)) {
			expect(result.left._tag).toBe('SerialOpenError');
		}
		expect(closeCalled).toBe(true);
		expect(elapsedMs).toBeLessThan(350);
	});

	it('interrupts a stalled port.open() promptly on cancel and closes if open resolves late', async () => {
		let resolveOpen!: () => void;
		let openStarted!: () => void;
		const opened = new Promise<void>((resolve) => {
			openStarted = resolve;
		});
		let closeCount = 0;

		const port = {
			readable: new ReadableStream<Uint8Array>({}),
			writable: new WritableStream<Uint8Array>(),
			open: () => {
				openStarted();
				return new Promise<void>((resolve) => {
					resolveOpen = resolve;
				});
			},
			close: async () => {
				closeCount += 1;
			}
		} as unknown as SerialPort;

		const fiber = Effect.runFork(Effect.scoped(openSerialPort(port)));
		await opened;

		const startedAt = Date.now();
		await Effect.runPromise(Fiber.interrupt(fiber));
		const elapsedMs = Date.now() - startedAt;

		expect(elapsedMs).toBeLessThan(150);
		expect(closeCount).toBe(0);

		resolveOpen();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(closeCount).toBe(1);
	});

	it('reports received row count on incomplete dump timeout', async () => {
		let controller: ReadableStreamDefaultController<Uint8Array>;
		const readable = new ReadableStream<Uint8Array>({
			start(nextController) {
				controller = nextController;
			}
		});
		const writable = new WritableStream<Uint8Array>({
			write() {
				controller.enqueue(dumpRows(15));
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
					const result = yield* Effect.either(requestSerialSnapshot(connection, { timeoutMs: 40 }));
					expect(Either.isLeft(result)).toBe(true);
					if (Either.isLeft(result)) {
						expect(classifySerialError(result.left)).toEqual({
							code: 'incomplete',
							detail: '15/16'
						});
					}
				})
			)
		);
	});
});

describe('classifySerialError', () => {
	it('maps recovery error classes to typed SessionError codes', () => {
		expect(classifySerialError(new SerialUnsupportedError({ message: 'no serial' }))).toEqual({
			code: 'serial-unsupported'
		});
		expect(
			classifySerialError(
				new SerialSelectionError({
					message: 'denied',
					cause: new DOMException('denied', 'SecurityError')
				})
			)
		).toEqual({ code: 'permission' });
		expect(
			classifySerialError(
				new SerialOpenError({
					message: 'already open',
					cause: new DOMException('already open', 'InvalidStateError')
				})
			)
		).toEqual({ code: 'port-busy' });
		expect(
			classifySerialError(
				new SerialReadError({
					message: 'device detached',
					cause: new DOMException('detached', 'NetworkError')
				})
			)
		).toEqual({ code: 'port-lost' });
		expect(
			classifySerialError(
				new SerialTimeoutError({ message: 'timed out', timeoutMs: 500, receivedRows: 0 })
			)
		).toEqual({ code: 'timeout' });
		expect(
			classifySerialError(
				new SerialTimeoutError({ message: 'partial', timeoutMs: 500, receivedRows: 12 })
			)
		).toEqual({ code: 'incomplete', detail: '12/16' });
	});
});
