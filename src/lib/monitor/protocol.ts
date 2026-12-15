import { Data, Duration, Effect } from 'effect';
import { RegisterDumpAssembler } from '$lib/registers/dump';
import type { RegisterSnapshot } from '$lib/registers/types';
import type { SerialConnection } from '$lib/serial/web-serial';
import type { SerialReadError, SerialWriteError } from '$lib/serial/errors';

const READ_ALL_COMMAND = 'r 1 1\r\n';
const MAX_RAW_LOG_CHARS = 32_768;

export const DEFAULT_RESPONSE_TIMEOUT_MS = 2_000;

export class ResponseTimeoutError extends Data.TaggedError('ResponseTimeoutError')<{
	readonly message: string;
	readonly timeoutMs: number;
}> {}

export class TransportError extends Data.TaggedError('TransportError')<{
	readonly message: string;
	readonly cause?: unknown;
}> {}

export type ProtocolFailure = SerialReadError | SerialWriteError | ResponseTimeoutError;
export type MonitorTransportError = ProtocolFailure | TransportError;

export interface SnapshotRequestOptions {
	readonly timeoutMs?: number;
	readonly onRawText?: (text: string) => void;
}

export interface SnapshotTransport {
	requestSnapshot(
		options?: SnapshotRequestOptions
	): Effect.Effect<RegisterSnapshot, MonitorTransportError>;
}

export function createSerialSnapshotTransport(
	connection: Pick<SerialConnection, 'readText' | 'writeText'>
): SnapshotTransport {
	return {
		requestSnapshot: (options) => requestRegisterSnapshot(connection, options)
	};
}

/** Sends one request and succeeds only after the dump parser emits a complete 256-byte snapshot. */
export function requestRegisterSnapshot(
	connection: Pick<SerialConnection, 'readText' | 'writeText'>,
	options: SnapshotRequestOptions = {}
): Effect.Effect<RegisterSnapshot, ProtocolFailure> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_RESPONSE_TIMEOUT_MS;
	const assembler = new RegisterDumpAssembler();

	const receive: Effect.Effect<RegisterSnapshot, SerialReadError> = Effect.suspend(() =>
		connection.readText.pipe(
			Effect.flatMap((chunk) => {
				options.onRawText?.(chunk);
				const snapshot = assembler.push(chunk)[0];
				return snapshot ? Effect.succeed(snapshot) : receive;
			})
		)
	);

	return connection.writeText(READ_ALL_COMMAND).pipe(
		Effect.zipRight(receive),
		Effect.timeoutFail({
			duration: Duration.millis(timeoutMs),
			onTimeout: () =>
				new ResponseTimeoutError({
					message: `Register response timed out after ${timeoutMs} ms`,
					timeoutMs
				})
		})
	);
}

export class RawLogBuffer {
	private text = '';

	append(chunk: string): string {
		this.text = (this.text + chunk).slice(-MAX_RAW_LOG_CHARS);
		return this.text;
	}

	clear(): string {
		this.text = '';
		return this.text;
	}
}
