import { Effect, Either } from 'effect';
import { describe, expect, it } from 'vitest';
import { SerialReadError } from '$lib/serial/errors';
import { RawLogBuffer, requestRegisterSnapshot } from './protocol';

function dump(): string {
	return Array.from({ length: 16 }, (_, row) => {
		const offset = row * 16;
		const bytes = Array.from({ length: 16 }, (_, column) =>
			((offset + column) & 0xff).toString(16).padStart(2, '0')
		).join(' ');
		return `${offset.toString(16).padStart(2, '0')}: ${bytes}\r\n`;
	}).join('');
}

describe('requestRegisterSnapshot', () => {
	it('writes the command, forwards raw text, and ignores noise and chunk boundaries', async () => {
		const firstChunk = 'noise\r\n' + dump().slice(0, 100);
		const secondChunk = dump().slice(100);
		const chunks = [firstChunk, secondChunk];
		const writes: string[] = [];
		const observedRaw: string[] = [];
		const connection = {
			get readText() {
				const chunk = chunks.shift();
				return chunk === undefined
					? Effect.fail(new SerialReadError({ message: 'unexpected read' }))
					: Effect.succeed(chunk);
			},
			writeText(text: string) {
				writes.push(text);
				return Effect.void;
			}
		};

		const snapshot = await Effect.runPromise(
			requestRegisterSnapshot(connection, {
				onRawText: (text) => observedRaw.push(text)
			})
		);
		expect(writes).toEqual(['r 1 1\r\n']);
		expect(observedRaw).toEqual([firstChunk, secondChunk]);
		expect(snapshot).toEqual(Uint8Array.from({ length: 256 }, (_, index) => index));
	});

	it('times out when writing the command stalls', async () => {
		const connection = {
			readText: Effect.never,
			writeText: () => Effect.never
		};

		const result = await Effect.runPromise(
			Effect.either(requestRegisterSnapshot(connection, { timeoutMs: 10 }))
		);

		expect(Either.isLeft(result)).toBe(true);
		if (Either.isLeft(result)) {
			expect(result.left).toMatchObject({
				_tag: 'ResponseTimeoutError',
				timeoutMs: 10
			});
		}
	});
});

describe('RawLogBuffer', () => {
	it('retains only the last 32,768 characters and resets on clear', () => {
		const log = new RawLogBuffer();
		const prefix = 'a'.repeat(32_000);
		const suffix = 'b'.repeat(1_000);

		expect(log.append(prefix)).toHaveLength(32_000);
		const capped = log.append(suffix);
		expect(capped).toHaveLength(32_768);
		expect(capped.startsWith('a'.repeat(31_768))).toBe(true);
		expect(capped.endsWith(suffix)).toBe(true);

		expect(log.clear()).toBe('');
		expect(log.append('fresh')).toBe('fresh');
	});
});
