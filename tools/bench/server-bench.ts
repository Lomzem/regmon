import http from 'node:http';
import {
	HEADER_SNAPSHOT_SEQ,
	decodeSnapshotBase64,
	decodeSseEvent
} from '../../src/lib/contracts/device-api';
import { Effect, Either } from 'effect';
import {
	computeCpuPercent,
	readProcCpuSample,
	readProcVmRssBytes,
	spawnBuiltDeviceServer,
	type BuildArtifactInfo
} from './mock-servers';
import { startMockOgpPeer, type MockOgpPeerMetrics } from './ogp';
import { checksumBytes, summarize, type NumericSummary } from './stats';

export interface CompactNumericSummary {
	readonly n: number;
	readonly median: number;
	readonly p95: number;
	readonly min: number;
	readonly max: number;
}

export interface ColdStartResult {
	readonly runs: number;
	readonly readyMs: NumericSummary;
	readonly health200Ms: NumericSummary;
	readonly root200Ms: NumericSummary;
}

export interface StaticTtfbResult {
	readonly warmupRuns: number;
	readonly measuredRuns: number;
	readonly wireBytes: number;
	readonly contentEncoding: string | null;
	readonly ttfbMs: NumericSummary;
	readonly totalMs: NumericSummary;
}

export interface ThroughputLevelResult {
	readonly concurrency: number;
	readonly blocks: number;
	readonly durationMs: number;
	readonly elapsedMs: number;
	readonly requests: number;
	readonly errors: number;
	readonly rps: number;
	readonly blockRps: readonly number[];
	readonly rpsMin: number;
	readonly rpsMax: number;
	readonly latencyMs: CompactNumericSummary;
	readonly serverCpuPct: number;
	readonly clientCpuPct: number;
	readonly peakRssBytes: number;
}

export interface FpgaraSnapshotBenchResult {
	readonly warmupRuns: number;
	readonly verifiedSnapshots: number;
	readonly checksumMismatches: number;
	readonly latencyMs: NumericSummary;
	readonly mockPeer: MockOgpPeerMetrics;
}

export interface RegReadColdFallbackResult {
	readonly sessions: number;
	readonly verifiedSnapshots: number;
	readonly checksumMismatches: number;
	readonly fpgaraAttemptsTotal: number;
	readonly fpgarrCommandsTotal: number;
	readonly tcpConnectionsTotal: number;
	readonly latencyMs: NumericSummary;
}

export interface RegReadWarmSweepResult {
	readonly warmupRuns: number;
	readonly verifiedSnapshots: number;
	readonly checksumMismatches: number;
	readonly additionalFpgaraAttempts: number;
	readonly fpgarrCommands: number;
	readonly newTcpConnections: number;
	readonly totalTcpConnections: number;
	readonly latencyMs: NumericSummary;
}

export interface SseFanoutLevelResult {
	readonly clients: number;
	readonly windowMs: number;
	readonly deliveredVerifiedSnapshots: number;
	readonly deliveredTicks: number;
	readonly ogpCommandsIssued: number;
	readonly deliveriesPerOgpCommand: number;
	readonly tcpConnections: number;
	readonly errors: number;
}

export interface SnapshotBurstLevelResult {
	readonly concurrentRequests: number;
	readonly verifiedResponses: number;
	readonly ogpCommandsIssued: number;
	readonly deliveriesPerOgpCommand: number;
	readonly tcpConnections: number;
	readonly errors: number;
	readonly durationMs: number;
}

export interface WirePayloadBytesResult {
	readonly sseTickEventBytes: number;
	readonly sseSnapshotRaw0EventBytes: number;
	readonly sseSnapshotRaw1EventBytes: number;
	readonly apiSnapshot200BodyBytes: number;
	readonly apiSnapshot304BodyBytes: number;
	readonly indexHtmlBytes: number;
	readonly indexHtmlBrBytes: number;
	readonly totalBuildBytes: number;
	readonly serverBundleBytes: number;
	readonly totalDeployBytes: number;
}

export interface ServerMemoryResult {
	readonly idleVmRssBytes: number;
	readonly active10SseVmRssBytes: number;
	readonly peakThroughputVmRssBytes: number;
}

export interface ServerBenchResult {
	readonly serverBundle: string;
	readonly coldStart: ColdStartResult;
	readonly staticTtfb: {
		readonly brotli: StaticTtfbResult;
		readonly identity: StaticTtfbResult;
	};
	readonly staticThroughput: {
		readonly c1: ThroughputLevelResult;
		readonly c8: ThroughputLevelResult;
		readonly c32: ThroughputLevelResult;
	};
	readonly fpgaraFresh: FpgaraSnapshotBenchResult;
	readonly regRead: {
		readonly coldFallback: RegReadColdFallbackResult;
		readonly warmCached: RegReadWarmSweepResult;
	};
	readonly coalescing: {
		readonly sseFanout: readonly SseFanoutLevelResult[];
		readonly snapshotBursts: readonly SnapshotBurstLevelResult[];
	};
	readonly wireBytes: WirePayloadBytesResult;
	readonly memory: ServerMemoryResult;
}

