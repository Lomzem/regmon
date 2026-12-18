import { spawn, type ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createDeviceSession, type DeviceSession } from './session.svelte';

// The session against the real device server and TCP OGP peers. The devices answer in real time,
// so these tests live in their own file and run concurrently beside the other session tests.

// Every device answer comes at 0.9 x the server's OGP timeout, so each step meets the server's bound.
const SERVER_TIMEOUT_MS = 800;
const DEVICE_DELAY_MS = 720;
const READY_TIMEOUT_MS = 5000;
const STOP_TIMEOUT_MS = 1000;

interface RealDeviceStack {
	readonly url: string;
	/** Answers each write after the delay. */
	readonly slowPort: number;
	/** Never answers a write to 0x08; answers the handshake of every later connection after the delay. */
	readonly reconnectPort: number;
}

/**
 * Starts the real device server and two OGP peers in a Bun child. `onSpawn` receives the child's
 * stop function as soon as it exists, before readiness.
 */
function startRealDeviceStack(
	onSpawn: (stop: () => Promise<void>) => void
): Promise<RealDeviceStack> {
	const root = process.cwd();
	const script = `
		import { startDeviceServer } from ${JSON.stringify(resolve(root, 'src/lib/features/device-server/http-server.ts'))};
		import { startMockOgpServer, ackFrame, printFrame, FPGARA_FIXTURE } from ${JSON.stringify(resolve(root, 'tools/ogp-peers.ts'))};
		const answer = (ignored) => (command, write) => {
			if (command === 'fpgara') { write(printFrame(1, FPGARA_FIXTURE)); write(ackFrame(1)); return; }
			const match = /^fpgarw 0x([0-9a-f]+) 0x([0-9a-f]+)$/.exec(command);
			if (!match || match[1] === ignored) return;
			setTimeout(() => {
				write(ackFrame(1));
				write(printFrame(1, 'Register 0x' + match[1] + ' = 0x' + match[2]));
			}, ${DEVICE_DELAY_MS});
		};
		const slow = startMockOgpServer(answer(null));
		const reconnect = startMockOgpServer(answer('8'), undefined, {
			admissionDelayMs: (connection) => (connection === 1 ? 0 : ${DEVICE_DELAY_MS})
		});
		const server = startDeviceServer({ host: '127.0.0.1', port: 0, staticDir: null, timeoutMs: ${SERVER_TIMEOUT_MS}, idleTimeoutMs: 30000, force: true, regReadConcurrency: 1, sseHeartbeatMs: 15000, debug: false });
		process.stdout.write(JSON.stringify({ url: server.url, slowPort: slow.port, reconnectPort: reconnect.port }) + '\\n');
		process.stdin.resume();
		process.stdin.once('end', () => { server.stop(); slow.stop(); reconnect.stop(); process.exit(0); });
	`;
	const child = spawn('bun', ['-e', script], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
	// Cleanup is owned from the moment the child exists, so a stalled or failed setup cannot leak it.
	onSpawn(() => stopChild(child));
	let stderr = '';
	child.stderr.on('data', (chunk: Buffer) => {
		stderr += chunk.toString('utf8');
	});
	return new Promise((resolveStack, rejectStack) => {
		const readyTimer = setTimeout(
			() =>
				rejectStack(new Error(`device stack not ready within ${READY_TIMEOUT_MS} ms: ${stderr}`)),
			READY_TIMEOUT_MS
		);
		let stdout = '';
		child.stdout.on('data', (chunk: Buffer) => {
			stdout += chunk.toString('utf8');
			const newline = stdout.indexOf('\n');
			if (newline === -1) return;
			clearTimeout(readyTimer);
			resolveStack(JSON.parse(stdout.slice(0, newline)) as RealDeviceStack);
		});
		child.once('error', (error) => {
			clearTimeout(readyTimer);
			rejectStack(error);
		});
		child.once('exit', (code) => {
			clearTimeout(readyTimer);
			rejectStack(new Error(`device stack exited (${String(code)}): ${stderr}`));
		});
	});
}

/** Asks the child to stop by closing its stdin, and kills it if it has not exited in time. */
function stopChild(child: ChildProcess): Promise<void> {
	return new Promise((resolveStop) => {
		if (child.exitCode !== null || child.signalCode !== null) return resolveStop();
		const killTimer = setTimeout(() => child.kill('SIGKILL'), STOP_TIMEOUT_MS);
		child.once('exit', () => {
			clearTimeout(killTimer);
			resolveStop();
		});
		child.stdin?.end();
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
const sessions: DeviceSession[] = [];
let stack: RealDeviceStack;
let stopStack: () => Promise<void> = () => Promise.resolve();

beforeAll(async () => {
	vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
		if (typeof input === 'string' && input.startsWith('/')) {
			return nativeFetch(`${stack.url}${input}`, init);
		}
		return nativeFetch(input, init);
	});
	stack = await startRealDeviceStack((stop) => {
		stopStack = stop;
	});
});

afterAll(async () => {
	vi.unstubAllGlobals();
	for (const session of sessions) session.dispose();
	await stopStack();
});

async function loadSession(peerPort: number): Promise<DeviceSession> {
	const session = createDeviceSession({
		initialHost: '127.0.0.1',
		initialPort: String(peerPort),
		serial: null
	});
	session.initBrowser();
	sessions.push(session);
	session.refresh();
	await waitFor(() => session.loadedTarget !== null && !session.refreshing, 3000);
	return session;
}

it.concurrent('settles every queued register write the server accepts within its own bound', async () => {
	// Four writes queue behind each other on one target.
	const session = await loadSession(stack.slowPort);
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

it.concurrent('settles queued register writes that wait for a reconnect after a timed-out write', async () => {
	// The device never answers 0x08, so the server times it out and closes the connection. The
	// writes queued behind it then wait for a new connection whose handshake is slow.
	const session = await loadSession(stack.reconnectPort);
	const before = session.frame.read(0x08);
	const timedOut = session.writeRegister(0x08, 0xaa, 0xff);
	await new Promise((resolveWait) => setTimeout(resolveWait, 100));
	const queued = [0x09, 0x0a];
	const outcomes = await Promise.all(
		queued.map((address) => session.writeRegister(address, 0xaa, 0xff))
	);

	await expect(timedOut).resolves.toMatchObject({ status: 'error', error: { code: 'timeout' } });
	expect(session.frame.read(0x08)).toBe(before);
	for (const [index, address] of queued.entries()) {
		expect(outcomes[index]).toMatchObject({ status: 'ok', address, reported: 0xaa });
		expect(session.frame.read(address)).toBe(0xaa);
		expect(session.hasPendingWrite(address)).toBe(false);
	}
}, 10_000);
