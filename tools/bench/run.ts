import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus, platform, release } from 'node:os';
import { dirname } from 'node:path';
import { runBrowserBenchmarks, type BrowserBenchResult } from './browser-bench';
import { ensureBuiltArtifacts } from './mock-servers';
import { runServerBenchmarks, type ServerBenchResult } from './server-bench';
import { checksumBytes, loadBaseFixtureBytes } from './stats';

interface BenchCliOptions {
	readonly outPath?: string;
	readonly rebuild: boolean;
	readonly skipServer: boolean;
	readonly skipBrowser: boolean;
	readonly help: boolean;
}

interface BenchmarkReport {
	readonly schemaVersion: 2;
	readonly timestamp: string;
	readonly gitHead: string;
	readonly gitDirty: boolean;
	readonly host: {
		readonly platform: string;
		readonly release: string;
		readonly cpuModel: string;
		readonly cpuCores: number;
		readonly bunVersion: string;
	};
	readonly fixture: {
		readonly path: string;
		readonly byteLength: number;
		readonly fnv1aChecksum: number;
	};
	readonly preRunDecision: string;
	readonly server: ServerBenchResult | null;
	readonly browser: BrowserBenchResult | null;
}

const USAGE = `Usage: bun run bench -- [options]

Options:
  --out <path>       Write full JSON report to path
  --rebuild          Force bun run build before running benchmarks
  --skip-server      Skip server HTTP/SSE/OGP benchmarks
  --skip-browser     Skip Playwright Chromium browser UI benchmarks
  -h, --help         Show this help message`;

function parseArgs(argv: readonly string[]): BenchCliOptions {
	let outPath: string | undefined;
	let rebuild = false;
	let skipServer = false;
	let skipBrowser = false;
	let help = false;

	for (let index = 0; index < argv.length; index += 1) {
		const token = argv[index];
		const next = argv[index + 1];
		if (token === '--out' && next) {
			outPath = next;
			index += 1;
		} else if (token === '--rebuild') {
			rebuild = true;
		} else if (token === '--skip-server') {
			skipServer = true;
		} else if (token === '--skip-browser') {
			skipBrowser = true;
		} else if (token === '-h' || token === '--help') {
			help = true;
		} else {
			throw new Error(`Unknown or incomplete option: ${token}`);
		}
	}

	return { outPath, rebuild, skipServer, skipBrowser, help };
}

function runCommandText(cmd: readonly string[], cwd: string): string {
	const proc = Bun.spawnSync([...cmd], { cwd, stdout: 'pipe', stderr: 'pipe' });
	if (proc.exitCode !== 0) {
		const err = new TextDecoder().decode(proc.stderr).trim();
		throw new Error(`Command failed (${cmd.join(' ')}): ${err}`);
	}
	return new TextDecoder().decode(proc.stdout).trim();
}