interface RawHttpResponse {
	readonly status: number;
	readonly ttfbMs: number;
	readonly totalMs: number;
	readonly wireBytes: number;
	readonly contentEncoding: string | null;
	readonly etag: string | null;
	readonly body: Buffer;
}

function round3(value: number): number {
	return Math.round(value * 1000) / 1000;
}

function round1(value: number): number {
	return Math.round(value * 10) / 10;
}

function toCompactSummary(samples: readonly number[]): CompactNumericSummary {
	const full = summarize(samples);
	return {
		n: full.n,
		median: full.median,
		p95: full.p95,
		min: full.min,
		max: full.max
	};
}

function httpGetRaw(
	port: number,
	path: string,
	headers: Readonly<Record<string, string>>,
	agent?: http.Agent | false
): Promise<RawHttpResponse> {
	return new Promise((resolveResp, rejectResp) => {
		const startedAt = performance.now();
		let ttfbMs = 0;
		const req = http.request(
			{
				hostname: '127.0.0.1',
				port,
				path,
				method: 'GET',
				headers: { ...headers },
				agent: agent === undefined ? false : agent
			},
			(response) => {
				const chunks: Buffer[] = [];
				let sawFirst = false;
				response.on('data', (chunk: Buffer) => {
					if (!sawFirst) {
						sawFirst = true;
						ttfbMs = performance.now() - startedAt;
					}
					chunks.push(chunk);
				});
				response.on('end', () => {
					const totalMs = performance.now() - startedAt;
					const body = Buffer.concat(chunks);
					const rawEncoding = response.headers['content-encoding'];
					const rawEtag = response.headers.etag;
					resolveResp({
						status: response.statusCode ?? 0,
						ttfbMs: sawFirst ? ttfbMs : totalMs,
						totalMs,
						wireBytes: body.length,
						contentEncoding: typeof rawEncoding === 'string' ? rawEncoding : null,
						etag: typeof rawEtag === 'string' ? rawEtag : null,
						body
					});
				});
			}
		);
		req.on('error', rejectResp);
		req.end();
	});
}

async function measureColdStart(rootDir: string, runs = 10): Promise<ColdStartResult> {
	const readySamples: number[] = [];
	const healthSamples: number[] = [];
	const rootSamples: number[] = [];

	for (let run = 0; run < runs; run += 1) {
		const spawnStart = performance.now();
		const proc = await spawnBuiltDeviceServer(rootDir);
		const [healthRes, rootRes] = await Promise.all([
			httpGetRaw(proc.port, '/api/health', { 'Accept-Encoding': 'identity' }, false).then(
				(res) => ({
					res,
					ms: performance.now() - spawnStart
				})
			),
			httpGetRaw(proc.port, '/', { 'Accept-Encoding': 'br' }, false).then((res) => ({
				res,
				ms: performance.now() - spawnStart
			}))
		]);
		await proc.stop();

		if (healthRes.res.status !== 200) {
			throw new Error(`Cold start /api/health returned ${healthRes.res.status}`);
		}
		if (rootRes.res.status !== 200 || rootRes.res.contentEncoding !== 'br') {
			throw new Error(
				`Cold start / returned status=${rootRes.res.status} encoding=${String(rootRes.res.contentEncoding)}`
			);
		}
		readySamples.push(proc.readyMs);
		healthSamples.push(healthRes.ms);
		rootSamples.push(rootRes.ms);
	}

	return {
		runs,
		readyMs: summarize(readySamples),
		health200Ms: summarize(healthSamples),
		root200Ms: summarize(rootSamples)
	};
}

async function measureStaticTtfb(
	port: number,
	acceptEncoding: 'br' | 'identity',
	expectedBytes: number,
	warmupRuns = 50,
	measuredRuns = 300
): Promise<StaticTtfbResult> {
	const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
	const expectedEncoding = acceptEncoding === 'br' ? 'br' : null;
	const headers = { 'Accept-Encoding': acceptEncoding };

	for (let step = 0; step < warmupRuns; step += 1) {
		const res = await httpGetRaw(port, '/', headers, agent);
		if (res.status !== 200) throw new Error(`Warmup GET / failed with ${res.status}`);
	}

	const ttfbSamples: number[] = [];
	const totalSamples: number[] = [];
	let wireBytes = 0;
	let observedEncoding: string | null = null;

	for (let step = 0; step < measuredRuns; step += 1) {
		const res = await httpGetRaw(port, '/', headers, agent);
		if (
			res.status !== 200 ||
			res.contentEncoding !== expectedEncoding ||
			res.wireBytes !== expectedBytes
		) {
			agent.destroy();
			throw new Error(
				`Static TTFB verification failed: status=${res.status} enc=${String(res.contentEncoding)} bytes=${res.wireBytes} expected=${expectedBytes}`
			);
		}
		wireBytes = res.wireBytes;
		observedEncoding = res.contentEncoding;
		ttfbSamples.push(res.ttfbMs);
		totalSamples.push(res.totalMs);
	}

	agent.destroy();
	return {
		warmupRuns,
		measuredRuns,
		wireBytes,
		contentEncoding: observedEncoding,
		ttfbMs: summarize(ttfbSamples),
		totalMs: summarize(totalSamples)
	};
}

