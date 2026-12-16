import { Duration, Effect } from 'effect';
import { RegisterDumpAssembler } from '$lib/contracts/register-dump';
import {
	SerialTimeoutError,
	type SerialConnection,
	type SerialReadError,
	type SerialWriteError
} from './serial';
import type { SnapshotPayload } from './types';

const READ_ALL_COMMAND = 'r 1 1\r\n';
export const DEFAULT_SERIAL_TIMEOUT_MS = 2_000;

export type SerialSnapshotError = SerialReadError | SerialWriteError | SerialTimeoutError;

export interface SerialSnapshotOptions {
	readonly timeoutMs?: number;
	readonly onRawText?: (text: string) => void;
}

export function requestSerialSnapshot(
	connection: Pick<SerialConnection, 'readText' | 'writeText'>,
	options: SerialSnapshotOptions = {}
): Effect.Effect<SnapshotPayload, SerialSnapshotError> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_SERIAL_TIMEOUT_MS;
	const assembler = new RegisterDumpAssembler({ requireStartRow0: true });
	let raw = '';

	const receive: Effect.Effect<SnapshotPayload, SerialReadError> = Effect.suspend(() =>
		connection.readText.pipe(
			Effect.flatMap((chunk) => {
				raw += chunk;
				options.onRawText?.(chunk);
				const snapshot = assembler.push(chunk)[0];
				return snapshot ? Effect.succeed({ bytes: snapshot, raw }) : receive;
			})
		)
	);

	return connection.writeText(READ_ALL_COMMAND).pipe(
		Effect.zipRight(receive),
		Effect.timeoutFail({
			duration: Duration.millis(timeoutMs),
			onTimeout: () => {
				const receivedRows = assembler.receivedRowCount();
				return new SerialTimeoutError({
					message:
						receivedRows > 0
							? `Incomplete register dump (${receivedRows}/16)`
							: `Serial response timed out after ${timeoutMs} ms`,
					timeoutMs,
					receivedRows
				});
			}
		})
	);
}
