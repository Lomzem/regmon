import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { cpus, platform, release } from 'node:os';
import { dirname, join } from 'node:path';
import { runBridgeBenchmarks, type BridgeBenchResult } from './bridge-bench';
import { runBrowserBenchmarks, type BrowserBenchResult } from './browser-bench';
import { checksumBytes, loadBaseFixtureBytes } from './stats';

interface BenchCliOptions {
	readonly outPath?: string;
	readonly ogregBin?: string;
	readonly rebuild: boolean;
	readonly skipBridge: boolean;
	readonly skipBrowser: boolean;
	readonly wireVersion?: 1 | 2;
	readonly help: boolean;
}

interface BenchmarkReport {
	readonly schemaVersion: 1;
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
	readonly bridge: BridgeBenchResult | null;
	readonly browser: BrowserBenchResult | null;
}

const USAGE = `Usage: bun run bench -- [options]

Options:
  --out <path>            Write full JSON report to path
  --ogreg-bin <path>      Explicit ogreg binary for legacy bridge runs
  --wire-version <1|2>    Override mock WS bridge wire version for browser benchmarks
  --rebuild               Force bun run build before running browser benchmarks
  --skip-bridge           Skip end-to-end bridge latency benchmarks
  --skip-browser          Skip Playwright browser UI benchmarks
  -h, --help              Show this help message`;

function parseArgs(argv: readonly string[]): BenchCliOptions {
	let outPath: string | undefined;
	let ogregBin: string | undefined;
	let rebuild = false;
	let skipBridge = false;
	let skipBrowser = false;
	let wireVersion: 1 | 2 | undefined;
	let help = false;

	for (let index = 0; index < argv.length; index += 1) {
		const token = argv[index];
		const next = argv[index + 1];
		if (token === '--out' && next) {
			outPath = next;
			index += 1;
		} else if (token === '--ogreg-bin' && next) {
			ogregBin = next;
			index += 1;
		} else if (token === '--wire-version' && (next === '1' || next === '2')) {
			wireVersion = next === '2' ? 2 : 1;
			index += 1;
		} else if (token === '--rebuild') {
			rebuild = true;
		} else if (token === '--skip-bridge') {
			skipBridge = true;
		} else if (token === '--skip-browser') {
			skipBrowser = true;
		} else if (token === '-h' || token === '--help') {
			help = true;
		} else {
			throw new Error(`Unknown or incomplete option: ${token}`);
		}
	}

	return { outPath, ogregBin, rebuild, skipBridge, skipBrowser, wireVersion, help };
}

function runCommandText(cmd: readonly string[], cwd: string): string {
	const proc = Bun.spawnSync([...cmd], { cwd, stdout: 'pipe', stderr: 'pipe' });
	if (proc.exitCode !== 0) {
		const err = new TextDecoder().decode(proc.stderr).trim();
		throw new Error(`Command failed (${cmd.join(' ')}): ${err}`);
	}
	return new TextDecoder().decode(proc.stdout).trim();
}

function ensureBuiltSite(rootDir: string, forceRebuild: boolean): string {
	const buildDir = join(rootDir, 'build');
	if (!forceRebuild && existsSync(join(buildDir, 'index.html'))) {
		return buildDir;
	}
	console.log('Building production static site (`bun run build`)...');
	runCommandText([process.execPath, 'run', 'build'], rootDir);
	return buildDir;
}

function detectWireVersion(rootDir: string, override?: 1 | 2): 1 | 2 {
	if (override) return override;
	return existsSync(join(rootDir, 'scripts', 'bridge.ts')) ? 2 : 1;
}

