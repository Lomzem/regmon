import { Effect, Either, Fiber, Scope } from 'effect';
import {
	SerialOpenError,
	SerialReadError,
	SerialSelectionError,
	SerialUnsupportedError,
	SerialWriteError
} from './errors';

const SERIAL_OPTIONS: SerialOptions = Object.freeze({
	baudRate: 115_200,
	dataBits: 8,
	stopBits: 1,
	parity: 'none',
	flowControl: 'none'
});

const WRITER_ABORT_TIMEOUT_MS = 100;

function raceWithTimeout(operation: () => Promise<unknown>, timeoutMs: number): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, timeoutMs);
	});
	const settled = Promise.resolve()
		.then(operation)
		.then(
			() => undefined,
			() => undefined
		);
	return Promise.race([settled, timeout]).finally(() => {
		if (timer !== undefined) clearTimeout(timer);
	});
}

export interface SerialConnection {
	readonly port: SerialPort;
	readonly readText: Effect.Effect<string, SerialReadError>;
	writeText(text: string): Effect.Effect<void, SerialWriteError>;
}

interface ManagedSerialConnection extends SerialConnection {
	release(): Effect.Effect<void>;
}

type QueuedRead =
	| { readonly text: string; readonly error?: never }
	| { readonly error: SerialReadError };

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function getBrowserSerial(): Effect.Effect<Serial, SerialUnsupportedError> {
	return Effect.sync(() =>
		typeof navigator !== 'undefined' && 'serial' in navigator ? navigator.serial : undefined
	).pipe(
		Effect.flatMap((serial) =>
			serial
				? Effect.succeed(serial)
				: Effect.fail(
						new SerialUnsupportedError({ message: 'Web Serial is not supported by this browser' })
					)
		)
	);
}

export function listAuthorizedPorts(
	serial: Serial
): Effect.Effect<readonly SerialPort[], SerialSelectionError> {
	return Effect.tryPromise({
		try: () => serial.getPorts(),
		catch: (cause) =>
			new SerialSelectionError({ message: `Could not list serial ports: ${message(cause)}`, cause })
	});
}

export function choosePort(serial: Serial): Effect.Effect<SerialPort, SerialSelectionError> {
	return Effect.tryPromise({
		try: () => serial.requestPort(),
		catch: (cause) =>
			new SerialSelectionError({ message: `No serial port was selected: ${message(cause)}`, cause })
	});
}

