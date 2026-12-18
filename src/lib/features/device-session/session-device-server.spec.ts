import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createDeviceSession, type DeviceSession } from './session.svelte';

// The session against the real device server and a TCP OGP peer. It lives in its own file because
// the device answers in real time, so vitest can run it beside the other session tests.

interface RealDeviceStack {
	readonly url: string;
	readonly peerPort: number;
	close(): Promise<void>;
}

/**
 * Starts the real device server and an OGP peer in a Bun child. The peer answers `fpgara` at once
 * and acknowledges each register write after `ackDelayMs`.
 */
function startRealDeviceStack(timeoutMs: number, ackDelayMs: number): Promise<RealDeviceStack> {
	const root = process.cwd();
	const script = `
		import { startDeviceServer } from ${JSON.stringify(resolve(root, 'src/lib/features/device-server/http-server.ts'))};
		import { startMockOgpServer, ackFrame, printFrame, FPGARA_FIXTURE } from ${JSON.stringify(resolve(root, 'tools/ogp-peers.ts'))};
		const peer = startMockOgpServer((command, write) => {
			if (command === 'fpgara') { write(printFrame(1, FPGARA_FIXTURE)); write(ackFrame(1)); return; }
			const match = /^fpgarw 0x([0-9a-f]+) 0x([0-9a-f]+)$/.exec(command);
			if (!match) return;
			setTimeout(() => {
				write(ackFrame(1));
				write(printFrame(1, 'Register 0x' + match[1] + ' = 0x' + match[2]));
			}, ${ackDelayMs});
		});
		const server = startDeviceServer({ host: '127.0.0.1', port: 0, staticDir: null, timeoutMs: ${timeoutMs}, idleTimeoutMs: 30000, force: true, regReadConcurrency: 1, sseHeartbeatMs: 15000, debug: false });
		process.stdout.write(JSON.stringify({ url: server.url, peerPort: peer.port }) + '\\n');
		process.stdin.resume();
		process.stdin.once('end', () => { server.stop(); peer.stop(); process.exit(0); });
	`;
	const child = spawn('bun', ['-e', script], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
	let stderr = '';
	child.stderr.on('data', (chunk: Buffer) => {
		stderr += chunk.toString('utf8');
	});
	const close = (): Promise<void> =>
		new Promise((resolveClose) => {
			if (child.exitCode !== null) return resolveClose();
			child.once('close', () => resolveClose());
			child.stdin.end();
		});
	return new Promise((resolveStack, rejectStack) => {
		let stdout = '';
		child.stdout.on('data', (chunk: Buffer) => {
			stdout += chunk.toString('utf8');
			const newline = stdout.indexOf('\n');
			if (newline === -1) return;
			const ready = JSON.parse(stdout.slice(0, newline)) as { url: string; peerPort: number };
			resolveStack({ ...ready, close });
		});
		child.once('close', (code) =>
			rejectStack(new Error(`device stack exited (${String(code)}): ${stderr}`))
		);
	});
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolveWait) => setTimeout(resolveWait, 10));
	}
	throw new Error('Timed out waiting for condition');
}

const nativeFetch = globalThis.fetch;
const activeSessions: DeviceSession[] = [];
const activeStacks: RealDeviceStack[] = [];

function installRelativeApiFetch(baseUrl: string): void {
	vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
		if (typeof input === 'string' && input.startsWith('/')) {
			return nativeFetch(`${baseUrl}${input}`, init);
		}
		return nativeFetch(input, init);
	});
}

afterEach(async () => {
	while (activeSessions.length > 0) activeSessions.pop()?.dispose();
	while (activeStacks.length > 0) await activeStacks.pop()?.close();
	vi.unstubAllGlobals();
});

it('settles every queued register write the server accepts within its own bound', async () => {
	// The server's OGP timeout is 800 ms and the device answers each write after 720 ms, so
	// every write meets the server's bound. Four writes queue behind each other on one target.
	const stack = await startRealDeviceStack(800, 720);
	activeStacks.push(stack);
	installRelativeApiFetch(stack.url);

	const session = createDeviceSession({
		initialHost: '127.0.0.1',
		initialPort: String(stack.peerPort),
		serial: null
	});
	session.initBrowser();
	activeSessions.push(session);
	session.refresh();
	await waitFor(() => session.loadedTarget !== null && !session.refreshing, 3000);

	const addresses = [0x04, 0x05, 0x06, 0x07];
	const outcomes = await Promise.all(
		addresses.map((address) => session.writeRegister(address, 0xaa, 0xff))
	);

	for (const [index, address] of addresses.entries()) {
		expect(outcomes[index]).toMatchObject({
			status: 'ok',
			address,
			requested: 0xaa,
			reported: 0xaa
		});
		expect(session.frame.read(address)).toBe(0xaa);
		expect(session.hasPendingWrite(address)).toBe(false);
	}
}, 10_000);