async function runThroughputWorker(
	port: number,
	agent: http.Agent,
	endAtMs: number,
	expectedBytes: number,
	latencies: number[],
	counters: { requests: number; errors: number }
): Promise<void> {
	const headers = { 'Accept-Encoding': 'br' };
	while (performance.now() < endAtMs) {
		const result = await httpGetRaw(port, '/', headers, agent).then(
			(value) => Either.right(value),
			(err: unknown) => Either.left(err)
		);
		if (Either.isLeft(result)) {
			counters.errors += 1;
			continue;
		}
		const res = result.right;
		if (res.status !== 200 || res.contentEncoding !== 'br' || res.wireBytes !== expectedBytes) {
			counters.errors += 1;
			continue;
		}
		counters.requests += 1;
		latencies.push(res.totalMs);
	}
}

interface ThroughputBlockSample {
	readonly elapsedMs: number;
	readonly requests: number;
	readonly errors: number;
	readonly rps: number;
	readonly latencies: readonly number[];
	readonly serverCpuPct: number;
	readonly clientCpuPct: number;
	readonly peakRssBytes: number;
}

async function warmupThroughputLevel(
	port: number,
	concurrency: number,
	expectedBytes: number,
	durationMs = 300
): Promise<void> {
	const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency });
	const warmupEnd = performance.now() + durationMs;
	const warmupCounters = { requests: 0, errors: 0 };
	const warmupLatencies: number[] = [];
	await Promise.all(
		Array.from({ length: concurrency }, () =>
			runThroughputWorker(port, agent, warmupEnd, expectedBytes, warmupLatencies, warmupCounters)
		)
	);
	agent.destroy();
}

async function measureThroughputBlock(
	port: number,
	pid: number,
	concurrency: number,
	expectedBytes: number,
	durationMs: number
): Promise<ThroughputBlockSample> {
	const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency });
	let peakRssBytes = readProcVmRssBytes(pid);
	const rssTimer = setInterval(() => {
		const current = readProcVmRssBytes(pid);
		if (current > peakRssBytes) peakRssBytes = current;
	}, 100);

	const latencies: number[] = [];
	const counters = { requests: 0, errors: 0 };
	const serverCpuBefore = readProcCpuSample(pid);
	const clientCpuBefore = process.cpuUsage();
	const startedAt = performance.now();
	const endAtMs = startedAt + durationMs;

	await Promise.all(
		Array.from({ length: concurrency }, () =>
			runThroughputWorker(port, agent, endAtMs, expectedBytes, latencies, counters)
		)
	);

	const elapsedMs = performance.now() - startedAt;
	const serverCpuAfter = readProcCpuSample(pid);
	const clientCpuDelta = process.cpuUsage(clientCpuBefore);
	clearInterval(rssTimer);
	agent.destroy();

	const serverCpuPct = computeCpuPercent(serverCpuBefore, serverCpuAfter);
	const clientCpuPct = round1(
		((clientCpuDelta.user + clientCpuDelta.system) / 1000 / elapsedMs) * 100
	);

	if (counters.errors > 0 || counters.requests === 0) {
		throw new Error(
			`Throughput c=${concurrency} had errors=${counters.errors}, requests=${counters.requests}`
		);
	}

	return {
		elapsedMs,
		requests: counters.requests,
		errors: counters.errors,
		rps: round1((counters.requests / elapsedMs) * 1000),
		latencies,
		serverCpuPct,
		clientCpuPct,
		peakRssBytes
	};
}

function aggregateThroughputBlocks(
	concurrency: number,
	blockDurationMs: number,
	samples: readonly ThroughputBlockSample[]
): ThroughputLevelResult {
	const blockRps = samples.map((s) => s.rps);
	const rpsSummary = summarize(blockRps);
	const allLatencies: number[] = [];
	let totalElapsedMs = 0;
	let totalRequests = 0;
	let totalErrors = 0;
	let sumServerCpu = 0;
	let sumClientCpu = 0;
	let peakRssBytes = 0;

	for (const sample of samples) {
		totalElapsedMs += sample.elapsedMs;
		totalRequests += sample.requests;
		totalErrors += sample.errors;
		sumServerCpu += sample.serverCpuPct;
		sumClientCpu += sample.clientCpuPct;
		if (sample.peakRssBytes > peakRssBytes) peakRssBytes = sample.peakRssBytes;
		for (const lat of sample.latencies) allLatencies.push(lat);
	}

	return {
		concurrency,
		blocks: samples.length,
		durationMs: blockDurationMs * samples.length,
		elapsedMs: round1(totalElapsedMs),
		requests: totalRequests,
		errors: totalErrors,
		rps: round1(rpsSummary.median),
		blockRps,
		rpsMin: round1(rpsSummary.min),
		rpsMax: round1(rpsSummary.max),
		latencyMs: toCompactSummary(allLatencies),
		serverCpuPct: round1(sumServerCpu / samples.length),
		clientCpuPct: round1(sumClientCpu / samples.length),
		peakRssBytes
	};
}

