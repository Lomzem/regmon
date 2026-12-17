/// <reference types="bun" />
import { existsSync, readFileSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { Either } from 'effect';
import { chromium, type Browser } from 'playwright';
import { HEADER_SNAPSHOT_SEQ } from '../src/lib/contracts/device-api';
import { RegisterDumpAssembler } from '../src/lib/contracts/register-dump';
import { bytesToHex, formatHexByte } from '../src/lib/contracts/register-values';
import {
	OGP_CONTROLLER_ADDR,
	OGP_KIND_ADMISSION_REQ,
	OGP_KIND_ADMISSION_RES,
	OGP_KIND_COMMAND_ACK,
	OGP_KIND_COMMAND_REQ,
	OGP_KIND_PRINT,
	OgpFrameDecoder,
	encodeOgpFrame
} from '../src/lib/features/device-server/ogp';

const ROOT_DIR = resolve(process.cwd());
const SERVER_BUNDLE_PATH = join(ROOT_DIR, 'dist', 'server.js');
const BUILD_DIR = join(ROOT_DIR, 'build');
const FPGARA_FIXTURE = readFileSync(join(ROOT_DIR, 'examples', 'fpgara_output.txt'), 'utf8');
const FPGARA_EXPECTED_BYTES = new RegisterDumpAssembler().push(FPGARA_FIXTURE)[0];
const FPGARA_EXPECTED_HEX = bytesToHex(FPGARA_EXPECTED_BYTES);
const REG_READ_BYTES = Uint8Array.from({ length: 256 }, (_, index) => ((index * 7) ^ 0x5a) & 0xff);
const REG_READ_EXPECTED_HEX = bytesToHex(REG_READ_BYTES);

interface MockSocketData {
	readonly decoder: OgpFrameDecoder;
}

interface MockOgpTargetServer {
	readonly port: number;
	readonly commands: string[];
	readonly connectionCount: () => number;
	readonly stop: () => void;
}

function peerFrame(source: number, kind: number, payload: Uint8Array): Uint8Array {
	const frame = Either.getOrThrow(encodeOgpFrame(1, kind, payload));
	frame[4] = source & 0xff;
	return frame;
}

function printFrame(slot: number, text: string): Uint8Array {
	const encoded = new TextEncoder().encode(text);
	const payload = new Uint8Array(encoded.length + 1);
	payload.set(encoded, 0);
	return peerFrame(OGP_CONTROLLER_ADDR + slot, OGP_KIND_PRINT, payload);
}

function ackFrame(slot: number, code = 0): Uint8Array {
	return peerFrame(OGP_CONTROLLER_ADDR + slot, OGP_KIND_COMMAND_ACK, new Uint8Array([code]));
}

function admissionOkFrame(): Uint8Array {
	return peerFrame(
		OGP_CONTROLLER_ADDR,
		OGP_KIND_ADMISSION_RES,
		new Uint8Array([0, 0xff, 3, 2, 0, 1])
	);
}

function ensureBuildArtifacts(): { readonly bundleBytes: number; readonly indexBrBytes: number } {
	const indexHtml = join(BUILD_DIR, 'index.html');
	const indexBr = join(BUILD_DIR, 'index.html.br');
	if (!existsSync(SERVER_BUNDLE_PATH) || !existsSync(indexHtml) || !existsSync(indexBr)) {
		const build = Bun.spawnSync(['bun', 'run', 'build'], {
			cwd: ROOT_DIR,
			stdout: 'pipe',
			stderr: 'pipe'
		});
		if (build.exitCode !== 0) {
			throw new Error(`bun run build failed:\n${build.stderr.toString()}`);
		}
	}
	const bundleBytes = statSync(SERVER_BUNDLE_PATH).size;
	const indexBrBytes = statSync(indexBr).size;
	if (bundleBytes <= 0 || indexBrBytes <= 0) {
		throw new Error('Build artifacts are empty');
	}
	return { bundleBytes, indexBrBytes };
}

function startMockOgpServer(
	onCommand: (commandText: string, write: (bytes: Uint8Array) => void) => void
): MockOgpTargetServer {
	let tcpConnections = 0;
	const commands: string[] = [];

	const listener = Bun.listen<MockSocketData>({
		hostname: '127.0.0.1',
		port: 0,
		socket: {
			binaryType: 'uint8array',
			open(socket) {
				tcpConnections += 1;
				socket.data = { decoder: new OgpFrameDecoder() };
			},
			data(socket, chunk) {
				const decoded = socket.data.decoder.push(chunk);
				if (Either.isLeft(decoded)) return;
				for (const message of decoded.right) {
					if (message.kind === OGP_KIND_ADMISSION_REQ) {
						socket.write(admissionOkFrame());
						continue;
					}
					if (message.kind !== OGP_KIND_COMMAND_REQ) continue;
					const end = message.payload[message.payload.length - 1] === 0 ? -1 : undefined;
					const commandText = new TextDecoder().decode(message.payload.slice(0, end));
					commands.push(commandText);
					onCommand(commandText, (bytes) => {
						socket.write(bytes);
					});
				}
			}
		}
	});

	return {
		port: listener.port,
		commands,
		connectionCount: () => tcpConnections,
		stop: () => listener.stop(true)
	};
}

function startFpgaraMock(slot: number, delayMs = 0): MockOgpTargetServer {
	const splitAt = Math.floor(FPGARA_FIXTURE.length / 2);
	return startMockOgpServer((_commandText, write) => {
		const sendDump = (): void => {
			write(printFrame(slot, FPGARA_FIXTURE.slice(0, splitAt)));
			write(printFrame(slot, FPGARA_FIXTURE.slice(splitAt)));
			write(ackFrame(slot, 0));
		};
		if (delayMs > 0) {
			setTimeout(sendDump, delayMs);
			return;
		}
		sendDump();
	});
}

function formatHexDump(bytes: Uint8Array): string {
	return Array.from({ length: 16 }, (_, row) => {
		const offset = row * 16;
		const cells = Array.from({ length: 16 }, (_, col) =>
			formatHexByte(bytes[offset + col]).toLowerCase()
		).join(' ');
		return `${offset.toString(16).padStart(2, '0')}: ${cells}\n`;
	}).join('');
}

function startWritableMock(slot: number): MockOgpTargetServer {
	const bytes = FPGARA_EXPECTED_BYTES.slice();
	return startMockOgpServer((commandText, write) => {
		const writeMatch = /^fpgarw 0x([0-9a-f]+) 0x([0-9a-f]+)$/i.exec(commandText);
		if (writeMatch) {
			const addr = Number.parseInt(writeMatch[1], 16) & 0xff;
			const value = Number.parseInt(writeMatch[2], 16) & 0xff;
			bytes[addr] = value;
			write(
				printFrame(
					slot,
					`Register 0x${addr.toString(16)} = 0x${formatHexByte(value).toLowerCase()}`
				)
			);
			write(ackFrame(slot, 0));
			return;
		}
		if (commandText === 'fpgara') {
			write(printFrame(slot, formatHexDump(bytes)));
			write(ackFrame(slot, 0));
		}
	});
}

function startRegReadMock(slot: number): MockOgpTargetServer {
	return startMockOgpServer((commandText, write) => {
		if (commandText === 'fpgara') {
			write(ackFrame(slot, 0));
			write(printFrame(slot, 'Unrecognized input: fpgara'));
			write(printFrame(slot, 'type "help" for list of available commands'));
			return;
		}
		const match = /^fpgarr 0x([0-9a-f]+)$/.exec(commandText);
		if (!match) return;
		const addr = Number.parseInt(match[1], 16);
		write(
			printFrame(
				slot,
				`Register 0x${addr.toString(16)} = 0x${formatHexByte(REG_READ_BYTES[addr]).toLowerCase()}`
			)
		);
		write(ackFrame(slot, 0));
	});
}

async function readReadyUrl(stream: ReadableStream<Uint8Array>): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffer = '';

	const timer = setTimeout(() => {
		void reader.cancel();
	}, 5_000);

	for (;;) {
		const step = await reader.read();
		if (step.done) break;
		buffer += decoder.decode(step.value, { stream: true });
		const match = /^READY\s+(http:\/\/127\.0\.0\.1:\d+)/m.exec(buffer);
		if (match) {
			clearTimeout(timer);
			void reader.cancel();
			return match[1];
		}
	}

	clearTimeout(timer);
	throw new Error(`Server did not emit READY URL; output=${JSON.stringify(buffer)}`);
}

