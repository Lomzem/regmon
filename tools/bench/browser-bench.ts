import { chromium, type Browser, type CDPSession, type Page } from 'playwright';
import { spawnBuiltDeviceServer } from './mock-servers';
import { startMockOgpPeer, type MockOgpPeerHandle } from './ogp';
import {
	countWords,
	formatHexByte,
	generateRdlFixture,
	summarize,
	type NumericSummary
} from './stats';

export interface ProseBlockEntry {
	readonly view: string;
	readonly tag: string;
	readonly text: string;
	readonly words: number;
}

export interface ProseMetrics {
	readonly initialAndPopovers: {
		readonly blockCount: number;
		readonly wordCount: number;
		readonly blocks: readonly ProseBlockEntry[];
	};
	readonly allEmptyStates: {
		readonly blockCount: number;
		readonly wordCount: number;
		readonly blocks: readonly ProseBlockEntry[];
	};
}

export interface ViewportGeometry {
	readonly width: number;
	readonly height: number;
	readonly firstCellY: number;
	readonly firstCellWidth: number;
	readonly firstCellHeight: number;
	readonly gridBottomY: number;
	readonly completeVisibleCells: number;
	readonly totalCells: number;
	readonly visibleRatio: number;
}

export interface GeometrySuite {
	readonly desktop_1440x900: ViewportGeometry;
	readonly laptop_1366x768: ViewportGeometry;
	readonly laptop_1280x720: ViewportGeometry;
}

export interface LoadAndStabilityMetrics {
	readonly coldLoadRuns: number;
	readonly fcpMs: NumericSummary;
	readonly lcpMs: NumericSummary;
	readonly coldLoadClsMax: number;
	readonly transitionClsMax: number;
	readonly maxLandmarkDriftPx: number;
	readonly transitionStepsVerified: number;
	readonly populatedStorageClsByViewport: {
		readonly desktop_1440x900: number;
		readonly laptop_1366x768: number;
		readonly laptop_1280x720: number;
	};
}

export interface EfficiencyMetrics {
	readonly preSnapshotGridPresent: boolean;
	readonly gridTabStops: number;
	readonly arrowKeyNavigationWorks: boolean;
	readonly clicksToInspect8Adjacent: {
		readonly totalClicks: number;
		readonly selectClicks: number;
		readonly closeClicks: number;
		readonly modalBlockedGrid: boolean;
		readonly verifiedRegisters: number;
	};
	readonly clicksToReadHexDecBin: {
		readonly clicks: number;
		readonly simultaneousBasesVisible: boolean;
		readonly verifiedHex: boolean;
		readonly verifiedDec: boolean;
		readonly verifiedBin: boolean;
	};
	readonly hasRegisterByteCopyButton: boolean;
}

export interface SelectionLatencyMetrics {
	readonly warmupRuns: number;
	readonly verifiedSelections: number;
	readonly isModalInspector: boolean;
	readonly handlerMs: NumericSummary;
	readonly domMs: NumericSummary;
	readonly rafMs: NumericSummary;
	readonly cdpTotalsAcrossRuns: {
		readonly scriptMs: number;
		readonly recalcStyleMs: number;
		readonly layoutMs: number;
		readonly taskMs: number;
		readonly recalcStyleCount: number;
		readonly layoutCount: number;
	};
}

export interface UnrelatedLiveUpdateMetrics {
	readonly snapshots: number;
	readonly inspectedAddress: number;
	readonly inspectorMutations: number;
	readonly searchListMutations: number;
	readonly verifiedGridUpdates: number;
}

export interface RawLogPerfMetrics {
	readonly warmupSnapshots: number;
	readonly snapshotsPerBatch: number;
	readonly verifiedTotalSnapshots: number;
	readonly verifiedDomBatches: number;
	readonly rawLogVisible: boolean;
	readonly rawLogCharsFinal: number;
	readonly layoutMsPerBatch: NumericSummary;
	readonly layoutMsPerSnapshot: NumericSummary;
	readonly recalcStyleMsPerBatch: NumericSummary;
	readonly recalcStyleMsPerSnapshot: NumericSummary;
	readonly scriptMsPerBatch: NumericSummary;
	readonly scriptMsPerSnapshot: NumericSummary;
	readonly taskMsPerBatch: NumericSummary;
	readonly taskMsPerSnapshot: NumericSummary;
	readonly domNodes: NumericSummary;
	readonly domElements: NumericSummary;
	readonly jsHeapUsedBytes: NumericSummary;
	readonly postGcHeapBytes: NumericSummary;
}

export interface SparseGridMutationMetrics {
	readonly warmupRuns: number;
	readonly snapshotsPerRun: number;
	readonly verifiedTotalSnapshots: number;
	readonly totalMutationsPerRun: NumericSummary;
	readonly mutationsPerSnapshot: NumericSummary;
	readonly attributeMutationsPerRun: NumericSummary;
	readonly characterDataMutationsPerRun: NumericSummary;
	readonly childListMutationsPerRun: NumericSummary;
	readonly distinctCellsMutatedPerRun: NumericSummary;
	readonly scriptMsPerSnapshot: NumericSummary;
	readonly recalcStyleMsPerSnapshot: NumericSummary;
	readonly layoutMsPerSnapshot: NumericSummary;
}

export interface StorageSerializationMetrics {
	readonly warmupTrials: number;
	readonly editsPerTrial: number;
	readonly rdlBytes: number;
	readonly rdlConfirmedLoaded: boolean;
	readonly inputLabel: string;
	readonly typingWriteCountPerTrial: NumericSummary;
	readonly typingBytesPerTrial: NumericSummary;
	readonly writeCountPerTrial: NumericSummary;
	readonly totalBytesPerTrial: NumericSummary;
	readonly bytesPerEdit: NumericSummary;
	readonly maxSingleWriteBytes: number;
	readonly keysWritten: readonly string[];
}

export interface BrowserBenchResult {
	readonly chromiumVersion: string;
	readonly pageErrors: readonly string[];
	readonly loadAndStability: LoadAndStabilityMetrics;
	readonly u1_prose: ProseMetrics;
	readonly u2_u3_geometry: {
		readonly initial: GeometrySuite;
		readonly live: GeometrySuite;
	};
	readonly u6_to_u10_efficiency: EfficiencyMetrics;
	readonly p4_selection_latency: SelectionLatencyMetrics;
	readonly p5_unrelated_updates: UnrelatedLiveUpdateMetrics;
	readonly p7_raw_log: RawLogPerfMetrics;
	readonly p7_raw_log_isolated: RawLogPerfMetrics;
	readonly p9_sparse_grid_mutations: SparseGridMutationMetrics;
	readonly p_storage_serialization: StorageSerializationMetrics;
}

interface StorageWriteRecord {
	readonly key: string;
	readonly bytes: number;
}

interface BenchWindowState {
	storageWrites: StorageWriteRecord[];
	clsTotal: number;
	fcpMs: number | null;
	lcpMs: number | null;
	observer?: MutationObserver;
	mutationTotals: {
		total: number;
		attributes: number;
		characterData: number;
		childList: number;
		cells: Set<number>;
	};
}

interface BenchWindow extends Window {
	__regmonBench?: BenchWindowState;
}

interface CdpMetricsMap {
	readonly ScriptDuration: number;
	readonly RecalcStyleDuration: number;
	readonly LayoutDuration: number;
	readonly TaskDuration: number;
	readonly RecalcStyleCount: number;
	readonly LayoutCount: number;
	readonly Nodes: number;
	readonly JSHeapUsedSize: number;
}