async function measureInterleavedThroughput(
	port: number,
	pid: number,
	expectedBytes: number,
	blocks = 3,
	blockDurationMs = 1_000
): Promise<{
	readonly c1: ThroughputLevelResult;
	readonly c8: ThroughputLevelResult;
	readonly c32: ThroughputLevelResult;
}> {
	const levels = [1, 8, 32] as const;
	for (const concurrency of levels) {
		await warmupThroughputLevel(port, concurrency, expectedBytes, 300);
	}

	const collected: Record<1 | 8 | 32, ThroughputBlockSample[]> = { 1: [], 8: [], 32: [] };
	for (let block = 0; block < blocks; block += 1) {
		for (const concurrency of levels) {
			collected[concurrency].push(
				await measureThroughputBlock(port, pid, concurrency, expectedBytes, blockDurationMs)
			);
		}
	}

	return {
		c1: aggregateThroughputBlocks(1, blockDurationMs, collected[1]),
		c8: aggregateThroughputBlocks(8, blockDurationMs, collected[8]),
		c32: aggregateThroughputBlocks(32, blockDurationMs, collected[32])
	};
}

async function fetchVerifiedSnapshot(
	serverPort: number,
	path: string,
	agent: http.Agent
): Promise<{
	readonly bytes: Uint8Array;
	readonly latencyMs: number;
	readonly etag: string | null;
}> {
	const res = await httpGetRaw(serverPort, path, { 'Accept-Encoding': 'identity' }, agent);
	if (res.status !== 200 || res.body.length !== 256) {
		throw new Error(
			`Expected 200 + 256B snapshot on ${path}, got status=${res.status} len=${res.body.length}`
		);
	}
	return { bytes: new Uint8Array(res.body), latencyMs: res.totalMs, etag: res.etag };
}

async function measureFpgaraFresh(
	serverPort: number,
	baseBytes: Uint8Array,
	warmupRuns = 25,
	measuredRuns = 101
): Promise<FpgaraSnapshotBenchResult> {
	const peer = startMockOgpPeer(baseBytes, { mode: 'increment', fpgaraSlot: 1 });
	const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
	const path = `/api/snapshot?host=127.0.0.1&port=${peer.port}&slot=1&fresh=1`;

	for (let step = 0; step < warmupRuns; step += 1) {
		const expected = peer.nextExpectedFpgaraSnapshot();
		const got = await fetchVerifiedSnapshot(serverPort, path, agent);
		if (checksumBytes(got.bytes) !== expected.checksum) {
			peer.stop();
			agent.destroy();
			throw new Error(`Warmup fpgara checksum mismatch on step ${step}`);
		}
	}

	peer.resetMetrics();
	const latencies: number[] = [];
	let verifiedSnapshots = 0;
	let checksumMismatches = 0;

	for (let step = 0; step < measuredRuns; step += 1) {
		const expected = peer.nextExpectedFpgaraSnapshot();
		const got = await fetchVerifiedSnapshot(serverPort, path, agent);
		if (checksumBytes(got.bytes) === expected.checksum) {
			verifiedSnapshots += 1;
		} else {
			checksumMismatches += 1;
		}
		latencies.push(got.latencyMs);
	}

	const peerMetrics = peer.metrics();
	peer.stop();
	agent.destroy();

	if (checksumMismatches > 0 || peerMetrics.totalConnections !== 1) {
		throw new Error(
			`fpgara fresh check failed: mismatches=${checksumMismatches}, totalConnections=${peerMetrics.totalConnections}`
		);
	}

	return {
		warmupRuns,
		verifiedSnapshots,
		checksumMismatches,
		latencyMs: summarize(latencies),
		mockPeer: peerMetrics
	};
}