function sendRawHttp(port: number, rawRequest: string): Promise<string> {
	return new Promise((resolveResp, rejectResp) => {
		const socket = connect({ host: '127.0.0.1', port });
		let data = '';
		socket.on('connect', () => {
			socket.write(rawRequest);
		});
		socket.on('data', (chunk: Buffer) => {
			data += chunk.toString('utf8');
			socket.end();
		});
		socket.on('end', () => resolveResp(data));
		socket.on('error', rejectResp);
	});
}

function assertCondition(condition: boolean, message: string): void {
	if (!condition) throw new Error(message);
}

async function verifyStaticAndHealth(serverUrl: string, serverPort: number): Promise<void> {
	const health = await fetch(`${serverUrl}/api/health`);
	assertCondition(health.status === 200, `Expected /api/health 200, got ${health.status}`);
	const healthJson = (await health.json()) as {
		readonly ok?: boolean;
		readonly writable?: boolean;
	};
	assertCondition(
		healthJson.ok === true && healthJson.writable === true,
		`Expected /api/health { ok: true, writable: true }, got ${JSON.stringify(healthJson)}`
	);

	const healthCli = Bun.spawnSync(
		['bun', SERVER_BUNDLE_PATH, '--healthcheck', '--port', String(serverPort)],
		{ cwd: ROOT_DIR, stdout: 'ignore', stderr: 'ignore' }
	);
	assertCondition(
		healthCli.exitCode === 0,
		`Expected --healthcheck exit 0, got ${healthCli.exitCode}`
	);

	const rootBr = await fetch(`${serverUrl}/`, { headers: { 'Accept-Encoding': 'br, gzip' } });
	assertCondition(rootBr.status === 200, `Expected GET / 200, got ${rootBr.status}`);
	assertCondition(
		rootBr.headers.get('content-encoding') === 'br',
		`Expected Content-Encoding: br on /, got ${String(rootBr.headers.get('content-encoding'))}`
	);
	const etag = rootBr.headers.get('etag');
	assertCondition(etag !== null && etag.length > 0, 'Expected ETag on /');

	const notModified = await fetch(`${serverUrl}/`, {
		headers: { 'Accept-Encoding': 'br, gzip', 'If-None-Match': etag ?? '' }
	});
	assertCondition(
		notModified.status === 304,
		`Expected 304 on conditional GET /, got ${notModified.status}`
	);

	const rawTraversal = await sendRawHttp(
		serverPort,
		'GET /../package.json HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'
	);
	assertCondition(
		rawTraversal.startsWith('HTTP/1.1 400') || rawTraversal.startsWith('HTTP/1.1 404'),
		`Expected 400 or 404 on traversal, got ${rawTraversal.slice(0, 40)}`
	);
}