function printSummary(report: BenchmarkReport): void {
	console.log(`\nRegmon Quantitative Benchmark (${report.gitHead.slice(0, 7)})`);
	console.log('====================================================');
	if (report.bridge) {
		const r2s = report.bridge.runs.timeout_2s;
		const r100 = report.bridge.runs.timeout_100ms;
		console.log(
			`Bridge (${report.bridge.bridgeScript}, ${report.bridge.ogregSource}, v${r2s.protocolVersion}):`
		);
		const r2sPost = r2s.postDumpWaitMs
			? `${r2s.postDumpWaitMs.median} ms`
			: 'n/a (v2 single frame)';
		const r100Post = r100.postDumpWaitMs
			? `${r100.postDumpWaitMs.median} ms`
			: 'n/a (v2 single frame)';
		console.log(
			`  timeout=2s   (n=${r2s.totalMs.n}): total ${r2s.totalMs.median} ms (p95 ${r2s.totalMs.p95}) | dump ${r2s.firstCompleteDumpMs.median} ms | post-dump wait ${r2sPost} | conns=${r2s.mockPeer.totalConnections} (new=${r2s.mockPeer.connections})`
		);
		console.log(
			`  timeout=100ms(n=${r100.totalMs.n}): total ${r100.totalMs.median} ms (p95 ${r100.totalMs.p95}) | dump ${r100.firstCompleteDumpMs.median} ms | post-dump wait ${r100Post} | conns=${r100.mockPeer.totalConnections} (new=${r100.mockPeer.connections})`
		);
	}
	if (report.browser) {
		const b = report.browser;
		console.log(
			`Browser (Chromium ${b.chromiumVersion}, wire v${b.wireVersion}, errors=${b.pageErrors.length}):`
		);
		console.log(
			`  U1 Prose (page+setup):   ${b.u1_prose.renderedAndSetup.blockCount} blocks, ${b.u1_prose.renderedAndSetup.wordCount} words (all empty states: ${b.u1_prose.allEmptyStates.blockCount} blocks, ${b.u1_prose.allEmptyStates.wordCount} words)`
		);
		const liveGeo = b.u2_u3_geometry.live;
		const preGeo = b.u2_u3_geometry.bridgePreConnect;
		console.log(
			`  U2/U3 Live:              1440x900 y=${liveGeo.desktop_1440x900.firstCellY}px (${liveGeo.desktop_1440x900.completeVisibleCells}/256) | 1366x768 y=${liveGeo.laptop_1366x768.firstCellY}px (${liveGeo.laptop_1366x768.completeVisibleCells}/256) | 1280x720 y=${liveGeo.laptop_1280x720.firstCellY}px (${liveGeo.laptop_1280x720.completeVisibleCells}/256)`
		);
		console.log(
			`  U2/U3 Bridge Pre-conn:   1440x900 y=${preGeo.desktop_1440x900.firstCellY}px (${preGeo.desktop_1440x900.completeVisibleCells}/256) | 1366x768 y=${preGeo.laptop_1366x768.firstCellY}px (${preGeo.laptop_1366x768.completeVisibleCells}/256) | 1280x720 y=${preGeo.laptop_1280x720.firstCellY}px (${preGeo.laptop_1280x720.completeVisibleCells}/256)`
		);
		console.log(
			`  U6-U10 Efficiency:       tabStops=${b.u6_to_u10_efficiency.gridTabStops}, arrowNav=${b.u6_to_u10_efficiency.arrowKeyNavigationWorks}, clicks8Adj=${b.u6_to_u10_efficiency.clicksToInspect8Adjacent.totalClicks}, clicksHexDecBin=${b.u6_to_u10_efficiency.clicksToReadHexDecBin.clicks}, copyBridge=${b.u6_to_u10_efficiency.hasBridgeCommandCopyButton}, copyByte=${b.u6_to_u10_efficiency.hasRegisterByteCopyButton}`
		);
		console.log(
			`  P4 Selection (n=${b.p4_selection_latency.domMs.n}):     dom ${b.p4_selection_latency.domMs.median} ms (p95 ${b.p4_selection_latency.domMs.p95}) | rAF ${b.p4_selection_latency.rafMs.median} ms (p95 ${b.p4_selection_latency.rafMs.p95}) | modal=${b.p4_selection_latency.isModalInspector}`
		);
		console.log(
			`  P5 Unrelated (n=${b.p5_unrelated_updates.snapshots}):   inspectorMutations=${b.p5_unrelated_updates.inspectorMutations}, searchListMutations=${b.p5_unrelated_updates.searchListMutations}, verifiedUpdates=${b.p5_unrelated_updates.verifiedGridUpdates}`
		);
		console.log(
			`  P7 RawLog (n=${b.p7_raw_log.layoutMsPerSnapshot.n}x${b.p7_raw_log.snapshotsPerBatch}, domVerified=${b.p7_raw_log.verifiedDomBatches}/${b.p7_raw_log.layoutMsPerSnapshot.n}): layout ${b.p7_raw_log.layoutMsPerSnapshot.median} ms/snap (p95 ${b.p7_raw_log.layoutMsPerSnapshot.p95}) | isolated ${b.p7_raw_log_isolated.layoutMsPerSnapshot.median} ms/snap (p95 ${b.p7_raw_log_isolated.layoutMsPerSnapshot.p95}) | style ${b.p7_raw_log.recalcStyleMsPerSnapshot.median} ms/snap (iso ${b.p7_raw_log_isolated.recalcStyleMsPerSnapshot.median}) | script ${b.p7_raw_log.scriptMsPerSnapshot.median} ms/snap | elements=${b.p7_raw_log.domElements.median} (cdpNodes=${b.p7_raw_log.domNodes.median})`
		);
		console.log(
			`  P9 SparseGrid (n=${b.p9_sparse_grid_mutations.totalMutationsPerRun.n}x${b.p9_sparse_grid_mutations.snapshotsPerRun}):  ${b.p9_sparse_grid_mutations.totalMutationsPerRun.median} mutations/20snaps (${b.p9_sparse_grid_mutations.mutationsPerSnapshot.median}/snap, cells=${b.p9_sparse_grid_mutations.distinctCellsMutatedPerRun.median}) | script ${b.p9_sparse_grid_mutations.scriptMsPerSnapshot.median} ms/snap | style ${b.p9_sparse_grid_mutations.recalcStyleMsPerSnapshot.median} ms/snap | layout ${b.p9_sparse_grid_mutations.layoutMsPerSnapshot.median} ms/snap`
		);
		console.log(
			`  P_storage (n=${b.p_storage_serialization.totalBytesPerTrial.n}x${b.p_storage_serialization.editsPerTrial}):    typing=${b.p_storage_serialization.typingBytesPerTrial.median} B (${b.p_storage_serialization.typingWriteCountPerTrial.median} writes), total=${b.p_storage_serialization.totalBytesPerTrial.median} B (${b.p_storage_serialization.writeCountPerTrial.median} writes, max=${b.p_storage_serialization.maxSingleWriteBytes} B)`
		);
	}
}