async function measureRegReadColdFallback(
	serverPort: number,
	baseBytes: Uint8Array,
	sessions = 10
): Promise<RegReadColdFallbackResult> {
	const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
	const latencies: number[] = [];
	let verifiedSnapshots = 0;
	let checksumMismatches = 0;
	let fpgaraAttemptsTotal = 0;
	let fpgarrCommandsTotal = 0;
	let tcpConnectionsTotal = 0;

	for (let run = 0; run < sessions; run += 1) {
		const peer = startMockOgpPeer(baseBytes, { regReadSlot: 14 });
		const expected = peer.regReadExpectedSnapshot();
		const path = `/api/snapshot?host=127.0.0.1&port=${peer.port}&slot=14&fresh=1`;
		const got = await fetchVerifiedSnapshot(serverPort, path, agent);
		const m = peer.metrics();
		peer.stop();

		if (checksumBytes(got.bytes) === expected.checksum) verifiedSnapshots += 1;
		else checksumMismatches += 1;
		fpgaraAttemptsTotal += m.fpgaraAttemptsOnRegReadSlot;
		fpgarrCommandsTotal += m.fpgarrCommands;
		tcpConnectionsTotal += m.totalConnections;
		latencies.push(got.latencyMs);
	}

	agent.destroy();
	if (
		checksumMismatches > 0 ||
		fpgaraAttemptsTotal !== sessions ||
		fpgarrCommandsTotal !== sessions * 256
	) {
		throw new Error(
			`Cold reg-read verification failed: mismatches=${checksumMismatches} fpgara=${fpgaraAttemptsTotal} fpgarr=${fpgarrCommandsTotal}`
		);
	}

	return {
		sessions,
		verifiedSnapshots,
		checksumMismatches,
		fpgaraAttemptsTotal,
		fpgarrCommandsTotal,
		tcpConnectionsTotal,
		latencyMs: summarize(latencies)
	};
}

async function measureRegReadWarmSweep(
	serverPort: number,
	baseBytes: Uint8Array,
	warmupRuns = 25,
	measuredRuns = 31
): Promise<RegReadWarmSweepResult> {
	const peer = startMockOgpPeer(baseBytes, { regReadSlot: 14 });
	const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
	const expected = peer.regReadExpectedSnapshot();
	const path = `/api/snapshot?host=127.0.0.1&port=${peer.port}&slot=14&fresh=1`;

	for (let step = 0; step < warmupRuns; step += 1) {
		const got = await fetchVerifiedSnapshot(serverPort, path, agent);
		if (checksumBytes(got.bytes) !== expected.checksum) {
			peer.stop();
			agent.destroy();
			throw new Error(`Warmup reg-read mismatch at step ${step}`);
		}
	}

	peer.resetMetrics();
	const latencies: number[] = [];
	let verifiedSnapshots = 0;
	let checksumMismatches = 0;

	for (let step = 0; step < measuredRuns; step += 1) {
		const got = await fetchVerifiedSnapshot(serverPort, path, agent);
		if (checksumBytes(got.bytes) === expected.checksum) verifiedSnapshots += 1;
		else checksumMismatches += 1;
		latencies.push(got.latencyMs);
	}

	const m = peer.metrics();
	peer.stop();
	agent.destroy();

	if (
		checksumMismatches > 0 ||
		m.fpgaraAttemptsOnRegReadSlot !== 0 ||
		m.fpgarrCommands !== measuredRuns * 256 ||
		m.totalConnections !== 1
	) {
		throw new Error(
			`Warm reg-read check failed: mismatches=${checksumMismatches} fpgara=${m.fpgaraAttemptsOnRegReadSlot} fpgarr=${m.fpgarrCommands} conns=${m.totalConnections}`
		);
	}

	return {
		warmupRuns,
		verifiedSnapshots,
		checksumMismatches,
		additionalFpgaraAttempts: m.fpgaraAttemptsOnRegReadSlot,
		fpgarrCommands: m.fpgarrCommands,
		newTcpConnections: m.connections,
		totalTcpConnections: m.totalConnections,
		latencyMs: summarize(latencies)
	};
}

interface ObservedSseSnapshot {
	readonly seq: number;
	readonly checksum: number;
}

interface SseClientCounts {
	ticks: number;
	errors: number;
	lastSeq: number;
	readonly snapshots: ObservedSseSnapshot[];
}

function parseSseBlock(
	block: string
): { readonly eventName: string; readonly data: string } | null {
	let eventName = '';
	const dataLines: string[] = [];
	for (const line of block.split('\n')) {
		if (line.startsWith('event:')) eventName = line.slice(6).trim();
		else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
	}
	if (eventName.length === 0 || dataLines.length === 0) return null;
	return { eventName, data: dataLines.join('\n') };
}

function recordSseBlock(block: string, counts: SseClientCounts): void {
	const parsed = parseSseBlock(block);
	if (!parsed) return;
	const decoded = Effect.runSync(Effect.either(decodeSseEvent(parsed.eventName, parsed.data)));
	if (Either.isLeft(decoded)) {
		counts.errors += 1;
		return;
	}
	const ev = decoded.right;
	if (ev.type === 'snapshot') {
		const bytes = decodeSnapshotBase64(ev.data);
		const monotonic = ev.seq > counts.lastSeq;
		if (bytes && bytes.length === 256 && monotonic) {
			counts.lastSeq = ev.seq;
			counts.snapshots.push({ seq: ev.seq, checksum: checksumBytes(bytes) });
		} else {
			counts.errors += 1;
		}
		return;
	}
	if (ev.type === 'tick') {
		if (ev.seq > counts.lastSeq) {
			counts.lastSeq = ev.seq;
			counts.ticks += 1;
		} else {
			counts.errors += 1;
		}
		return;
	}
	counts.errors += 1;
}