async function verifyOgpSnapshots(
	serverUrl: string,
	fpgaraPeer: MockOgpTargetServer,
	regReadPeer: MockOgpTargetServer,
	coalescePeer: MockOgpTargetServer
): Promise<{
	readonly fpgaraMs: readonly number[];
	readonly fallbackMs: number;
	readonly cachedRegReadMs: number;
}> {
	// Slot 1: 3 sequential fpgara snapshots reuse 1 TCP connection
	const fpgaraUrl = `${serverUrl}/api/snapshot?host=127.0.0.1&port=${fpgaraPeer.port}&slot=1&fresh=1`;
	const fpgaraMs: number[] = [];
	for (let index = 1; index <= 3; index += 1) {
		const startedAt = performance.now();
		const res = await fetch(fpgaraUrl);
		const body = new Uint8Array(await res.arrayBuffer());
		fpgaraMs.push(performance.now() - startedAt);
		assertCondition(res.status === 200, `Slot 1 snapshot ${index} failed: ${res.status}`);
		assertCondition(
			bytesToHex(body) === FPGARA_EXPECTED_HEX,
			`Slot 1 snapshot ${index} byte mismatch`
		);
	}
	assertCondition(
		fpgaraPeer.connectionCount() === 1,
		`Expected 1 TCP connection for Slot 1, observed ${fpgaraPeer.connectionCount()}`
	);

	// Slot 14: non-fpgara fallback < 500ms, then cached reg-read with ZERO fpgara commands
	const slot14Url = `${serverUrl}/api/snapshot?host=127.0.0.1&port=${regReadPeer.port}&slot=14&fresh=1`;
	const fallbackStart = performance.now();
	const firstReg = await fetch(slot14Url);
	const firstRegBody = new Uint8Array(await firstReg.arrayBuffer());
	const fallbackMs = performance.now() - fallbackStart;
	assertCondition(firstReg.status === 200, `Slot 14 first snapshot failed: ${firstReg.status}`);
	assertCondition(
		bytesToHex(firstRegBody) === REG_READ_EXPECTED_HEX,
		'Slot 14 first snapshot byte mismatch'
	);
	assertCondition(
		fallbackMs < 500,
		`Expected Slot 14 fallback < 500ms, took ${fallbackMs.toFixed(1)}ms`
	);

	const commandsBeforeSecond = regReadPeer.commands.length;
	const cachedStart = performance.now();
	const secondReg = await fetch(slot14Url);
	const secondRegBody = new Uint8Array(await secondReg.arrayBuffer());
	const cachedRegReadMs = performance.now() - cachedStart;
	assertCondition(secondReg.status === 200, `Slot 14 second snapshot failed: ${secondReg.status}`);
	assertCondition(
		bytesToHex(secondRegBody) === REG_READ_EXPECTED_HEX,
		'Slot 14 second snapshot byte mismatch'
	);
	const secondCommands = regReadPeer.commands.slice(commandsBeforeSecond);
	assertCondition(
		!secondCommands.includes('fpgara'),
		`Expected zero fpgara commands on cached Slot 14 read, saw ${secondCommands.filter((c) => c === 'fpgara').length}`
	);

	// Multi-coworker coalescing: 5 concurrent fresh=1 requests -> 1 OGP acquisition
	const coalesceUrl = `${serverUrl}/api/snapshot?host=127.0.0.1&port=${coalescePeer.port}&slot=5&fresh=1`;
	const responses = await Promise.all(Array.from({ length: 5 }, () => fetch(coalesceUrl)));
	const coalescedSeq = responses[0]?.headers.get(HEADER_SNAPSHOT_SEQ) ?? null;
	assertCondition(
		coalescedSeq !== null && Number.parseInt(coalescedSeq, 10) >= 1,
		`Expected valid coalesced seq, got ${String(coalescedSeq)}`
	);
	for (const res of responses) {
		assertCondition(res.status === 200, `Coalesced snapshot failed: ${res.status}`);
		assertCondition(
			res.headers.get(HEADER_SNAPSHOT_SEQ) === coalescedSeq,
			`Expected shared coalesced seq ${String(coalescedSeq)}, got ${String(res.headers.get(HEADER_SNAPSHOT_SEQ))}`
		);
		const bytes = new Uint8Array(await res.arrayBuffer());
		assertCondition(bytesToHex(bytes) === FPGARA_EXPECTED_HEX, 'Coalesced byte mismatch');
	}
	assertCondition(
		coalescePeer.connectionCount() === 1 && coalescePeer.commands.length === 1,
		`Expected 1 TCP connection and 1 hardware acquisition for 5 concurrent requests, saw conns=${coalescePeer.connectionCount()} cmds=${coalescePeer.commands.length}`
	);

	return { fpgaraMs, fallbackMs, cachedRegReadMs };
}