function createManagedSerialConnection(
	port: SerialPort,
	writer: WritableStreamDefaultWriter<Uint8Array>
): ManagedSerialConnection {
	const decoder = new TextDecoder();
	const encoder = new TextEncoder();
	const reads: QueuedRead[] = [];
	const waiters: Array<(read: QueuedRead) => void> = [];
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	let closed = false;
	let writeInFlight = false;

	function enqueue(read: QueuedRead): void {
		const waiter = waiters.shift();
		if (waiter) {
			waiter(read);
			return;
		}
		reads.push(read);
		if (reads.length > 256) reads.shift();
	}

	function recordReadError(error: SerialReadError): void {
		if (closed) return;
		reads.length = 0;
		enqueue({ error });
	}

	function releaseReader(): Effect.Effect<void> {
		return Effect.sync(() => {
			const current = reader;
			reader = undefined;
			return current;
		}).pipe(
			Effect.flatMap((current) =>
				current ? Effect.ignore(Effect.try(() => current.releaseLock())) : Effect.void
			)
		);
	}

	function readFromStream(
		activeReader: ReadableStreamDefaultReader<Uint8Array>
	): Effect.Effect<void, SerialReadError> {
		return Effect.gen(function* () {
			while (!closed) {
				const chunk = yield* Effect.tryPromise({
					try: () => activeReader.read(),
					catch: (cause) =>
						new SerialReadError({ message: `Serial read failed: ${message(cause)}`, cause })
				});
				if (chunk.done || closed) return;
				const text = decoder.decode(chunk.value, { stream: true });
				if (text) enqueue({ text });
			}
		});
	}

	function pumpOnce(): Effect.Effect<boolean> {
		return Effect.gen(function* () {
			const readable = port.readable;
			if (!readable) {
				yield* Effect.sleep('50 millis');
				return false;
			}

			const acquired = yield* Effect.either(
				Effect.try({
					try: () => readable.getReader(),
					catch: (cause) =>
						new SerialReadError({ message: `Serial read failed: ${message(cause)}`, cause })
				})
			);
			if (Either.isLeft(acquired)) {
				recordReadError(acquired.left);
				return true;
			}

			const nextReader = acquired.right;
			if (closed) {
				yield* Effect.ignore(Effect.try(() => nextReader.releaseLock()));
				return false;
			}

			reader = nextReader;
			const result = yield* Effect.either(readFromStream(nextReader)).pipe(
				Effect.ensuring(releaseReader())
			);
			if (Either.isLeft(result)) recordReadError(result.left);
			return true;
		});
	}

	const pumpFiber: Fiber.RuntimeFiber<void, never> = Effect.runFork(
		Effect.gen(function* () {
			while (!closed) {
				const shouldRetryAfterDelay = yield* pumpOnce();
				// Web Serial creates a fresh readable stream after non-fatal UART errors.
				if (!closed && shouldRetryAfterDelay) yield* Effect.sleep('10 millis');
			}
		})
	);

	return {
		port,
		get readText(): Effect.Effect<string, SerialReadError> {
			return Effect.async<string, SerialReadError>((resume) => {
				const queued = reads.shift();
				if (queued) {
					resume(queued.error ? Effect.fail(queued.error) : Effect.succeed(queued.text));
					return;
				}

				const waiter = (read: QueuedRead) =>
					resume(read.error ? Effect.fail(read.error) : Effect.succeed(read.text));
				waiters.push(waiter);
				return Effect.sync(() => {
					const index = waiters.indexOf(waiter);
					if (index >= 0) waiters.splice(index, 1);
				});
			});
		},
		writeText(text: string): Effect.Effect<void, SerialWriteError> {
			return Effect.suspend(() => {
				if (closed || writeInFlight) {
					return Effect.fail(
						new SerialWriteError({
							message: closed
								? 'Serial connection is closed'
								: 'Previous serial write is still pending'
						})
					);
				}
				writeInFlight = true;
				reads.length = 0;
				return Effect.tryPromise({
					try: () =>
						Promise.resolve()
							.then(() => writer.write(encoder.encode(text)))
							.finally(() => {
								writeInFlight = false;
							}),
					catch: (cause) =>
						new SerialWriteError({ message: `Serial write failed: ${message(cause)}`, cause })
				});
			});
		},
		release(): Effect.Effect<void> {
			return Effect.gen(function* () {
				closed = true;
				const closedError = new SerialReadError({ message: 'The serial input stream was closed' });
				for (const waiter of waiters.splice(0)) waiter({ error: closedError });

				const activeReader = reader;
				if (activeReader) {
					yield* Effect.ignore(Effect.tryPromise(() => activeReader.cancel()));
				}

				yield* Fiber.interrupt(pumpFiber);
				yield* releaseReader();
				yield* Effect.promise(() => raceWithTimeout(() => writer.abort(), WRITER_ABORT_TIMEOUT_MS));
				yield* Effect.ignore(Effect.try(() => writer.releaseLock()));
				yield* Effect.ignore(Effect.tryPromise(() => port.close()));
			});
		}
	};
}

function openPortConnection(
	port: SerialPort
): Effect.Effect<ManagedSerialConnection, SerialOpenError> {
	return Effect.gen(function* () {
		yield* Effect.tryPromise({
			try: () => port.open(SERIAL_OPTIONS),
			catch: (cause) =>
				new SerialOpenError({ message: `Could not open serial port: ${message(cause)}`, cause })
		});

		return yield* Effect.try({
			try: () => {
				if (!port.readable || !port.writable) throw new Error('Port streams are unavailable');
				return createManagedSerialConnection(port, port.writable.getWriter());
			},
			catch: (cause) =>
				new SerialOpenError({ message: `Could not open serial port: ${message(cause)}`, cause })
		}).pipe(Effect.tapError(() => Effect.ignore(Effect.tryPromise(() => port.close()))));
	});
}

/** Opens a Web Serial port and guarantees reader, writer and port cleanup with its Scope. */
export function openSerialPort(
	port: SerialPort
): Effect.Effect<SerialConnection, SerialOpenError, Scope.Scope> {
	return Effect.acquireRelease(openPortConnection(port), (connection) => connection.release());
}