function countVerifiedClientSnapshots(
	snapshots: readonly ObservedSseSnapshot[],
	baseSeq: number,
	emittedChecksums: readonly number[]
): { readonly verified: number; readonly mismatches: number } {
	let verified = 0;
	let mismatches = 0;
	for (const snap of snapshots) {
		const captureIndex = snap.seq - baseSeq;
		const expected = emittedChecksums[captureIndex];
		if (captureIndex >= 0 && expected !== undefined && snap.checksum === expected) {
			verified += 1;
		} else {
			mismatches += 1;
		}
	}
	return { verified, mismatches };
}

function verifySseFanoutHistory(
	results: readonly SseClientCounts[],
	emittedChecksums: readonly number[]
): {
	readonly deliveredVerifiedSnapshots: number;
	readonly deliveredTicks: number;
	readonly errors: number;
} {
	let baseSeq = Number.POSITIVE_INFINITY;
	for (const r of results) {
		const first = r.snapshots[0];
		if (first !== undefined && first.seq < baseSeq) {
			baseSeq = first.seq;
		}
	}

	let deliveredVerifiedSnapshots = 0;
	let deliveredTicks = 0;
	let errors = Number.isFinite(baseSeq) ? 0 : 1;

	for (const r of results) {
		const counts = countVerifiedClientSnapshots(r.snapshots, baseSeq, emittedChecksums);
		deliveredVerifiedSnapshots += counts.verified;
		deliveredTicks += r.ticks;
		errors += r.errors + counts.mismatches;
	}

	return { deliveredVerifiedSnapshots, deliveredTicks, errors };
}

function drainSseBlocks(
	buffer: string,
	onBlock: (rawBlock: string) => boolean
): { readonly remainder: string; readonly stopped: boolean } {
	let rest = buffer;
	for (;;) {
		const boundary = rest.indexOf('\n\n');
		if (boundary === -1) return { remainder: rest, stopped: false };
		const rawBlock = rest.slice(0, boundary + 2);
		rest = rest.slice(boundary + 2);
		if (onBlock(rawBlock)) return { remainder: rest, stopped: true };
	}
}

async function consumeSseClient(url: string, signal: AbortSignal): Promise<SseClientCounts> {
	const counts: SseClientCounts = { ticks: 0, errors: 0, lastSeq: 0, snapshots: [] };
	const response = await fetch(url, { signal }).catch(() => null);
	if (!response || response.status !== 200 || !response.body) {
		if (!signal.aborted) counts.errors += 1;
		return counts;
	}

	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = '';

	for (;;) {
		const step = await reader.read().catch(() => ({ done: true as const, value: undefined }));
		if (step.done) break;
		buffer += decoder.decode(step.value, { stream: true }).replace(/\r\n/g, '\n');
		buffer = drainSseBlocks(buffer, (rawBlock) => {
			recordSseBlock(rawBlock.slice(0, -2), counts);
			return false;
		}).remainder;
	}

	return counts;
}

async function measureSseFanoutLevel(
	serverUrl: string,
	baseBytes: Uint8Array,
	clients: number,
	windowMs = 1_100
): Promise<SseFanoutLevelResult> {
	const peer = startMockOgpPeer(baseBytes, { mode: 'increment', fpgaraSlot: 1 });
	const streamUrl = `${serverUrl}/api/stream?host=127.0.0.1&port=${peer.port}&slot=1&interval=100`;
	const controller = new AbortController();

	const clientPromises = Array.from({ length: clients }, () =>
		consumeSseClient(streamUrl, controller.signal)
	);
	await Bun.sleep(windowMs);
	controller.abort();
	const results = await Promise.all(clientPromises);
	const m = peer.metrics();
	const emittedChecksums = peer.emittedChecksums().slice();
	peer.stop();

	const { deliveredVerifiedSnapshots, deliveredTicks, errors } = verifySseFanoutHistory(
		results,
		emittedChecksums
	);

	if (errors > 0 || m.totalConnections !== 1 || m.fpgaraCommands === 0) {
		throw new Error(
			`SSE fan-out c=${clients} failed: errors=${errors} conns=${m.totalConnections} cmds=${m.fpgaraCommands}`
		);
	}

	return {
		clients,
		windowMs,
		deliveredVerifiedSnapshots,
		deliveredTicks,
		ogpCommandsIssued: m.fpgaraCommands,
		deliveriesPerOgpCommand: round3(deliveredVerifiedSnapshots / m.fpgaraCommands),
		tcpConnections: m.totalConnections,
		errors
	};
}