async function verifyOgpWrites(serverUrl: string, writePeer: MockOgpTargetServer): Promise<number> {
	const startedAt = performance.now();
	const writeRes = await fetch(`${serverUrl}/api/write`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			host: '127.0.0.1',
			port: writePeer.port,
			slot: 2,
			address: 0x05,
			value: 0xab
		})
	});
	const writeMs = performance.now() - startedAt;
	assertCondition(writeRes.status === 200, `Expected POST /api/write 200, got ${writeRes.status}`);
	const writeJson = (await writeRes.json()) as {
		readonly address?: number;
		readonly requested?: number;
		readonly reported?: number;
		readonly seq?: number;
		readonly at?: number;
	};
	assertCondition(
		writeJson.address === 5 &&
			writeJson.requested === 0xab &&
			writeJson.reported === 0xab &&
			typeof writeJson.seq === 'number' &&
			writeJson.seq >= 1,
		`Unexpected write result: ${JSON.stringify(writeJson)}`
	);

	const readbackRes = await fetch(
		`${serverUrl}/api/snapshot?host=127.0.0.1&port=${writePeer.port}&slot=2&fresh=1`
	);
	assertCondition(readbackRes.status === 200, `Expected readback 200, got ${readbackRes.status}`);
	const readbackBytes = new Uint8Array(await readbackRes.arrayBuffer());
	assertCondition(
		readbackBytes[0x05] === 0xab,
		`Expected readback byte[0x05] === 0xAB, got 0x${formatHexByte(readbackBytes[0x05] ?? 0)}`
	);

	const csrfRes = await fetch(`${serverUrl}/api/write`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Origin: 'https://evil.example'
		},
		body: JSON.stringify({
			host: '127.0.0.1',
			port: writePeer.port,
			slot: 2,
			address: 0x05,
			value: 0x00
		})
	});
	assertCondition(
		csrfRes.status === 403,
		`Expected foreign Origin POST /api/write 403, got ${csrfRes.status}`
	);
	return writeMs;
}

