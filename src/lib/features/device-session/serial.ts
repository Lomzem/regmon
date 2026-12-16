import { Data, Effect, Either, Fiber, Scope } from 'effect';
import type { SessionError } from './types';

export class SerialUnsupportedError extends Data.TaggedError('SerialUnsupportedError')<{
	readonly message: string;
}> {}

export class SerialSelectionError extends Data.TaggedError('SerialSelectionError')<{
	readonly message: string;
	readonly cause?: unknown;
}> {}

export class SerialOpenError extends Data.TaggedError('SerialOpenError')<{
	readonly message: string;
	readonly cause?: unknown;
}> {}

export class SerialReadError extends Data.TaggedError('SerialReadError')<{
	readonly message: string;
	readonly cause?: unknown;
}> {}

export class SerialWriteError extends Data.TaggedError('SerialWriteError')<{
	readonly message: string;
	readonly cause?: unknown;
}> {}

export class SerialTimeoutError extends Data.TaggedError('SerialTimeoutError')<{
	readonly message: string;
	readonly timeoutMs: number;
	readonly receivedRows: number;
}> {}

export type SerialFailure =
	| SerialUnsupportedError
	| SerialSelectionError
	| SerialOpenError
	| SerialReadError
	| SerialWriteError
	| SerialTimeoutError;

const SERIAL_OPTIONS: SerialOptions = Object.freeze({
	baudRate: 115_200,
	dataBits: 8,
	stopBits: 1,
	parity: 'none',
	flowControl: 'none'
});

const TEARDOWN_TIMEOUT_MS = 100;
const RECOVERABLE_UART_RE = /framing error|buffer overrun/i;
const PORT_BUSY_RE = /busy|already open|in use|locked/i;
const PORT_LOST_RE = /disconnect|detached|lost|removed|not found|closed/i;

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function errorName(cause: unknown): string {
	if (cause instanceof Error) return cause.name;
	if (typeof cause === 'object' && cause !== null && 'name' in cause) {
		const candidate = (cause as { readonly name: unknown }).name;
		return typeof candidate === 'string' ? candidate : '';
	}
	return '';
}

export function isSerialSelectionCancelled(error: SerialSelectionError): boolean {
	const name = errorName(error.cause);
	return name === 'AbortError' || name === 'NotFoundError';
}

export function isRecoverableSerialError(error: SerialFailure): boolean {
	return error._tag === 'SerialReadError' && RECOVERABLE_UART_RE.test(error.message);
}

export function classifySerialError(error: SerialFailure): SessionError {
	switch (error._tag) {
		case 'SerialUnsupportedError':
			return { code: 'serial-unsupported' };
		case 'SerialSelectionError':
			return { code: 'permission' };
		case 'SerialTimeoutError':
			return error.receivedRows > 0
				? { code: 'incomplete', detail: `${error.receivedRows}/16` }
				: { code: 'timeout' };
		case 'SerialOpenError':
			return classifyOpenError(error);
		case 'SerialReadError':
			return classifyStreamError(error.cause, error.message, 'read-failed');
		case 'SerialWriteError':
			return classifyStreamError(error.cause, error.message, 'write-failed');
	}
}

function classifyOpenError(error: SerialOpenError): SessionError {
	const name = errorName(error.cause);
	if (name === 'SecurityError' || name === 'NotAllowedError') {
		return { code: 'permission' };
	}
	if (name === 'NetworkError' || name === 'NotFoundError' || PORT_LOST_RE.test(error.message)) {
		return { code: 'port-lost' };
	}
	if (name === 'InvalidStateError' || PORT_BUSY_RE.test(error.message)) {
		return { code: 'port-busy' };
	}
	return { code: 'port-busy' };
}

function classifyStreamError(
	cause: unknown,
	msg: string,
	fallback: 'read-failed' | 'write-failed'
): SessionError {
	const name = errorName(cause);
	if (name === 'NetworkError' || name === 'NotFoundError' || PORT_LOST_RE.test(msg)) {
		return { code: 'port-lost' };
	}
	if (name === 'SecurityError' || name === 'NotAllowedError') {
		return { code: 'permission' };
	}
	return { code: fallback };
}