function formatMb(bytes: number): string {
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatKb(bytes: number): string {
	return `${(bytes / 1024).toFixed(1)} KB`;
}

function printServerSummary(s: ServerBenchResult): void {
	console.log(`Server (${s.serverBundle}):`);
	console.log(
		`  Cold start (n=${s.coldStart.runs}):       /api/health ${s.coldStart.health200Ms.median} ms (p95 ${s.coldStart.health200Ms.p95}) | / ${s.coldStart.root200Ms.median} ms (p95 ${s.coldStart.root200Ms.p95})`
	);
	console.log(
		`  Static TTFB (n=${s.staticTtfb.brotli.measuredRuns}):      br ${s.staticTtfb.brotli.ttfbMs.median} ms (p95 ${s.staticTtfb.brotli.ttfbMs.p95}, ${s.staticTtfb.brotli.wireBytes} B) | identity ${s.staticTtfb.identity.ttfbMs.median} ms (p95 ${s.staticTtfb.identity.ttfbMs.p95}, ${s.staticTtfb.identity.wireBytes} B)`
	);
	const t = s.staticThroughput;
	console.log(
		`  Throughput (br, ${t.c1.blocks}x1s):  c1=${t.c1.rps} [${t.c1.rpsMin}..${t.c1.rpsMax}] req/s (srv ${t.c1.serverCpuPct}%) | c8=${t.c8.rps} [${t.c8.rpsMin}..${t.c8.rpsMax}] req/s (srv ${t.c8.serverCpuPct}%) | c32=${t.c32.rps} [${t.c32.rpsMin}..${t.c32.rpsMax}] req/s (p50 ${t.c32.latencyMs.median} ms, srv ${t.c32.serverCpuPct}%, cli ${t.c32.clientCpuPct}%, err=${t.c32.errors})`
	);
	console.log(
		`  fpgara fresh (n=${s.fpgaraFresh.latencyMs.n}):    ${s.fpgaraFresh.latencyMs.median} ms (p95 ${s.fpgaraFresh.latencyMs.p95}, min ${s.fpgaraFresh.latencyMs.min}, max ${s.fpgaraFresh.latencyMs.max}) | conns=${s.fpgaraFresh.mockPeer.totalConnections}, cmds=${s.fpgaraFresh.mockPeer.fpgaraCommands}`
	);
	const rr = s.regRead;
	console.log(
		`  reg-read cold (n=${rr.coldFallback.sessions}):    ${rr.coldFallback.latencyMs.median} ms (p95 ${rr.coldFallback.latencyMs.p95}) | fpgara=${rr.coldFallback.fpgaraAttemptsTotal}, fpgarr=${rr.coldFallback.fpgarrCommandsTotal}`
	);
	console.log(
		`  reg-read warm (n=${rr.warmCached.latencyMs.n}):    ${rr.warmCached.latencyMs.median} ms (p95 ${rr.warmCached.latencyMs.p95}, min ${rr.warmCached.latencyMs.min}, max ${rr.warmCached.latencyMs.max}) | extra fpgara=${rr.warmCached.additionalFpgaraAttempts}, conns=${rr.warmCached.totalTcpConnections}`
	);
	const sseSummary = s.coalescing.sseFanout
		.map(
			(lvl) =>
				`c=${lvl.clients}:${lvl.deliveredVerifiedSnapshots}/${lvl.ogpCommandsIssued}=${lvl.deliveriesPerOgpCommand}x`
		)
		.join(' | ');
	const burstSummary = s.coalescing.snapshotBursts
		.map(
			(b) =>
				`burst${b.concurrentRequests}:${b.verifiedResponses}/${b.ogpCommandsIssued}=${b.deliveriesPerOgpCommand}x`
		)
		.join(' | ');
	console.log(`  Coalescing SSE:          ${sseSummary}`);
	console.log(`  Coalescing Bursts:       ${burstSummary}`);
	const w = s.wireBytes;
	console.log(
		`  Wire & Deploy Bytes:     tick=${w.sseTickEventBytes} B | sse(raw=0)=${w.sseSnapshotRaw0EventBytes} B | sse(raw=1)=${w.sseSnapshotRaw1EventBytes} B | snap200=${w.apiSnapshot200BodyBytes} B | snap304=${w.apiSnapshot304BodyBytes} B | index.br=${formatKb(w.indexHtmlBrBytes)} | deploy=${formatMb(w.totalDeployBytes)} (build ${formatKb(w.totalBuildBytes)} + server.js ${formatKb(w.serverBundleBytes)})`
	);
	console.log(
		`  Memory (VmRSS):          idle=${formatMb(s.memory.idleVmRssBytes)} | 10-SSE=${formatMb(s.memory.active10SseVmRssBytes)} | peak-throughput=${formatMb(s.memory.peakThroughputVmRssBytes)}`
	);
}

function printBrowserSummary(b: BrowserBenchResult): void {
	console.log(`Browser (Chromium ${b.chromiumVersion}, errors=${b.pageErrors.length}):`);
	const ls = b.loadAndStability;
	console.log(
		`  Load & CLS (n=${ls.coldLoadRuns}):       FCP ${ls.fcpMs.median} ms (p95 ${ls.fcpMs.p95}) | LCP ${ls.lcpMs.median} ms (p95 ${ls.lcpMs.p95}) | coldCLS=${ls.coldLoadClsMax} | transCLS=${ls.transitionClsMax} | maxDrift=${ls.maxLandmarkDriftPx}px`
	);
	console.log(
		`  U1 Prose:                ${b.u1_prose.initialAndPopovers.blockCount} blocks, ${b.u1_prose.initialAndPopovers.wordCount} words (all empty states: ${b.u1_prose.allEmptyStates.blockCount} blocks, ${b.u1_prose.allEmptyStates.wordCount} words)`
	);
	const initGeo = b.u2_u3_geometry.initial;
	const liveGeo = b.u2_u3_geometry.live;
	console.log(
		`  U2/U3 Initial:           1440x900 y=${initGeo.desktop_1440x900.firstCellY}px (${initGeo.desktop_1440x900.completeVisibleCells}/256) | 1366x768 y=${initGeo.laptop_1366x768.firstCellY}px (${initGeo.laptop_1366x768.completeVisibleCells}/256) | 1280x720 y=${initGeo.laptop_1280x720.firstCellY}px (${initGeo.laptop_1280x720.completeVisibleCells}/256)`
	);
	console.log(
		`  U2/U3 Live:              1440x900 y=${liveGeo.desktop_1440x900.firstCellY}px (${liveGeo.desktop_1440x900.completeVisibleCells}/256) | 1366x768 y=${liveGeo.laptop_1366x768.firstCellY}px (${liveGeo.laptop_1366x768.completeVisibleCells}/256) | 1280x720 y=${liveGeo.laptop_1280x720.firstCellY}px (${liveGeo.laptop_1280x720.completeVisibleCells}/256)`
	);
	console.log(
		`  P4 Selection (n=${b.p4_selection_latency.domMs.n}):     dom ${b.p4_selection_latency.domMs.median} ms (p95 ${b.p4_selection_latency.domMs.p95}) | rAF ${b.p4_selection_latency.rafMs.median} ms (p95 ${b.p4_selection_latency.rafMs.p95})`
	);
	console.log(
		`  P5 Unrelated (n=${b.p5_unrelated_updates.snapshots}):   inspectorMutations=${b.p5_unrelated_updates.inspectorMutations}, searchListMutations=${b.p5_unrelated_updates.searchListMutations}, verifiedUpdates=${b.p5_unrelated_updates.verifiedGridUpdates}`
	);
	console.log(
		`  P7 RawLog (n=${b.p7_raw_log.layoutMsPerSnapshot.n}x${b.p7_raw_log.snapshotsPerBatch}):       layout ${b.p7_raw_log.layoutMsPerSnapshot.median} ms/snap (iso ${b.p7_raw_log_isolated.layoutMsPerSnapshot.median}) | style ${b.p7_raw_log.recalcStyleMsPerSnapshot.median} ms/snap | script ${b.p7_raw_log.scriptMsPerSnapshot.median} ms/snap | elements=${b.p7_raw_log.domElements.median}`
	);
	console.log(
		`  P9 SparseGrid (n=${b.p9_sparse_grid_mutations.totalMutationsPerRun.n}x${b.p9_sparse_grid_mutations.snapshotsPerRun}):  ${b.p9_sparse_grid_mutations.mutationsPerSnapshot.median} mut/snap (cells=${b.p9_sparse_grid_mutations.distinctCellsMutatedPerRun.median}) | layout ${b.p9_sparse_grid_mutations.layoutMsPerSnapshot.median} ms/snap`
	);
	console.log(
		`  P_storage (n=${b.p_storage_serialization.totalBytesPerTrial.n}x${b.p_storage_serialization.editsPerTrial}):    typing=${b.p_storage_serialization.typingBytesPerTrial.median} B, total=${b.p_storage_serialization.totalBytesPerTrial.median} B (keys=${b.p_storage_serialization.keysWritten.join(',')})`
	);
}

function printSummary(report: BenchmarkReport): void {
	console.log(`\nRegmon Quantitative Benchmark v2 (${report.gitHead.slice(0, 7)})`);
	console.log('====================================================');
	if (report.server) printServerSummary(report.server);
	if (report.browser) printBrowserSummary(report.browser);
}

async function main(): Promise<void> {
	const options = parseArgs(process.argv.slice(2));
	if (options.help) {
		console.log(USAGE);
		return;
	}

	const rootDir = process.cwd();
	const fixture = loadBaseFixtureBytes(rootDir);
	const artifacts = ensureBuiltArtifacts(rootDir, options.rebuild);
	const gitHead = runCommandText(['git', 'rev-parse', 'HEAD'], rootDir);
	const gitDirty = runCommandText(['git', 'status', '--porcelain'], rootDir).length > 0;
	const cpuList = cpus();

	const serverResult = options.skipServer
		? null
		: await runServerBenchmarks(rootDir, fixture.bytes, artifacts);
	const browserResult = options.skipBrowser
		? null
		: await runBrowserBenchmarks(rootDir, fixture.bytes);

	const report: BenchmarkReport = {
		schemaVersion: 2,
		timestamp: new Date().toISOString(),
		gitHead,
		gitDirty,
		host: {
			platform: platform(),
			release: release(),
			cpuModel: cpuList[0]?.model ?? 'unknown',
			cpuCores: cpuList.length,
			bunVersion: Bun.version
		},
		fixture: {
			path: 'examples/fpgara_output.txt',
			byteLength: fixture.bytes.length,
			fnv1aChecksum: checksumBytes(fixture.bytes)
		},
		preRunDecision:
			'Validate regmon v2 server-backed architecture (prerendered adapter-static SSG + pre-indexed dist/server.js HTTP/SSE + pooled OGP TCP + fpgara-to-reg-read fallback + exact CLS=0 shell) against v1 WS bridge baseline with verified 256-byte checksums, zero page/HTTP errors, and named resource limiters.',
		server: serverResult,
		browser: browserResult
	};

	printSummary(report);

	if (options.outPath) {
		mkdirSync(dirname(options.outPath), { recursive: true });
		writeFileSync(options.outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
		console.log(`\nWrote JSON report to ${options.outPath}`);
	}

	if (browserResult && browserResult.pageErrors.length > 0) {
		console.error(`Browser page errors detected: ${browserResult.pageErrors.join('; ')}`);
		process.exit(1);
	}
}

void main();