interface ProductionHydrationMetrics {
	readonly cls: number | null;
	readonly shifts: readonly string[];
	readonly cellCount: number;
	readonly inspectorText: string;
	readonly hasSettingsToggle: boolean;
}

const HYDRATION_CLS_INIT_SCRIPT = `(() => {
	window.__regmonCls = 0;
	window.__regmonShifts = [];
	const obs = new PerformanceObserver((list) => {
		for (const entry of list.getEntries()) {
			if (!entry.hadRecentInput) {
				window.__regmonCls += entry.value;
				window.__regmonShifts.push(entry.value.toFixed(6));
			}
		}
	});
	obs.observe({ type: 'layout-shift', buffered: true });
})();`;

async function verifyViewportHydrationCls(
	browser: Browser,
	serverUrl: string,
	viewport: { readonly width: number; readonly height: number }
): Promise<void> {
	const context = await browser.newContext({ viewport });
	await (async () => {
		const page = await context.newPage();
		const errors: string[] = [];
		page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
		page.on('console', (msg) => {
			if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
		});

		await page.addInitScript(HYDRATION_CLS_INIT_SCRIPT);
		await page.goto(serverUrl, { waitUntil: 'networkidle' });
		await page.waitForSelector('[data-testid="register-grid"]');

		await page.evaluate(async () => {
			await document.fonts.ready;
			await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
		});

		await page.click('[data-register-address="5"]');
		await page.evaluate(
			() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
		);

		const metrics = await page.evaluate((): ProductionHydrationMetrics => {
			const w = window as unknown as {
				readonly __regmonCls?: number;
				readonly __regmonShifts?: readonly string[];
			};
			const cells = document.querySelectorAll('[data-register-address]').length;
			const inspector =
				document.querySelector('[data-testid="register-inspector"]')?.textContent ?? '';
			const hasSettingsToggle = document.querySelector('[data-testid="settings-toggle"]') !== null;
			return {
				cls: typeof w.__regmonCls === 'number' ? w.__regmonCls : null,
				shifts: Array.isArray(w.__regmonShifts) ? w.__regmonShifts : [],
				cellCount: cells,
				inspectorText: inspector,
				hasSettingsToggle
			};
		});

		const label = `${viewport.width}x${viewport.height}`;
		assertCondition(errors.length === 0, `${label} browser errors: ${errors.join('; ')}`);
		assertCondition(
			metrics.cellCount === 256,
			`${label}: expected 256 register cells, got ${metrics.cellCount}`
		);
		assertCondition(
			metrics.inspectorText.includes('0x05'),
			`${label}: expected hydrated click on 0x05 to update inspector`
		);
		assertCondition(
			metrics.hasSettingsToggle,
			`${label}: expected Settings toggle mounted in header`
		);
		assertCondition(
			typeof metrics.cls === 'number',
			`${label}: expected CLS init script to report a number, got ${String(metrics.cls)}`
		);
		assertCondition(
			metrics.cls === 0,
			`${label}: expected production hydration CLS === 0, got ${String(metrics.cls)} (shifts=${metrics.shifts.join(',')})`
		);
	})().finally(() => context.close());
}