async function measureSnapshotBurst(
	serverUrl: string,
	baseBytes: Uint8Array,
	concurrentRequests: number
): Promise<SnapshotBurstLevelResult> {
	const peer = startMockOgpPeer(baseBytes, { mode: 'increment', fpgaraSlot: 1, delayMs: 25 });
	const expected = peer.nextExpectedFpgaraSnapshot();
	const url = `${serverUrl}/api/snapshot?host=127.0.0.1&port=${peer.port}&slot=1&fresh=1`;

	const startedAt = performance.now();
	const responses = await Promise.all(
		Array.from({ length: concurrentRequests }, async () => {
			const res = await fetch(url);
			const seq = res.headers.get(HEADER_SNAPSHOT_SEQ);
			const bytes = new Uint8Array(await res.arrayBuffer());
			return { status: res.status, seq, bytes };
		})
	);
	const durationMs = round3(performance.now() - startedAt);
	const m = peer.metrics();
	peer.stop();

	let verifiedResponses = 0;
	let errors = 0;
	const firstSeq = responses[0]?.seq ?? null;
	for (const item of responses) {
		const valid =
			item.status === 200 &&
			item.bytes.length === 256 &&
			checksumBytes(item.bytes) === expected.checksum &&
			item.seq === firstSeq;
		if (valid) verifiedResponses += 1;
		else errors += 1;
	}

	if (errors > 0 || m.totalConnections !== 1 || m.fpgaraCommands !== 1) {
		throw new Error(
			`Snapshot burst c=${concurrentRequests} failed: errors=${errors} conns=${m.totalConnections} cmds=${m.fpgaraCommands}`
		);
	}

	return {
		concurrentRequests,
		verifiedResponses,
		ogpCommandsIssued: m.fpgaraCommands,
		deliveriesPerOgpCommand: round3(verifiedResponses / m.fpgaraCommands),
		tcpConnections: m.totalConnections,
		errors,
		durationMs
	};
}

async function captureFirstMatchingSseEventBytes(
	streamUrl: string,
	targetEventName: 'snapshot' | 'tick'
): Promise<number> {
	const controller = new AbortController();
	const response = await fetch(streamUrl, { signal: controller.signal });
	if (response.status !== 200 || !response.body) {
		controller.abort();
		throw new Error(`SSE wire bytes request failed: ${response.status}`);
	}
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	const encoder = new TextEncoder();
	let buffer = '';

	let matchedBytes: number | null = null;
	for (;;) {
		const step = await reader.read();
		if (step.done) break;
		buffer += decoder.decode(step.value, { stream: true }).replace(/\r\n/g, '\n');
		const drained = drainSseBlocks(buffer, (rawBlock) => {
			const parsed = parseSseBlock(rawBlock.slice(0, -2));
			if (!parsed || parsed.eventName !== targetEventName) return false;
			matchedBytes = encoder.encode(rawBlock).byteLength;
			return true;
		});
		buffer = drained.remainder;
		if (matchedBytes !== null) {
			await reader.cancel().catch(() => undefined);
			controller.abort();
			return matchedBytes;
		}
	}

	controller.abort();
	throw new Error(`Did not observe SSE event "${targetEventName}"`);
}

async function measureWireBytes(
	serverUrl: string,
	serverPort: number,
	baseBytes: Uint8Array,
	artifacts: BuildArtifactInfo
): Promise<WirePayloadBytesResult> {
	const baselinePeer = startMockOgpPeer(baseBytes, { mode: 'baseline', fpgaraSlot: 1 });
	const baseStream = `${serverUrl}/api/stream?host=127.0.0.1&port=${baselinePeer.port}&slot=1&interval=100`;

	const sseSnapshotRaw0EventBytes = await captureFirstMatchingSseEventBytes(
		`${baseStream}&raw=0`,
		'snapshot'
	);
	const sseTickEventBytes = await captureFirstMatchingSseEventBytes(`${baseStream}&raw=0`, 'tick');

	const rawPeer = startMockOgpPeer(baseBytes, { mode: 'baseline', fpgaraSlot: 1 });
	const sseSnapshotRaw1EventBytes = await captureFirstMatchingSseEventBytes(
		`${serverUrl}/api/stream?host=127.0.0.1&port=${rawPeer.port}&slot=1&interval=100&raw=1`,
		'snapshot'
	);

	const snapPath = `/api/snapshot?host=127.0.0.1&port=${baselinePeer.port}&slot=1`;
	const res200 = await httpGetRaw(serverPort, snapPath, { 'Accept-Encoding': 'identity' }, false);
	if (res200.status !== 200 || res200.wireBytes !== 256 || !res200.etag) {
		baselinePeer.stop();
		rawPeer.stop();
		throw new Error(
			`Unexpected /api/snapshot 200 wire result: status=${res200.status} bytes=${res200.wireBytes}`
		);
	}
	const res304 = await httpGetRaw(
		serverPort,
		snapPath,
		{ 'Accept-Encoding': 'identity', 'If-None-Match': res200.etag },
		false
	);
	baselinePeer.stop();
	rawPeer.stop();
	if (res304.status !== 304 || res304.wireBytes !== 0) {
		throw new Error(
			`Unexpected /api/snapshot 304 wire result: status=${res304.status} bytes=${res304.wireBytes}`
		);
	}

	return {
		sseTickEventBytes,
		sseSnapshotRaw0EventBytes,
		sseSnapshotRaw1EventBytes,
		apiSnapshot200BodyBytes: res200.wireBytes,
		apiSnapshot304BodyBytes: res304.wireBytes,
		indexHtmlBytes: artifacts.indexHtmlBytes,
		indexHtmlBrBytes: artifacts.indexBrBytes,
		totalBuildBytes: artifacts.totalBuildBytes,
		serverBundleBytes: artifacts.serverBundleBytes,
		totalDeployBytes: artifacts.totalDeployBytes
	};
}