async function main(): Promise<void> {
	const options = parseArgs(process.argv.slice(2));
	if (options.help) {
		console.log(USAGE);
		return;
	}

	const rootDir = process.cwd();
	const fixture = loadBaseFixtureBytes(rootDir);
	const gitHead = runCommandText(['git', 'rev-parse', 'HEAD'], rootDir);
	const gitDirty = runCommandText(['git', 'status', '--porcelain'], rootDir).length > 0;
	const cpuList = cpus();

	const bridgeResult = options.skipBridge
		? null
		: await runBridgeBenchmarks(rootDir, fixture.bytes, options.ogregBin);

	let browserResult: BrowserBenchResult | null = null;
	if (!options.skipBrowser) {
		const buildDir = ensureBuiltSite(rootDir, options.rebuild);
		const wireVersion = detectWireVersion(rootDir, options.wireVersion);
		browserResult = await runBrowserBenchmarks(buildDir, fixture.bytes, wireVersion);
	}

	const report: BenchmarkReport = {
		schemaVersion: 1,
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
			'Capture verified BEFORE baseline at HEAD to compare against AFTER architecture (persistent OGP TCP bridge, zero-prose compact shell, always-mounted side inspector, roving grid tabindex, virtualized raw log, sparse cell updates, split localStorage keys). Accept gains only when improvement exceeds run-to-run spread with zero page errors and verified 256-byte checksums.',
		bridge: bridgeResult,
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
