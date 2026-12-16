import { Either } from 'effect';
import { describe, expect, it } from 'vitest';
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
	isAdmissionResponse,
	parseAckPayload,
	validateHandshakePayload
} from './ogp';

function peerFrame(source: number, kind: number, payload: Uint8Array): Uint8Array {
	const frame = Either.getOrThrow(encodeOgpFrame(1, kind, payload));
	frame[4] = source & 0xff;
	return frame;
}

describe('OGP binary codec', () => {
	it('encodes admission handshake and command frames with exact wire bytes', () => {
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

		const command = Either.getOrThrow(encodeCommandFrame(3, 'fpgara'));
		expect(Array.from(command.slice(0, 4))).toEqual(Array.from(OGP_SYNC));
		expect(Array.from(command.slice(4, 9))).toEqual([
			0,
			OGP_CONTROLLER_ADDR + 3,
			OGP_KIND_COMMAND_REQ,
			0,
			7
		]);
		expect(Array.from(command.slice(9))).toEqual([0x66, 0x70, 0x67, 0x61, 0x72, 0x61, 0x00]);
	});

	it('preserves boundaries across every byte split and joined frames', () => {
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
			expect(decoded[0].source).toBe(0x13);
			expect(decoded[0].kind).toBe(OGP_KIND_PRINT);
			expect(Array.from(decoded[0].payload)).toEqual(
				Array.from(new TextEncoder().encode('value\0'))
			);
			expect(decoded[1].kind).toBe(OGP_KIND_COMMAND_ACK);
			expect(Array.from(decoded[1].payload)).toEqual([0]);
		}
	});

	it('rejects corrupt sync bytes, oversized payloads, and invalid commands', () => {
		const badSync = new OgpFrameDecoder().push(new Uint8Array([0, 0, 0, 0]));
		expect(Either.isLeft(badSync)).toBe(true);
		if (Either.isLeft(badSync)) expect(badSync.left.code).toBe('protocol');

		const oversized = peerFrame(0x13, OGP_KIND_PRINT, new Uint8Array(0));
		oversized[7] = (8193 >> 8) & 0xff;
		oversized[8] = 8193 & 0xff;
		const oversizedResult = new OgpFrameDecoder().push(oversized);
		expect(Either.isLeft(oversizedResult)).toBe(true);
		if (Either.isLeft(oversizedResult)) expect(oversizedResult.left.code).toBe('protocol');

		expect(Either.isLeft(encodeOgpFrame(0x13, 0, new Uint8Array(8193)))).toBe(true);
		expect(Either.isLeft(encodeCommandFrame(46, 'fpgara'))).toBe(true);
		expect(Either.isLeft(encodeCommandFrame(3, ''))).toBe(true);
		expect(Either.isLeft(encodeCommandFrame(3, 'a\0b'))).toBe(true);
		expect(Either.isLeft(encodeCommandFrame(3, 'x'.repeat(260)))).toBe(true);
	});

	it('validates admission handshake, revocation, ACK, and UTF-8 NUL print payloads', () => {
		const okPayload = new Uint8Array([0, 0xff, 3, 2, 0, 1]);
		expect(
			isAdmissionResponse({
				source: OGP_CONTROLLER_ADDR,
				kind: OGP_KIND_ADMISSION_RES,
				payload: okPayload
			})
		).toBe(true);
		expect(Either.isRight(validateHandshakePayload(okPayload))).toBe(true);

		const capacityRefusal = new Uint8Array([0, 0xff, 3, 6, 0, 0, 0, 0, 0, 0]);
		const refused = validateHandshakePayload(capacityRefusal, false);
		expect(Either.isLeft(refused)).toBe(true);
		if (Either.isLeft(refused)) {
			expect(refused.left.code).toBe('refused');
			expect(refused.left.message).toContain('no connection available');
		}

		const revoked = validateHandshakePayload(capacityRefusal, true);
		expect(Either.isLeft(revoked)).toBe(true);
		if (Either.isLeft(revoked)) {
			expect(revoked.left.code).toBe('revoked');
		}

		const malformedHandshake = validateHandshakePayload(new Uint8Array([0, 0xff, 3, 9, 0, 1]));
		expect(Either.isLeft(malformedHandshake)).toBe(true);
		if (Either.isLeft(malformedHandshake)) expect(malformedHandshake.left.code).toBe('protocol');

		expect(Either.isRight(parseAckPayload(new Uint8Array([0])))).toBe(true);
		const nackUnsupported = parseAckPayload(new Uint8Array([1]));
		expect(Either.isLeft(nackUnsupported)).toBe(true);
		if (Either.isLeft(nackUnsupported)) expect(nackUnsupported.left.code).toBe('nack');

		const nackCode = parseAckPayload(new Uint8Array([7]));
		expect(Either.isLeft(nackCode)).toBe(true);
		if (Either.isLeft(nackCode)) expect(nackCode.left.code).toBe('nack');

		const badAck = parseAckPayload(new Uint8Array([0, 0]));
		expect(Either.isLeft(badAck)).toBe(true);
		if (Either.isLeft(badAck)) expect(badAck.left.code).toBe('protocol');

		expect(Either.getOrThrow(decodePrintPayload(new TextEncoder().encode('hello\0')))).toBe(
			'hello'
		);
		for (const bad of [
			new TextEncoder().encode('missing-nul'),
			new TextEncoder().encode('a\0b\0'),
			new Uint8Array([0xff, 0x00])
		]) {
			const result = decodePrintPayload(bad);
			expect(Either.isLeft(result)).toBe(true);
			if (Either.isLeft(result)) expect(result.left.code).toBe('protocol');
		}
	});
});