async function verifyProductionHydrationCls(serverUrl: string): Promise<void> {
	const browser = await chromium.launch({ headless: true });
	await (async () => {
		await Promise.all([
			verifyViewportHydrationCls(browser, serverUrl, { width: 1024, height: 768 }),
			verifyViewportHydrationCls(browser, serverUrl, { width: 1280, height: 720 }),
			verifyViewportHydrationCls(browser, serverUrl, { width: 1440, height: 900 }),
			verifyViewportHydrationCls(browser, serverUrl, { width: 1920, height: 1080 })
		]);
	})().finally(() => browser.close());
}

async function runSmoke(): Promise<void> {
	const { bundleBytes, indexBrBytes } = ensureBuildArtifacts();
	const fpgaraPeer = startFpgaraMock(1);
	const writePeer = startWritableMock(2);
	const regReadPeer = startRegReadMock(14);
	const coalescePeer = startFpgaraMock(5, 40);

	const child = Bun.spawn(
		['bun', SERVER_BUNDLE_PATH, '--host', '127.0.0.1', '--port', '0', '--static-dir', BUILD_DIR],
		{
			cwd: ROOT_DIR,
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe'
		}
	);

	const cleanup = async (): Promise<void> => {
		if (child.exitCode === null) {
			child.kill('SIGTERM');
			await child.exited;
		}
		fpgaraPeer.stop();
		writePeer.stop();
		regReadPeer.stop();
		coalescePeer.stop();
	};

	await (async () => {
		const serverUrl = await readReadyUrl(child.stdout);
		const serverPort = Number.parseInt(new URL(serverUrl).port, 10);

		await verifyStaticAndHealth(serverUrl, serverPort);
		const timing = await verifyOgpSnapshots(serverUrl, fpgaraPeer, regReadPeer, coalescePeer);
		const writeMs = await verifyOgpWrites(serverUrl, writePeer);
		await verifyProductionHydrationCls(serverUrl);

		child.kill('SIGTERM');
		const exitCode = await child.exited;
		if (exitCode !== 0) {
			const stderr = await new Response(child.stderr).text();
			throw new Error(`Server exited with code ${exitCode}: ${stderr}`);
		}

		const bundleKb = (bundleBytes / 1024).toFixed(1);
		const htmlBrKb = (indexBrBytes / 1024).toFixed(1);
		const fpgaraList = timing.fpgaraMs.map((ms) => `${ms.toFixed(1)}ms`).join(', ');
		console.log(
			`smoke:server passed | server.js=${bundleKb}KB | index.html.br=${htmlBrKb}KB | slot1=[${fpgaraList}] | slot2Write=${writeMs.toFixed(1)}ms | slot14Fallback=${timing.fallbackMs.toFixed(1)}ms | slot14Cached=${timing.cachedRegReadMs.toFixed(1)}ms | hydrationCLS=0(1024x768,1280x720,1440x900,1920x1080)`
		);
	})().finally(cleanup);
}

void runSmoke().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exit(1);
});
