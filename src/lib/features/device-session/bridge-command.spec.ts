import { describe, expect, it } from 'vitest';
import {
	buildBridgeCommand,
	normalizeBridgeWsUrl,
	validateBridgeHost,
	validateBridgeSlot
} from './bridge-command';

describe('validateBridgeHost', () => {
	it.each([
		['192.0.2.10', '192.0.2.10'],
		['  frame-01.lab.local  ', 'frame-01.lab.local'],
		['::1', '::1'],
		['fe80::1', 'fe80::1'],
		['A1-b2.c3', 'A1-b2.c3']
	])('accepts valid host %j', (input, expected) => {
		expect(validateBridgeHost(input)).toBe(expected);
	});

	it.each([
		'',
		'   ',
		'-flag',
		'--host',
		'host name',
		'192.0.2.1;rm -rf /',
		'192.0.2.1&&whoami',
		'$(evil)',
		'`evil`',
		'host/path',
		'host?query=1',
		'...',
		':::',
		'a'.repeat(254)
	])('rejects invalid host %j', (input) => {
		expect(validateBridgeHost(input)).toBeNull();
	});
});

describe('validateBridgeSlot', () => {
	it.each([
		['1', 1],
		[' 12 ', 12],
		['20', 20]
	])('accepts valid slot %j', (input, expected) => {
		expect(validateBridgeSlot(input)).toBe(expected);
	});

	it.each(['', ' ', '0', '21', '-1', '+1', '1.5', '1e1', '4a', '999'])(
		'rejects invalid slot %j',
		(input) => {
			expect(validateBridgeSlot(input)).toBeNull();
		}
	);
});

describe('normalizeBridgeWsUrl', () => {
	it('preserves ws/wss host, port, and path while stripping query, hash, and userinfo', () => {
		expect(normalizeBridgeWsUrl('ws://127.0.0.1:8765')).toBe('ws://127.0.0.1:8765');
		expect(normalizeBridgeWsUrl('  ws://127.0.0.1:8765/?token=secret#frag  ')).toBe(
			'ws://127.0.0.1:8765'
		);
		expect(normalizeBridgeWsUrl('wss://user:pass@localhost:9443/bridge?token=abc#top')).toBe(
			'wss://localhost:9443/bridge'
		);
		expect(normalizeBridgeWsUrl('ws://[::1]:8765/?token=leak')).toBe('ws://[::1]:8765');
	});

	it.each(['', 'http://127.0.0.1:8765', 'https://example.com', 'not-a-url', 'ws://'])(
		'rejects invalid bridge URL %j',
		(input) => {
			expect(normalizeBridgeWsUrl(input)).toBeNull();
		}
	);
});

describe('buildBridgeCommand', () => {
	it('builds the exact curl + bun invocation from root, subpath, and no-trailing-slash URLs', () => {
		expect(buildBridgeCommand('192.0.2.5', '4', 'https://lomzem.github.io/regmon/')).toBe(
			'curl -fsSLo regmon-bridge.js https://lomzem.github.io/regmon/bridge.js && bun regmon-bridge.js --host 192.0.2.5 --slot 4'
		);
		expect(buildBridgeCommand('192.0.2.5', '4', 'https://lomzem.github.io/regmon')).toBe(
			'curl -fsSLo regmon-bridge.js https://lomzem.github.io/regmon/bridge.js && bun regmon-bridge.js --host 192.0.2.5 --slot 4'
		);
		expect(buildBridgeCommand('192.0.2.5', '4', 'https://lomzem.github.io', '/regmon')).toBe(
			'curl -fsSLo regmon-bridge.js https://lomzem.github.io/regmon/bridge.js && bun regmon-bridge.js --host 192.0.2.5 --slot 4'
		);
		expect(buildBridgeCommand('  frame.local ', ' 20 ', 'http://localhost:5173/')).toBe(
			'curl -fsSLo regmon-bridge.js http://localhost:5173/bridge.js && bun regmon-bridge.js --host frame.local --slot 20'
		);
		expect(buildBridgeCommand('192.0.2.5', '4', 'http://127.0.0.1:4173/')).toBe(
			'curl -fsSLo regmon-bridge.js http://127.0.0.1:4173/bridge.js && bun regmon-bridge.js --host 192.0.2.5 --slot 4'
		);
	});

	it('appends --allow-origin for non-default fork or custom origins', () => {
		expect(
			buildBridgeCommand('192.0.2.5', '4', 'https://fork-user.github.io/regmon', '/regmon')
		).toBe(
			'curl -fsSLo regmon-bridge.js https://fork-user.github.io/regmon/bridge.js && bun regmon-bridge.js --host 192.0.2.5 --slot 4 --allow-origin https://fork-user.github.io'
		);
		expect(buildBridgeCommand('192.0.2.5', '4', 'https://console.lab.example/')).toBe(
			'curl -fsSLo regmon-bridge.js https://console.lab.example/bridge.js && bun regmon-bridge.js --host 192.0.2.5 --slot 4 --allow-origin https://console.lab.example'
		);
	});

	it('returns null when host, slot, or base URL is invalid', () => {
		expect(buildBridgeCommand('', '4', 'https://lomzem.github.io/regmon/')).toBeNull();
		expect(buildBridgeCommand('192.0.2.5', '21', 'https://lomzem.github.io/regmon/')).toBeNull();
		expect(buildBridgeCommand('192.0.2.5;id', '4', 'https://lomzem.github.io/regmon/')).toBeNull();
		expect(buildBridgeCommand('192.0.2.5', '4', 'not-a-base-url')).toBeNull();
	});
});