interface RectSnapshot {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

interface LayoutShiftEntryLike extends PerformanceEntry {
	readonly value?: number;
	readonly hadRecentInput?: boolean;
}

const DEFAULT_VIEWPORT = { width: 1440, height: 900 } as const;
const SETTINGS_KEY = 'regmon.settings.v3';
const RDL_KEY = 'regmon.rdl.v2';

function round3(value: number): number {
	return Math.round(value * 1000) / 1000;
}

function round4(value: number): number {
	return Math.round(value * 10_000) / 10_000;
}

async function getCdpMetrics(cdp: CDPSession): Promise<CdpMetricsMap> {
	const response = await cdp.send('Performance.getMetrics');
	const table = new Map<string, number>();
	for (const entry of response.metrics) {
		table.set(entry.name, entry.value);
	}
	return {
		ScriptDuration: table.get('ScriptDuration') ?? 0,
		RecalcStyleDuration: table.get('RecalcStyleDuration') ?? 0,
		LayoutDuration: table.get('LayoutDuration') ?? 0,
		TaskDuration: table.get('TaskDuration') ?? 0,
		RecalcStyleCount: table.get('RecalcStyleCount') ?? 0,
		LayoutCount: table.get('LayoutCount') ?? 0,
		Nodes: table.get('Nodes') ?? 0,
		JSHeapUsedSize: table.get('JSHeapUsedSize') ?? 0
	};
}

async function waitTwoFrames(page: Page): Promise<void> {
	await page.evaluate(
		() =>
			new Promise<void>((resolve) => {
				requestAnimationFrame(() => {
					requestAnimationFrame(() => resolve());
				});
			})
	);
}

async function waitOneFrame(page: Page): Promise<void> {
	await page.evaluate(
		() =>
			new Promise<void>((resolve) => {
				requestAnimationFrame(() => resolve());
			})
	);
}

async function createBenchPage(
	browser: Browser,
	siteUrl: string,
	pageErrors: string[],
	options: {
		readonly viewport?: { readonly width: number; readonly height: number };
		readonly instrumentStorage?: boolean;
		readonly seedIntervalMs?: 100 | 250 | 1000;
		readonly seedPopulatedRdl?: string;
		readonly seedHost?: string;
		readonly seedPort?: number;
		readonly seedSlot?: number;
	} = {}
): Promise<{ readonly page: Page; readonly close: () => Promise<void> }> {
	const context = await browser.newContext({ viewport: options.viewport ?? DEFAULT_VIEWPORT });
	await context.addInitScript(
		({
			instrumentStorage,
			seedIntervalMs,
			seedPopulatedRdl,
			seedHost,
			seedPort,
			seedSlot,
			settingsKey,
			rdlKey
		}) => {
			const win = window as BenchWindow;
			const state: BenchWindowState = {
				storageWrites: [],
				clsTotal: 0,
				fcpMs: null,
				lcpMs: null,
				mutationTotals: {
					total: 0,
					attributes: 0,
					characterData: 0,
					childList: 0,
					cells: new Set<number>()
				}
			};
			win.__regmonBench = state;

			if (typeof PerformanceObserver !== 'undefined') {
				const supported = PerformanceObserver.supportedEntryTypes ?? [];
				if (supported.includes('paint')) {
					const paintObs = new PerformanceObserver((list) => {
						for (const entry of list.getEntries()) {
							if (entry.name === 'first-contentful-paint' && state.fcpMs === null) {
								state.fcpMs = entry.startTime;
							}
						}
					});
					paintObs.observe({ type: 'paint', buffered: true });
				}
				if (supported.includes('largest-contentful-paint')) {
					const lcpObs = new PerformanceObserver((list) => {
						const entries = list.getEntries();
						const last = entries[entries.length - 1];
						if (last) state.lcpMs = last.startTime;
					});
					lcpObs.observe({ type: 'largest-contentful-paint', buffered: true });
				}
				if (supported.includes('layout-shift')) {
					const clsObs = new PerformanceObserver((list) => {
						for (const entry of list.getEntries()) {
							const shift = entry as LayoutShiftEntryLike;
							if (typeof shift.value === 'number' && !shift.hadRecentInput) {
								state.clsTotal += shift.value;
							}
						}
					});
					clsObs.observe({ type: 'layout-shift', buffered: true });
				}
			}

			if (seedIntervalMs !== undefined || seedPopulatedRdl !== undefined) {
				localStorage.setItem(
					settingsKey,
					JSON.stringify({
						transportMode: 'network',
						intervalMs: seedIntervalMs ?? 250,
						host: seedHost ?? '',
						port: String(seedPort ?? 5253),
						slot: String(seedSlot ?? 1),
						watches: seedPopulatedRdl ? [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] : []
					})
				);
			}
			if (seedPopulatedRdl) {
				localStorage.setItem(
					rdlKey,
					JSON.stringify({ fileName: 'bench.rdl', source: seedPopulatedRdl })
				);
			}

			if (instrumentStorage) {
				const descriptor = Object.getOwnPropertyDescriptor(Storage.prototype, 'setItem');
				const nativeSetItem =
					typeof descriptor?.value === 'function'
						? (descriptor.value as (this: Storage, key: string, value: string) => void)
						: null;
				if (nativeSetItem) {
					Storage.prototype.setItem = function patchedSetItem(
						this: Storage,
						key: string,
						value: string
					): void {
						nativeSetItem.call(this, key, value);
						state.storageWrites.push({ key, bytes: value.length });
					};
				}
			}
		},
		{
			instrumentStorage: options.instrumentStorage ?? false,
			seedIntervalMs: options.seedIntervalMs,
			seedPopulatedRdl: options.seedPopulatedRdl,
			seedHost: options.seedHost,
			seedPort: options.seedPort,
			seedSlot: options.seedSlot,
			settingsKey: SETTINGS_KEY,
			rdlKey: RDL_KEY
		}
	);
	const page = await context.newPage();
	page.on('pageerror', (error) => pageErrors.push(error.message));
	await page.goto(siteUrl, { waitUntil: 'load' });
	await page.evaluate(() => document.fonts.ready);
	await waitTwoFrames(page);
	return {
		page,
		close: () => context.close()
	};
}

async function pauseIfRunning(page: Page): Promise<void> {
	const pauseBtn = page.getByRole('button', { name: /^Pause$/i }).first();
	if (!(await pauseBtn.isVisible().catch(() => false))) return;
	if ((await pauseBtn.getAttribute('aria-pressed')) !== 'true') {
		await pauseBtn.click();
		await waitOneFrame(page);
	}
}

async function connectToServerTarget(
	page: Page,
	peer: MockOgpPeerHandle,
	options: { readonly slot?: number; readonly pauseAfterConnect?: boolean } = {}
): Promise<void> {
	const slot = options.slot ?? peer.fpgaraSlot;
	const hostInput = page.locator('input[aria-label="Host"]').first();
	await hostInput.fill('127.0.0.1');

	const slotInput = page.locator('input[aria-label="Slot"]').first();
	await slotInput.fill(String(slot));

	const portToggle = page.locator('[data-testid="port-toggle"]').first();
	await portToggle.click();
	const portInput = page.locator('#device-port-input').first();
	await portInput.waitFor({ state: 'visible' });
	await portInput.fill(String(peer.port));
	await page.keyboard.press('Escape');
	await waitOneFrame(page);

	const beforeCommands = peer.getCommandCount();
	const connectBtn = page.getByRole('button', { name: /^Connect$/i }).first();
	await connectBtn.click();
	await peer.waitForCommandCount(beforeCommands + 1, 10_000);
	await page.waitForFunction(
		() => {
			const cells = document.querySelectorAll('[data-register-address]');
			if (cells.length !== 256) return false;
			const firstText = (cells[0].textContent ?? '').trim();
			return firstText.length > 0 && firstText !== '--';
		},
		undefined,
		{ timeout: 10_000 }
	);
	if (options.pauseAfterConnect ?? true) {
		await pauseIfRunning(page);
	}
	await waitTwoFrames(page);
}

async function uploadRdlFixture(page: Page, rdlSource: string): Promise<boolean> {
	const fileInput = page.locator('input[type="file"]').first();
	await fileInput.setInputFiles({
		name: 'bench.rdl',
		mimeType: 'text/plain',
		buffer: Buffer.from(rdlSource, 'utf8')
	});
	await page
		.waitForFunction(() => document.body.innerText.includes('bench.rdl'), undefined, {
			timeout: 10_000
		})
		.catch(() => undefined);
	await waitTwoFrames(page);
	return page.evaluate(() => document.body.innerText.includes('bench.rdl'));
}

async function captureLandmarkRects(
	page: Page,
	includeGridCells: boolean
): Promise<Record<string, RectSnapshot>> {
	return page.evaluate((withCells) => {
		const tabs = document.querySelectorAll('[role="tablist"] [role="tab"]');
		const entries: Array<[string, Element | null]> = [
			['header', document.querySelector('header')],
			['connection-control', document.querySelector('[data-testid="connection-control"]')],
			['workspace-toolbar', document.querySelector('[data-testid="workspace-toolbar"]')],
			['tab-registers', tabs[0] ?? null],
			['tab-watch', tabs[1] ?? null],
			['tab-log', tabs[2] ?? null],
			['rdl-control', document.querySelector('[data-testid="rdl-control"]')],
			['workspace-panel', document.querySelector('[data-testid="workspace-panel"]')],
			['register-inspector', document.querySelector('[data-testid="register-inspector"]')],
			['tile-hex', document.querySelector('[aria-label="Copy Hex"]')],
			['tile-dec', document.querySelector('[aria-label="Copy Dec"]')],
			['tile-bin', document.querySelector('[aria-label="Copy Bin"]')],
			['bit-grid', document.querySelector('[data-testid="bit-grid"]')],
			['inspector-fields', document.querySelector('[data-testid="inspector-fields"]')]
		];
		if (withCells) {
			entries.push(['cell-0', document.querySelector('[data-register-address="0"]')]);
			entries.push(['cell-255', document.querySelector('[data-register-address="255"]')]);
		}
		const out: Record<string, RectSnapshot> = {};
		for (const [name, el] of entries) {
			if (!el) continue;
			const r = el.getBoundingClientRect();
			out[name] = { x: r.x, y: r.y, width: r.width, height: r.height };
		}
		return out;
	}, includeGridCells);
}

function computeMaxDriftPx(
	baseline: Readonly<Record<string, RectSnapshot>>,
	current: Readonly<Record<string, RectSnapshot>>
): number {
	let maxDrift = 0;
	for (const [name, rect] of Object.entries(current)) {
		const base = baseline[name];
		if (!base) continue;
		const delta = Math.max(
			Math.abs(base.x - rect.x),
			Math.abs(base.y - rect.y),
			Math.abs(base.width - rect.width),
			Math.abs(base.height - rect.height)
		);
		if (delta > maxDrift) maxDrift = delta;
	}
	return maxDrift;
}

async function readPageCls(page: Page): Promise<number> {
	return page.evaluate(() => (window as BenchWindow).__regmonBench?.clsTotal ?? 0);
}

async function measureLoadAndStability(
	browser: Browser,
	siteUrl: string,
	peer: MockOgpPeerHandle,
	rdlSource: string,
	pageErrors: string[]
): Promise<LoadAndStabilityMetrics> {
	const coldLoadRuns = 10;
	const fcpSamples: number[] = [];
	const lcpSamples: number[] = [];
	let coldLoadClsMax = 0;

	for (let run = 0; run < coldLoadRuns; run += 1) {
		const session = await createBenchPage(browser, siteUrl, pageErrors);
		const metrics = await session.page.evaluate(() => {
			const state = (window as BenchWindow).__regmonBench;
			return {
				fcpMs: state?.fcpMs ?? null,
				lcpMs: state?.lcpMs ?? null,
				cls: state?.clsTotal ?? 0
			};
		});
		await session.close();
		if (metrics.fcpMs === null || metrics.lcpMs === null) {
			throw new Error(`Missing FCP/LCP on cold load run ${run}: ${JSON.stringify(metrics)}`);
		}
		fcpSamples.push(metrics.fcpMs);
		lcpSamples.push(metrics.lcpMs);
		if (metrics.cls > coldLoadClsMax) coldLoadClsMax = metrics.cls;
	}

	const populatedCls = { desktop_1440x900: 0, laptop_1366x768: 0, laptop_1280x720: 0 };
	const vpList = [
		{ key: 'desktop_1440x900' as const, width: 1440, height: 900 },
		{ key: 'laptop_1366x768' as const, width: 1366, height: 768 },
		{ key: 'laptop_1280x720' as const, width: 1280, height: 720 }
	];
	for (const vp of vpList) {
		const session = await createBenchPage(browser, siteUrl, pageErrors, {
			viewport: { width: vp.width, height: vp.height },
			seedIntervalMs: 1000,
			seedPopulatedRdl: rdlSource,
			seedHost: '127.0.0.1',
			seedPort: peer.port,
			seedSlot: peer.fpgaraSlot
		});
		const cls = await readPageCls(session.page);
		populatedCls[vp.key] = round4(cls);
		await session.close();
	}

	// Full live transition stability test against real dist/server.js + mock OGP peer
	peer.setMode('increment');
	const session = await createBenchPage(browser, siteUrl, pageErrors, { seedIntervalMs: 1000 });
	const page = session.page;
	const baseline = await captureLandmarkRects(page, true);
	let maxLandmarkDriftPx = 0;
	let transitionStepsVerified = 0;

	const recordDrift = async (includeCells = true): Promise<void> => {
		await waitTwoFrames(page);
		const current = await captureLandmarkRects(page, includeCells);
		const drift = computeMaxDriftPx(baseline, current);
		if (drift > maxLandmarkDriftPx) maxLandmarkDriftPx = drift;
		transitionStepsVerified += 1;
	};

	await connectToServerTarget(page, peer, { pauseAfterConnect: true });
	await recordDrift(true);

	await clickRefreshOnce(page, peer);
	await recordDrift(true);

	await uploadRdlFixture(page, rdlSource);
	await recordDrift(true);

	await page.locator('[data-register-address="1"]').first().click();
	await recordDrift(true);

	await page.locator('button[aria-label="Pin"]').first().click();
	await recordDrift(true);

	await page.getByRole('tab', { name: /Watch/i }).first().click();
	await recordDrift(false);

	await page.getByRole('tab', { name: /^Log$/i }).first().click();
	await recordDrift(false);

	await page
		.getByRole('tab', { name: /^Registers$/i })
		.first()
		.click();
	await recordDrift(true);

	await page
		.getByRole('button', { name: /^Clear RDL$/i })
		.first()
		.click();
	await recordDrift(true);

	await page
		.getByRole('button', { name: /^Disconnect$/i })
		.first()
		.click();
	await recordDrift(true);

	const transitionClsMax = await readPageCls(page);
	await session.close();

	return {
		coldLoadRuns,
		fcpMs: summarize(fcpSamples),
		lcpMs: summarize(lcpSamples),
		coldLoadClsMax: round4(coldLoadClsMax),
		transitionClsMax: round4(transitionClsMax),
		maxLandmarkDriftPx: round4(maxLandmarkDriftPx),
		transitionStepsVerified,
		populatedStorageClsByViewport: populatedCls
	};
}

async function extractVisibleProseBlocks(page: Page, viewName: string): Promise<ProseBlockEntry[]> {
	const rawBlocks = await page.evaluate((view) => {
		const TELEMETRY_RE =
			/^(?:\d[\d,]*\s+lines|0x[0-9A-Fa-f]+|--|\[\d+:\d+\]|\d+\s+fields?|\d+\s+mapped|Snapshot\s+\d{2}:\d{2}:\d{2})$/i;
		const PROSE_SELECTOR =
			'p, small, figcaption, [data-slot="alert-description"], [data-slot="dialog-description"]';
		const results: Array<{ view: string; tag: string; text: string }> = [];
		const seenText = new Set<string>();

		function isElementVisible(el: Element): boolean {
			const htmlEl = el as HTMLElement;
			if (typeof htmlEl.checkVisibility === 'function') return htmlEl.checkVisibility();
			const rect = el.getBoundingClientRect();
			return rect.width > 0 && rect.height > 0;
		}

		function extractCleanText(el: Element): string {
			const clone = el.cloneNode(true) as HTMLElement;
			for (const child of clone.querySelectorAll('button, svg, [aria-hidden="true"]')) {
				child.remove();
			}
			return (clone.textContent ?? '').replace(/\s+/gu, ' ').trim();
		}

		function recordIfValid(el: Element, text: string): void {
			if (text.length === 0 || TELEMETRY_RE.test(text) || seenText.has(text)) return;
			seenText.add(text);
			results.push({ view, tag: el.tagName.toLowerCase(), text });
		}

		for (const el of document.querySelectorAll(PROSE_SELECTOR)) {
			if (!isElementVisible(el)) continue;
			if (el.closest('button, [role="status"], [role="tab"], [aria-hidden="true"]')) continue;
			recordIfValid(el, extractCleanText(el));
		}

		for (const el of document.querySelectorAll('span, div')) {
			if (!isElementVisible(el)) continue;
			if (
				el.closest(
					`${PROSE_SELECTOR}, button, pre, code, h1, h2, h3, h4, h5, h6, label, [role="status"], [role="tab"], [role="grid"], [role="region"], [aria-hidden="true"]`
				)
			) {
				continue;
			}
			if (el.querySelector('p, div, section, ul, ol, table, button, input, select')) continue;
			const text = extractCleanText(el);
			const words = text.split(/\s+/u).filter((token) => /[\p{L}\p{N}]/u.test(token)).length;
			if (words > 3 || (words >= 2 && /[.!?:]$/.test(text))) {
				recordIfValid(el, text);
			}
		}

		return results;
	}, viewName);

	return rawBlocks.map((entry) => ({ ...entry, words: countWords(entry.text) }));
}

function dedupeProseBlocks(blocks: readonly ProseBlockEntry[]): {
	readonly blockCount: number;
	readonly wordCount: number;
	readonly blocks: readonly ProseBlockEntry[];
} {
	const seen = new Set<string>();
	const unique: ProseBlockEntry[] = [];
	for (const block of blocks) {
		if (seen.has(block.text)) continue;
		seen.add(block.text);
		unique.push(block);
	}
	const wordCount = unique.reduce((sum, entry) => sum + entry.words, 0);
	return { blockCount: unique.length, wordCount, blocks: unique };
}

async function measureProse(
	browser: Browser,
	siteUrl: string,
	pageErrors: string[]
): Promise<ProseMetrics> {
	const session = await createBenchPage(browser, siteUrl, pageErrors);
	const page = session.page;
	const defaultBlocks = await extractVisibleProseBlocks(page, 'initial');

	const portToggle = page.locator('[data-testid="port-toggle"]').first();
	await portToggle.click();
	await waitOneFrame(page);
	const popoverBlocks = await extractVisibleProseBlocks(page, 'port-popover');
	await page.keyboard.press('Escape');
	await waitOneFrame(page);

	const initialAndPopovers = dedupeProseBlocks([...defaultBlocks, ...popoverBlocks]);

	const extraTabBlocks: ProseBlockEntry[] = [];
	await page.getByRole('tab', { name: /Watch/i }).first().click();
	await waitTwoFrames(page);
	extraTabBlocks.push(...(await extractVisibleProseBlocks(page, 'watchlist-empty')));

	await page.getByRole('tab', { name: /^Log$/i }).first().click();
	await waitTwoFrames(page);
	extraTabBlocks.push(...(await extractVisibleProseBlocks(page, 'raw-log-empty')));

	await session.close();
	return {
		initialAndPopovers,
		allEmptyStates: dedupeProseBlocks([...initialAndPopovers.blocks, ...extraTabBlocks])
	};
}

async function measureViewportGeometry(
	page: Page,
	width: number,
	height: number
): Promise<ViewportGeometry> {
	await page.setViewportSize({ width, height });
	await page.evaluate(() => window.scrollTo(0, 0));
	await waitTwoFrames(page);
	return page.evaluate(
		({ vpWidth, vpHeight }) => {
			const cells = Array.from(document.querySelectorAll('[data-register-address]'));
			if (cells.length !== 256) {
				throw new Error(`Expected 256 register cells, found ${cells.length}`);
			}
			const firstRect = cells[0].getBoundingClientRect();
			const lastRect = cells[255].getBoundingClientRect();
			let completeVisibleCells = 0;
			for (const cell of cells) {
				const rect = cell.getBoundingClientRect();
				const fullyInside =
					rect.width > 0 &&
					rect.height > 0 &&
					rect.top >= 0 &&
					rect.left >= 0 &&
					rect.bottom <= vpHeight &&
					rect.right <= vpWidth;
				if (fullyInside) completeVisibleCells += 1;
			}
			return {
				width: vpWidth,
				height: vpHeight,
				firstCellY: Math.round(firstRect.top * 100) / 100,
				firstCellWidth: Math.round(firstRect.width * 100) / 100,
				firstCellHeight: Math.round(firstRect.height * 100) / 100,
				gridBottomY: Math.round(lastRect.bottom * 100) / 100,
				completeVisibleCells,
				totalCells: 256,
				visibleRatio: Math.round((completeVisibleCells / 256) * 10000) / 10000
			};
		},
		{ vpWidth: width, vpHeight: height }
	);
}

async function measureGeometrySuite(page: Page): Promise<GeometrySuite> {
	const desktop = await measureViewportGeometry(page, 1440, 900);
	const laptop1366 = await measureViewportGeometry(page, 1366, 768);
	const laptop1280 = await measureViewportGeometry(page, 1280, 720);
	await page.setViewportSize(DEFAULT_VIEWPORT);
	await waitTwoFrames(page);
	return {
		desktop_1440x900: desktop,
		laptop_1366x768: laptop1366,
		laptop_1280x720: laptop1280
	};
}

async function getInspectorText(page: Page): Promise<string> {
	return page.evaluate(() => {
		const container =
			document.querySelector('[data-testid="register-inspector"]') ??
			document.querySelector('aside');
		return container?.textContent?.replace(/\s+/gu, ' ').trim() ?? '';
	});
}

async function measureGeometryAndEfficiency(
	browser: Browser,
	siteUrl: string,
	peer: MockOgpPeerHandle,
	baseBytes: Uint8Array,
	pageErrors: string[]
): Promise<{
	readonly geometry: { readonly initial: GeometrySuite; readonly live: GeometrySuite };
	readonly efficiency: EfficiencyMetrics;
}> {
	peer.setMode('baseline');
	const session = await createBenchPage(browser, siteUrl, pageErrors, { seedIntervalMs: 1000 });
	const page = session.page;

	const preSnapshotGridPresent = await page.evaluate(
		() => document.querySelectorAll('[data-register-address]').length === 256
	);
	const initial = await measureGeometrySuite(page);

	await connectToServerTarget(page, peer, { pauseAfterConnect: true });
	const live = await measureGeometrySuite(page);

	const gridTabStops = await page.evaluate(() => {
		const container = document.querySelector('[data-testid="register-grid"]');
		if (!container) return 0;
		let stops = 0;
		for (const el of container.querySelectorAll('button, [tabindex]')) {
			const htmlEl = el as HTMLElement;
			if (htmlEl.tabIndex >= 0) stops += 1;
		}
		return stops;
	});

	const cellLocator = page.locator('[data-register-address]');
	await cellLocator.nth(0).focus();
	await page.keyboard.press('ArrowRight');
	const arrowKeyNavigationWorks = await page.evaluate(() => {
		const cells = document.querySelectorAll('[data-register-address]');
		return document.activeElement === cells[1];
	});

	let verifiedRegisters = 0;
	for (let addr = 0; addr < 8; addr += 1) {
		await cellLocator.nth(addr).click();
		await waitTwoFrames(page);
		const text = (await getInspectorText(page)).toUpperCase();
		const expectedAddr = `0X${formatHexByte(addr)}`;
		const expectedVal = formatHexByte(baseBytes[addr]);
		if (text.includes(expectedAddr) && text.includes(expectedVal)) {
			verifiedRegisters += 1;
		}
	}

	await cellLocator.nth(0).click();
	await waitTwoFrames(page);
	const inspectorText = await getInspectorText(page);
	const expectedHex = `0x${formatHexByte(baseBytes[0])}`;
	const expectedDec = String(baseBytes[0]);
	const rawBin = baseBytes[0].toString(2).padStart(8, '0');
	const verifiedHex = inspectorText.toUpperCase().includes(expectedHex.toUpperCase());
	const verifiedDec = new RegExp(`\\b${expectedDec}\\b`).test(inspectorText);
	const verifiedBin = new RegExp(`${rawBin.slice(0, 4)}\\s*${rawBin.slice(4)}`).test(inspectorText);

	const hasRegisterByteCopyButton = await page.evaluate(() => {
		const container = document.querySelector('[data-testid="register-inspector"]');
		if (!container) return false;
		return Array.from(container.querySelectorAll('button')).some((button) =>
			/copy/i.test(`${button.textContent ?? ''} ${button.getAttribute('aria-label') ?? ''}`)
		);
	});

	await session.close();
	return {
		geometry: { initial, live },
		efficiency: {
			preSnapshotGridPresent,
			gridTabStops,
			arrowKeyNavigationWorks,
			clicksToInspect8Adjacent: {
				totalClicks: 8,
				selectClicks: 8,
				closeClicks: 0,
				modalBlockedGrid: false,
				verifiedRegisters
			},
			clicksToReadHexDecBin: {
				clicks: 0,
				simultaneousBasesVisible: verifiedHex && verifiedDec && verifiedBin,
				verifiedHex,
				verifiedDec,
				verifiedBin
			},
			hasRegisterByteCopyButton
		}
	};
}

async function measureSingleSelection(
	page: Page,
	address: number,
	expectedHexByte: string
): Promise<{
	readonly handlerMs: number;
	readonly domMs: number;
	readonly rafMs: number;
	readonly verified: boolean;
	readonly isModal: boolean;
}> {
	return page.evaluate(
		async ({ addr, expectedByte }) => {
			const cell = document.querySelector(
				`[data-register-address="${addr}"]`
			) as HTMLElement | null;
			if (!cell) throw new Error(`Missing register cell ${addr}`);

			const expectedAddr = `0X${addr.toString(16).padStart(2, '0').toUpperCase()}`;
			const expectedName = `REGISTER ${addr}`;
			const matches = (): boolean => {
				const text =
					document
						.querySelector('[data-testid="register-inspector"]')
						?.textContent?.toUpperCase() ?? '';
				return (
					text.includes(expectedAddr) && text.includes(expectedName) && text.includes(expectedByte)
				);
			};

			const started = performance.now();
			cell.click();
			const handlerMs = performance.now() - started;

			await Promise.resolve();
			await Promise.resolve();
			if (!matches()) {
				await new Promise<void>((resolve) => {
					const observer = new MutationObserver(() => {
						if (!matches()) return;
						observer.disconnect();
						resolve();
					});
					observer.observe(document.body, {
						subtree: true,
						childList: true,
						characterData: true
					});
					setTimeout(() => {
						observer.disconnect();
						resolve();
					}, 200);
				});
			}
			const domMs = performance.now() - started;
			const rafMs = await new Promise<number>((resolve) => {
				requestAnimationFrame(() => resolve(performance.now() - started));
			});
			return {
				handlerMs,
				domMs,
				rafMs,
				verified: matches(),
				isModal: document.querySelector('[role="dialog"]') !== null
			};
		},
		{ addr: address, expectedByte: expectedHexByte.toUpperCase() }
	);
}

async function measureSelectionLatency(
	browser: Browser,
	siteUrl: string,
	peer: MockOgpPeerHandle,
	baseBytes: Uint8Array,
	rdlSource: string,
	pageErrors: string[]
): Promise<SelectionLatencyMetrics> {
	peer.setMode('baseline');
	const session = await createBenchPage(browser, siteUrl, pageErrors, { seedIntervalMs: 1000 });
	const page = session.page;
	const cdp = await page.context().newCDPSession(page);
	await cdp.send('Performance.enable');

	await uploadRdlFixture(page, rdlSource);
	await connectToServerTarget(page, peer, { pauseAfterConnect: true });

	const warmupRuns = 3;
	for (let index = 0; index < warmupRuns; index += 1) {
		await measureSingleSelection(page, index, formatHexByte(baseBytes[index]));
	}

	const beforeCdp = await getCdpMetrics(cdp);
	const handlerSamples: number[] = [];
	const domSamples: number[] = [];
	const rafSamples: number[] = [];
	let verifiedSelections = 0;
	let isModalInspector = false;

	for (let index = 0; index < 21; index += 1) {
		const sample = await measureSingleSelection(page, index, formatHexByte(baseBytes[index]));
		isModalInspector = sample.isModal;
		if (sample.verified) verifiedSelections += 1;
		handlerSamples.push(sample.handlerMs);
		domSamples.push(sample.domMs);
		rafSamples.push(sample.rafMs);
	}

	const afterCdp = await getCdpMetrics(cdp);
	await session.close();

	if (verifiedSelections !== 21) {
		throw new Error(`Expected 21 verified selections, got ${verifiedSelections}`);
	}

	return {
		warmupRuns,
		verifiedSelections,
		isModalInspector,
		handlerMs: summarize(handlerSamples),
		domMs: summarize(domSamples),
		rafMs: summarize(rafSamples),
		cdpTotalsAcrossRuns: {
			scriptMs: round3((afterCdp.ScriptDuration - beforeCdp.ScriptDuration) * 1000),
			recalcStyleMs: round3((afterCdp.RecalcStyleDuration - beforeCdp.RecalcStyleDuration) * 1000),
			layoutMs: round3((afterCdp.LayoutDuration - beforeCdp.LayoutDuration) * 1000),
			taskMs: round3((afterCdp.TaskDuration - beforeCdp.TaskDuration) * 1000),
			recalcStyleCount: Math.round(afterCdp.RecalcStyleCount - beforeCdp.RecalcStyleCount),
			layoutCount: Math.round(afterCdp.LayoutCount - beforeCdp.LayoutCount)
		}
	};
}

async function clickRefreshOnce(page: Page, peer: MockOgpPeerHandle): Promise<void> {
	const expectedCount = peer.getCommandCount() + 1;
	await page.evaluate(() => {
		const buttons = Array.from(document.querySelectorAll('button'));
		const refreshBtn = buttons.find((button) =>
			/\brefresh\b/i.test(`${button.textContent ?? ''} ${button.getAttribute('aria-label') ?? ''}`)
		);
		if (!refreshBtn) throw new Error('Could not find Refresh button');
		refreshBtn.click();
	});
	await peer.waitForCommandCount(expectedCount);
	await waitOneFrame(page);
}

async function measureUnrelatedLiveUpdates(
	browser: Browser,
	siteUrl: string,
	peer: MockOgpPeerHandle,
	rdlSource: string,
	pageErrors: string[]
): Promise<UnrelatedLiveUpdateMetrics> {
	peer.setMode('baseline');
	const session = await createBenchPage(browser, siteUrl, pageErrors, { seedIntervalMs: 1000 });
	const page = session.page;
	await uploadRdlFixture(page, rdlSource);
	await connectToServerTarget(page, peer, { pauseAfterConnect: true });

	await page.locator('[data-register-address="0"]').first().click();
	const findInput = page.locator('input[aria-label="Find register"]').first();
	await findInput.click();
	await findInput.fill('Register');
	await waitTwoFrames(page);

	await page.evaluate(() => {
		const inspector = document.querySelector('[data-testid="register-inspector"]');
		const findList = document.querySelector('#find-results');
		const counters = { inspector: 0, searchList: 0 };
		const observers: MutationObserver[] = [];
		if (inspector) {
			const obs = new MutationObserver((records) => {
				counters.inspector += records.length;
			});
			obs.observe(inspector, {
				subtree: true,
				childList: true,
				attributes: true,
				characterData: true
			});
			observers.push(obs);
		}
		if (findList) {
			const obs = new MutationObserver((records) => {
				counters.searchList += records.length;
			});
			obs.observe(findList, {
				subtree: true,
				childList: true,
				attributes: true,
				characterData: true
			});
			observers.push(obs);
		}
		(
			window as Window & {
				__p5State?: { counters: typeof counters; observers: MutationObserver[] };
			}
		).__p5State = { counters, observers };
	});

	peer.resetSparse();
	peer.setMode('unrelated');
	const snapshots = 100;
	let verifiedGridUpdates = 0;

	for (let step = 0; step < snapshots; step += 1) {
		await clickRefreshOnce(page, peer);
		const mutation = peer.getLastSparseMutation();
		if (!mutation) continue;
		const expectedHex = formatHexByte(mutation.value);
		const matched = await page
			.waitForFunction(
				({ addr, hex }) => {
					const cell = document.querySelector(`[data-register-address="${addr}"]`);
					return (cell?.textContent ?? '').trim().toUpperCase() === hex;
				},
				{ addr: mutation.address, hex: expectedHex },
				{ timeout: 3_000 }
			)
			.then(() => true)
			.catch(() => false);
		if (matched) verifiedGridUpdates += 1;
	}

	await waitTwoFrames(page);
	const result = await page.evaluate(() => {
		const win = window as Window & {
			__p5State?: {
				counters: { inspector: number; searchList: number };
				observers: MutationObserver[];
			};
		};
		for (const obs of win.__p5State?.observers ?? []) obs.disconnect();
		return win.__p5State?.counters ?? { inspector: -1, searchList: -1 };
	});

	await session.close();
	return {
		snapshots,
		inspectedAddress: 0,
		inspectorMutations: result.inspector,
		searchListMutations: result.searchList,
		verifiedGridUpdates
	};
}

async function measureRawLogPerformance(
	browser: Browser,
	siteUrl: string,
	peer: MockOgpPeerHandle,
	pageErrors: string[],
	selectUnmutatedAddress = false
): Promise<RawLogPerfMetrics> {
	peer.setMode('raw-log');
	const session = await createBenchPage(browser, siteUrl, pageErrors, { seedIntervalMs: 1000 });
	const page = session.page;
	const cdp = await page.context().newCDPSession(page);
	await cdp.send('Performance.enable');
	await cdp.send('HeapProfiler.enable');

	// Keep SSE stream active (unpaused at 1000ms cadence) so switching to Log tab enables raw=1
	// and each manual Refresh click drives an immediate server->SSE raw=1 push!
	await connectToServerTarget(page, peer, { pauseAfterConnect: false });
	if (selectUnmutatedAddress) {
		await page.locator('[data-register-address="255"]').first().click();
		await waitOneFrame(page);
	}
	await page.getByRole('tab', { name: /^Log$/i }).first().click();
	await page.waitForFunction(
		() => (document.querySelector('[data-testid="raw-log"]')?.textContent ?? '').includes('00:'),
		undefined,
		{ timeout: 10_000 }
	);
	await waitTwoFrames(page);

	const warmupSnapshots = 45;
	for (let step = 0; step < warmupSnapshots; step += 1) {
		await clickRefreshOnce(page, peer);
	}

	const batches = 7;
	const snapshotsPerBatch = 50;
	const layoutPerBatch: number[] = [];
	const layoutPerSnap: number[] = [];
	const stylePerBatch: number[] = [];
	const stylePerSnap: number[] = [];
	const scriptPerBatch: number[] = [];
	const scriptPerSnap: number[] = [];
	const taskPerBatch: number[] = [];
	const taskPerSnap: number[] = [];
	const domNodesSamples: number[] = [];
	const domElementsSamples: number[] = [];
	const heapSamples: number[] = [];
	const postGcHeapSamples: number[] = [];
	let verifiedTotalSnapshots = 0;
	let verifiedDomBatches = 0;

	for (let batch = 0; batch < batches; batch += 1) {
		await cdp.send('HeapProfiler.collectGarbage');
		const beforeCdp = await getCdpMetrics(cdp);
		const beforeCommands = peer.getCommandCount();

		for (let step = 0; step < snapshotsPerBatch; step += 1) {
			await clickRefreshOnce(page, peer);
		}
		await waitTwoFrames(page);

		const afterCdp = await getCdpMetrics(cdp);
		const delivered = peer.getCommandCount() - beforeCommands;
		if (delivered < snapshotsPerBatch) {
			throw new Error(`Expected >= ${snapshotsPerBatch} delivered snapshots, got ${delivered}`);
		}
		const expectedRow0 = peer.getLastRawLogLine0();
		if (!expectedRow0) {
			throw new Error('Mock OGP peer did not record expected raw log row 00:');
		}
		await page.waitForFunction(
			(marker) =>
				(document.querySelector('[data-testid="raw-log"]')?.textContent ?? '').includes(marker),
			expectedRow0,
			{ timeout: 3_000 }
		);
		verifiedDomBatches += 1;
		verifiedTotalSnapshots += delivered;

		await cdp.send('HeapProfiler.collectGarbage');
		const postGcCdp = await getCdpMetrics(cdp);

		const layoutMs = (afterCdp.LayoutDuration - beforeCdp.LayoutDuration) * 1000;
		const styleMs = (afterCdp.RecalcStyleDuration - beforeCdp.RecalcStyleDuration) * 1000;
		const scriptMs = (afterCdp.ScriptDuration - beforeCdp.ScriptDuration) * 1000;
		const taskMs = (afterCdp.TaskDuration - beforeCdp.TaskDuration) * 1000;

		layoutPerBatch.push(layoutMs);
		layoutPerSnap.push(layoutMs / delivered);
		stylePerBatch.push(styleMs);
		stylePerSnap.push(styleMs / delivered);
		scriptPerBatch.push(scriptMs);
		scriptPerSnap.push(scriptMs / delivered);
		taskPerBatch.push(taskMs);
		taskPerSnap.push(taskMs / delivered);
		domNodesSamples.push(afterCdp.Nodes);
		domElementsSamples.push(await page.evaluate(() => document.querySelectorAll('*').length));
		heapSamples.push(afterCdp.JSHeapUsedSize);
		postGcHeapSamples.push(postGcCdp.JSHeapUsedSize);
	}

	const logState = await page.evaluate(() => {
		const el = document.querySelector('[data-testid="raw-log"]') as HTMLElement | null;
		const visible = el
			? typeof el.checkVisibility === 'function'
				? el.checkVisibility()
				: el.getBoundingClientRect().height > 0
			: false;
		return { visible, chars: el?.textContent?.length ?? 0 };
	});

	await session.close();
	return {
		warmupSnapshots,
		snapshotsPerBatch,
		verifiedTotalSnapshots,
		verifiedDomBatches,
		rawLogVisible: logState.visible,
		rawLogCharsFinal: logState.chars,
		layoutMsPerBatch: summarize(layoutPerBatch),
		layoutMsPerSnapshot: summarize(layoutPerSnap),
		recalcStyleMsPerBatch: summarize(stylePerBatch),
		recalcStyleMsPerSnapshot: summarize(stylePerSnap),
		scriptMsPerBatch: summarize(scriptPerBatch),
		scriptMsPerSnapshot: summarize(scriptPerSnap),
		taskMsPerBatch: summarize(taskPerBatch),
		taskMsPerSnapshot: summarize(taskPerSnap),
		domNodes: summarize(domNodesSamples),
		domElements: summarize(domElementsSamples),
		jsHeapUsedBytes: summarize(heapSamples),
		postGcHeapBytes: summarize(postGcHeapSamples)
	};
}

async function runSingleSparseMutationBatch(
	page: Page,
	peer: MockOgpPeerHandle,
	snapshotsPerRun: number
): Promise<{
	readonly total: number;
	readonly attributes: number;
	readonly characterData: number;
	readonly childList: number;
	readonly distinctCellsMutated: number;
}> {
	await page.evaluate(() => {
		const win = window as BenchWindow;
		const state = win.__regmonBench;
		if (!state) throw new Error('Missing bench state');
		state.observer?.disconnect();
		state.mutationTotals = {
			total: 0,
			attributes: 0,
			characterData: 0,
			childList: 0,
			cells: new Set<number>()
		};
		const cells = Array.from(document.querySelectorAll('[data-register-address]'));
		const container = document.querySelector('[data-testid="register-grid"]');
		if (!container) throw new Error('Could not find register grid container');
		const cellIndexMap = new Map<Node, number>();
		cells.forEach((cell, idx) => cellIndexMap.set(cell, idx));

		const findCellIndex = (target: Node | null): number => {
			let cursor: Node | null = target;
			while (cursor && cursor !== container) {
				const found = cellIndexMap.get(cursor);
				if (found !== undefined) return found;
				cursor = cursor.parentNode;
			}
			return -1;
		};

		const observer = new MutationObserver((records) => {
			for (const record of records) {
				state.mutationTotals.total += 1;
				if (record.type === 'attributes') state.mutationTotals.attributes += 1;
				else if (record.type === 'characterData') state.mutationTotals.characterData += 1;
				else if (record.type === 'childList') state.mutationTotals.childList += 1;
				const idx = findCellIndex(record.target);
				if (idx >= 0) state.mutationTotals.cells.add(idx);
			}
		});
		observer.observe(container, {
			subtree: true,
			attributes: true,
			characterData: true,
			childList: true
		});
		state.observer = observer;
	});

	for (let step = 0; step < snapshotsPerRun; step += 1) {
		await clickRefreshOnce(page, peer);
		const mutation = peer.getLastSparseMutation();
		if (!mutation) throw new Error('Missing sparse mutation record');
		const expectedHex = formatHexByte(mutation.value);
		await page.waitForFunction(
			({ addr, hex }) => {
				const cell = document.querySelector(`[data-register-address="${addr}"]`);
				return (cell?.textContent ?? '').trim().toUpperCase() === hex;
			},
			{ addr: mutation.address, hex: expectedHex },
			{ timeout: 3_000 }
		);
		await waitOneFrame(page);
	}

	return page.evaluate(() => {
		const win = window as BenchWindow;
		const state = win.__regmonBench;
		if (!state) throw new Error('Missing bench state');
		state.observer?.disconnect();
		state.observer = undefined;
		return {
			total: state.mutationTotals.total,
			attributes: state.mutationTotals.attributes,
			characterData: state.mutationTotals.characterData,
			childList: state.mutationTotals.childList,
			distinctCellsMutated: state.mutationTotals.cells.size
		};
	});
}

async function measureSparseGridMutations(
	browser: Browser,
	siteUrl: string,
	peer: MockOgpPeerHandle,
	pageErrors: string[]
): Promise<SparseGridMutationMetrics> {
	peer.setMode('baseline');
	const session = await createBenchPage(browser, siteUrl, pageErrors, { seedIntervalMs: 1000 });
	const page = session.page;
	const cdp = await page.context().newCDPSession(page);
	await cdp.send('Performance.enable');
	await connectToServerTarget(page, peer, { pauseAfterConnect: true });

	peer.resetSparse();
	peer.setMode('sparse');

	const snapshotsPerRun = 20;
	const warmupRuns = 1;
	await runSingleSparseMutationBatch(page, peer, snapshotsPerRun);

	const totalSamples: number[] = [];
	const perSnapSamples: number[] = [];
	const attrSamples: number[] = [];
	const charSamples: number[] = [];
	const childSamples: number[] = [];
	const cellSamples: number[] = [];
	const scriptPerSnapSamples: number[] = [];
	const stylePerSnapSamples: number[] = [];
	const layoutPerSnapSamples: number[] = [];

	const measuredRuns = 7;
	for (let run = 0; run < measuredRuns; run += 1) {
		const beforeCdp = await getCdpMetrics(cdp);
		const counts = await runSingleSparseMutationBatch(page, peer, snapshotsPerRun);
		const afterCdp = await getCdpMetrics(cdp);
		totalSamples.push(counts.total);
		perSnapSamples.push(counts.total / snapshotsPerRun);
		attrSamples.push(counts.attributes);
		charSamples.push(counts.characterData);
		childSamples.push(counts.childList);
		cellSamples.push(counts.distinctCellsMutated);
		scriptPerSnapSamples.push(
			((afterCdp.ScriptDuration - beforeCdp.ScriptDuration) * 1000) / snapshotsPerRun
		);
		stylePerSnapSamples.push(
			((afterCdp.RecalcStyleDuration - beforeCdp.RecalcStyleDuration) * 1000) / snapshotsPerRun
		);
		layoutPerSnapSamples.push(
			((afterCdp.LayoutDuration - beforeCdp.LayoutDuration) * 1000) / snapshotsPerRun
		);
	}

	await session.close();
	return {
		warmupRuns,
		snapshotsPerRun,
		verifiedTotalSnapshots: measuredRuns * snapshotsPerRun,
		totalMutationsPerRun: summarize(totalSamples),
		mutationsPerSnapshot: summarize(perSnapSamples),
		attributeMutationsPerRun: summarize(attrSamples),
		characterDataMutationsPerRun: summarize(charSamples),
		childListMutationsPerRun: summarize(childSamples),
		distinctCellsMutatedPerRun: summarize(cellSamples),
		scriptMsPerSnapshot: summarize(scriptPerSnapSamples),
		recalcStyleMsPerSnapshot: summarize(stylePerSnapSamples),
		layoutMsPerSnapshot: summarize(layoutPerSnapSamples)
	};
}

async function measureStorageSerialization(
	browser: Browser,
	siteUrl: string,
	rdlSource: string,
	pageErrors: string[]
): Promise<StorageSerializationMetrics> {
	const session = await createBenchPage(browser, siteUrl, pageErrors, {
		instrumentStorage: true
	});
	const page = session.page;
	const rdlConfirmedLoaded = await uploadRdlFixture(page, rdlSource);
	const hostSelector = 'input[aria-label="Host"]';

	const warmupTrials = 1;
	const measuredTrials = 7;
	const editsPerTrial = 30;
	const typingWriteCounts: number[] = [];
	const typingBytesList: number[] = [];
	const writeCounts: number[] = [];
	const totalBytesList: number[] = [];
	const bytesPerEditList: number[] = [];
	const keysWritten = new Set<string>();
	let maxSingleWriteBytes = 0;

	for (let trial = 0; trial < warmupTrials + measuredTrials; trial += 1) {
		await page.evaluate(() => {
			const win = window as BenchWindow;
			if (win.__regmonBench) win.__regmonBench.storageWrites = [];
		});

		const typingWrites = await page.evaluate(
			({ selector, trialIdx, count }) => {
				const input = document.querySelector(selector) as HTMLInputElement | null;
				if (!input) throw new Error(`Missing storage input ${selector}`);
				for (let step = 0; step < count; step += 1) {
					input.value = `frame-${trialIdx}-${step}.local`;
					input.dispatchEvent(new Event('input', { bubbles: true }));
				}
				const win = window as BenchWindow;
				const duringTyping = (win.__regmonBench?.storageWrites ?? []).slice();
				input.dispatchEvent(new Event('change', { bubbles: true }));
				input.dispatchEvent(new Event('blur', { bubbles: true }));
				return duringTyping;
			},
			{ selector: hostSelector, trialIdx: trial, count: editsPerTrial }
		);
		await page.waitForTimeout(350);

		const writes = await page.evaluate(
			() => (window as BenchWindow).__regmonBench?.storageWrites ?? []
		);

		if (trial < warmupTrials) continue;
		const typingBytes = typingWrites.reduce((sum, entry) => sum + entry.bytes, 0);
		typingWriteCounts.push(typingWrites.length);
		typingBytesList.push(typingBytes);
		const totalBytes = writes.reduce((sum, entry) => sum + entry.bytes, 0);
		writeCounts.push(writes.length);
		totalBytesList.push(totalBytes);
		bytesPerEditList.push(totalBytes / editsPerTrial);
		for (const entry of writes) {
			keysWritten.add(entry.key);
			maxSingleWriteBytes = Math.max(maxSingleWriteBytes, entry.bytes);
		}
	}

	await session.close();
	return {
		warmupTrials,
		editsPerTrial,
		rdlBytes: rdlSource.length,
		rdlConfirmedLoaded,
		inputLabel: 'Host',
		typingWriteCountPerTrial: summarize(typingWriteCounts),
		typingBytesPerTrial: summarize(typingBytesList),
		writeCountPerTrial: summarize(writeCounts),
		totalBytesPerTrial: summarize(totalBytesList),
		bytesPerEdit: summarize(bytesPerEditList),
		maxSingleWriteBytes,
		keysWritten: Array.from(keysWritten)
	};
}

export async function runBrowserBenchmarks(
	rootDir: string,
	baseBytes: Uint8Array
): Promise<BrowserBenchResult> {
	console.log('Running Chromium browser benchmarks against built dist/server.js...');
	const server = await spawnBuiltDeviceServer(rootDir);
	const peer = startMockOgpPeer(baseBytes, { mode: 'baseline', fpgaraSlot: 1 });
	const rdlSource = generateRdlFixture();
	const pageErrors: string[] = [];

	const browser = await chromium.launch({ headless: true });
	const chromiumVersion = browser.version();

	const result = await (async () => {
		const loadAndStability = await measureLoadAndStability(
			browser,
			server.url,
			peer,
			rdlSource,
			pageErrors
		);
		const u1Prose = await measureProse(browser, server.url, pageErrors);
		const { geometry, efficiency } = await measureGeometryAndEfficiency(
			browser,
			server.url,
			peer,
			baseBytes,
			pageErrors
		);
		const p4Selection = await measureSelectionLatency(
			browser,
			server.url,
			peer,
			baseBytes,
			rdlSource,
			pageErrors
		);
		const p5Unrelated = await measureUnrelatedLiveUpdates(
			browser,
			server.url,
			peer,
			rdlSource,
			pageErrors
		);
		const p7RawLog = await measureRawLogPerformance(browser, server.url, peer, pageErrors, false);
		const p7RawLogIsolated = await measureRawLogPerformance(
			browser,
			server.url,
			peer,
			pageErrors,
			true
		);
		const p9SparseGrid = await measureSparseGridMutations(browser, server.url, peer, pageErrors);
		const pStorage = await measureStorageSerialization(browser, server.url, rdlSource, pageErrors);

		return {
			chromiumVersion,
			pageErrors,
			loadAndStability,
			u1_prose: u1Prose,
			u2_u3_geometry: geometry,
			u6_to_u10_efficiency: efficiency,
			p4_selection_latency: p4Selection,
			p5_unrelated_updates: p5Unrelated,
			p7_raw_log: p7RawLog,
			p7_raw_log_isolated: p7RawLogIsolated,
			p9_sparse_grid_mutations: p9SparseGrid,
			p_storage_serialization: pStorage
		};
	})().finally(async () => {
		await browser.close();
		peer.stop();
		await server.stop();
	});

	return result;
}