async function measureActive10SseRss(
	rootDir: string,
	baseBytes: Uint8Array
): Promise<{ readonly idleVmRssBytes: number; readonly active10SseVmRssBytes: number }> {
	const proc = await spawnBuiltDeviceServer(rootDir);
	await Bun.sleep(100);
	const idleVmRssBytes = readProcVmRssBytes(proc.pid);

	const peer = startMockOgpPeer(baseBytes, { mode: 'increment', fpgaraSlot: 1 });
	const streamUrl = `${proc.url}/api/stream?host=127.0.0.1&port=${peer.port}&slot=1&interval=100`;
	const controller = new AbortController();
	const clients = Array.from({ length: 10 }, () => consumeSseClient(streamUrl, controller.signal));
	await Bun.sleep(500);
	const active10SseVmRssBytes = readProcVmRssBytes(proc.pid);
	controller.abort();
	const clientResults = await Promise.all(clients);
	const verified = verifySseFanoutHistory(clientResults, peer.emittedChecksums().slice());
	peer.stop();
	await proc.stop();
	if (verified.errors > 0 || verified.deliveredVerifiedSnapshots === 0) {
		throw new Error(
			`Active 10 SSE RSS check failed: errors=${verified.errors} snapshots=${verified.deliveredVerifiedSnapshots}`
		);
	}

	return { idleVmRssBytes, active10SseVmRssBytes };
}

export async function runServerBenchmarks(
	rootDir: string,
	baseBytes: Uint8Array,
	artifacts: BuildArtifactInfo
): Promise<ServerBenchResult> {
	console.log('Running server benchmarks against built dist/server.js...');
	const coldStart = await measureColdStart(rootDir, 10);
	const memorySample = await measureActive10SseRss(rootDir, baseBytes);

	const server = await spawnBuiltDeviceServer(rootDir);
	const result = await (async () => {
		const brotli = await measureStaticTtfb(server.port, 'br', artifacts.indexBrBytes, 50, 300);
		const identity = await measureStaticTtfb(
			server.port,
			'identity',
			artifacts.indexHtmlBytes,
			50,
			300
		);

		const { c1, c8, c32 } = await measureInterleavedThroughput(
			server.port,
			server.pid,
			artifacts.indexBrBytes,
			3,
			1_000
		);
		const peakThroughputVmRssBytes = Math.max(c1.peakRssBytes, c8.peakRssBytes, c32.peakRssBytes);

		const fpgaraFresh = await measureFpgaraFresh(server.port, baseBytes, 25, 101);
		const coldFallback = await measureRegReadColdFallback(server.port, baseBytes, 10);
		const warmCached = await measureRegReadWarmSweep(server.port, baseBytes, 25, 31);

		const sseFanout: SseFanoutLevelResult[] = [];
		for (const clients of [1, 2, 5, 10]) {
			sseFanout.push(await measureSseFanoutLevel(server.url, baseBytes, clients, 1_100));
		}

		const snapshotBursts: SnapshotBurstLevelResult[] = [];
		for (const count of [5, 10]) {
			snapshotBursts.push(await measureSnapshotBurst(server.url, baseBytes, count));
		}

		const wireBytes = await measureWireBytes(server.url, server.port, baseBytes, artifacts);

		return {
			serverBundle: 'dist/server.js',
			coldStart,
			staticTtfb: { brotli, identity },
			staticThroughput: { c1, c8, c32 },
			fpgaraFresh,
			regRead: { coldFallback, warmCached },
			coalescing: { sseFanout, snapshotBursts },
			wireBytes,
			memory: {
				idleVmRssBytes: memorySample.idleVmRssBytes,
				active10SseVmRssBytes: memorySample.active10SseVmRssBytes,
				peakThroughputVmRssBytes
			}
		};
	})().finally(() => server.stop());

	return result;
}