export function formatSerialPortLabel(info: SerialPortInfo, index: number): string {
	const vendor = info.usbVendorId?.toString(16).padStart(4, '0').toUpperCase();
	const product = info.usbProductId?.toString(16).padStart(4, '0').toUpperCase();
	if (vendor && product) return `USB ${vendor}:${product}`;
	if (vendor) return `USB ${vendor}`;
	return `Port ${index + 1}`;
}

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

export function listAuthorizedPorts(
	serial: Serial
): Effect.Effect<readonly SerialPort[], SerialSelectionError> {
	return Effect.tryPromise({
		try: () => serial.getPorts(),
		catch: (cause) =>
			new SerialSelectionError({
				message: `List serial ports failed: ${errorMessage(cause)}`,
				cause
			})
	});
}

export function choosePort(serial: Serial): Effect.Effect<SerialPort, SerialSelectionError> {
	return Effect.tryPromise({
		try: () => serial.requestPort(),
		catch: (cause) =>
			new SerialSelectionError({
				message: `Serial port selection failed: ${errorMessage(cause)}`,
				cause
			})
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
						new SerialReadError({ message: `Serial read failed: ${errorMessage(cause)}`, cause })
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
						new SerialReadError({ message: `Serial read failed: ${errorMessage(cause)}`, cause })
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
				const retryAfterDelay = yield* pumpOnce();
				if (!closed && retryAfterDelay) yield* Effect.sleep('10 millis');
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
						new SerialWriteError({ message: `Serial write failed: ${errorMessage(cause)}`, cause })
				});
			});
		},
		release(): Effect.Effect<void> {
			return Effect.gen(function* () {
				closed = true;
				const closedError = new SerialReadError({ message: 'Serial stream closed' });
				for (const waiter of waiters.splice(0)) waiter({ error: closedError });

				const activeReader = reader;
				if (activeReader) {
					yield* Effect.promise(() =>
						raceWithTimeout(() => activeReader.cancel(), TEARDOWN_TIMEOUT_MS)
					);
				}

				yield* Fiber.interrupt(pumpFiber);
				yield* releaseReader();
				yield* Effect.promise(() => raceWithTimeout(() => writer.abort(), TEARDOWN_TIMEOUT_MS));
				yield* Effect.ignore(Effect.try(() => writer.releaseLock()));
				yield* closePortBounded(port);
			});
		}
	};
}

function closePortBounded(port: SerialPort): Effect.Effect<void> {
	return Effect.promise(() => raceWithTimeout(() => port.close(), TEARDOWN_TIMEOUT_MS));
}

function openPortInterruptibly(port: SerialPort): Effect.Effect<void, SerialOpenError> {
	return Effect.async<void, SerialOpenError>((resume) => {
		let cancelled = false;
		let settled = false;
		Promise.resolve()
			.then(() => port.open(SERIAL_OPTIONS))
			.then(
				() => {
					if (cancelled) {
						void raceWithTimeout(() => port.close(), TEARDOWN_TIMEOUT_MS);
						return;
					}
					settled = true;
					resume(Effect.void);
				},
				(cause: unknown) => {
					if (cancelled) return;
					settled = true;
					resume(
						Effect.fail(
							new SerialOpenError({
								message: `Open serial port failed: ${errorMessage(cause)}`,
								cause
							})
						)
					);
				}
			);
		return Effect.sync(() => {
			if (!settled) cancelled = true;
		});
	});
}

function attachPortStreams(
	port: SerialPort
): Effect.Effect<ManagedSerialConnection, SerialOpenError> {
	return Effect.try({
		try: () => {
			if (!port.readable || !port.writable) throw new Error('Port streams unavailable');
			return createManagedSerialConnection(port, port.writable.getWriter());
		},
		catch: (cause) =>
			new SerialOpenError({ message: `Open serial port failed: ${errorMessage(cause)}`, cause })
	}).pipe(Effect.tapError(() => closePortBounded(port)));
}

export function openSerialPort(
	port: SerialPort
): Effect.Effect<SerialConnection, SerialOpenError, Scope.Scope> {
	return Effect.uninterruptibleMask((restore) =>
		Effect.gen(function* () {
			yield* restore(openPortInterruptibly(port));
			return yield* Effect.acquireRelease(attachPortStreams(port), (connection) =>
				connection.release()
			);
		})
	);
}
