import { chromium, type Browser, type CDPSession, type Page } from 'playwright';
import { startMockWsBridge, startStaticSiteServer, type MockWsBridgeHandle } from './mock-servers';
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
	readonly renderedAndSetup: {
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
	readonly hasBridgeCommandCopyButton: boolean;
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

export interface GeometrySuite {
	readonly desktop_1440x900: ViewportGeometry;
	readonly laptop_1366x768: ViewportGeometry;
	readonly laptop_1280x720: ViewportGeometry;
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

export interface UnrelatedLiveUpdateMetrics {
	readonly snapshots: number;
	readonly inspectedAddress: number;
	readonly inspectorMutations: number;
	readonly searchListMutations: number;
	readonly verifiedGridUpdates: number;
}

export interface BrowserBenchResult {
	readonly chromiumVersion: string;
	readonly wireVersion: 1 | 2;
	readonly pageErrors: readonly string[];
	readonly u1_prose: ProseMetrics;
	readonly u2_u3_geometry: {
		readonly live: GeometrySuite;
		readonly bridgePreConnect: GeometrySuite;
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

const DEFAULT_VIEWPORT = { width: 1440, height: 900 } as const;

function round3(value: number): number {
	return Math.round(value * 1000) / 1000;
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
		readonly instrumentStorage?: boolean;
		readonly seedLongInterval?: boolean;
	} = {}
): Promise<{ readonly page: Page; readonly close: () => Promise<void> }> {
	const context = await browser.newContext({ viewport: DEFAULT_VIEWPORT });
	await context.addInitScript(
		({ instrumentStorage, seedLongInterval }) => {
			const win = window as BenchWindow;
			const state: BenchWindowState = {
				storageWrites: [],
				mutationTotals: {
					total: 0,
					attributes: 0,
					characterData: 0,
					childList: 0,
					cells: new Set<number>()
				}
			};
			win.__regmonBench = state;
			if (seedLongInterval) {
				localStorage.setItem(
					'regmon.monitor.v1',
					JSON.stringify({
						intervalMs: 60000,
						watchlist: [],
						transportMode: 'serial',
						bridgeUrl: 'ws://127.0.0.1:8765',
						rdlSource: '',
						rdlFileName: ''
					})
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
			seedLongInterval: options.seedLongInterval ?? false
		}
	);
	const page = await context.newPage();
	page.on('pageerror', (error) => pageErrors.push(error.message));
	await page.goto(siteUrl, { waitUntil: 'load' });
	await waitTwoFrames(page);
	return {
		page,
		close: () => context.close()
	};
}

async function clickOptionalButton(page: Page, pattern: RegExp): Promise<boolean> {
	const button = page.getByRole('button', { name: pattern }).first();
	const visible = await button.isVisible().catch(() => false);
	if (!visible) return false;
	await button.click();
	await waitTwoFrames(page);
	return true;
}

async function configureBridgeWsUrl(page: Page, wsUrl: string): Promise<void> {
	const legacyUrlInput = page.locator('[aria-label="Bridge WebSocket URL"]').first();
	if (await legacyUrlInput.isVisible().catch(() => false)) {
		if ((await legacyUrlInput.inputValue()) !== wsUrl) {
			await legacyUrlInput.fill(wsUrl);
		}
		return;
	}
	const advancedSummary = page
		.locator('[data-testid="bridge-setup"] summary', { hasText: /^Advanced$/i })
		.first();
	if (!(await advancedSummary.isVisible().catch(() => false))) return;
	const wsInput = page.locator('#bridge-ws-url').first();
	if (!(await wsInput.isVisible().catch(() => false))) {
		await advancedSummary.click();
		await waitOneFrame(page);
	}
	if ((await wsInput.inputValue()) !== wsUrl) {
		await wsInput.fill(wsUrl);
		await wsInput.blur();
		await waitOneFrame(page);
	}
}

async function pauseIfRunning(page: Page): Promise<void> {
	const pauseBtn = page.getByRole('button', { name: /^Pause$/i }).first();
	if (!(await pauseBtn.isVisible().catch(() => false))) return;
	if ((await pauseBtn.getAttribute('aria-pressed')) !== 'true') {
		await pauseBtn.click();
	}
}

async function connectToMockBridge(
	page: Page,
	mockWs: MockWsBridgeHandle,
	pauseAfterConnect = true
): Promise<void> {
	const bridgeModeBtn = page.getByRole('button', { name: /^(OGP\s+)?Bridge$/i }).first();
	if (await bridgeModeBtn.isVisible().catch(() => false)) {
		if ((await bridgeModeBtn.getAttribute('aria-pressed')) !== 'true') {
			await bridgeModeBtn.click();
			await waitTwoFrames(page);
		}
	}

	await configureBridgeWsUrl(page, mockWs.url);

	const beforeRequests = mockWs.getRequestCount();
	const connectBtn = page.getByRole('button', { name: /^Connect$/i }).first();
	await connectBtn.waitFor({ state: 'visible' });
	await connectBtn.click();
	await mockWs.waitForRequestCount(beforeRequests + 1, 10_000);
	await page.waitForFunction(
		() => {
			const cells = document.querySelectorAll(
				'[data-register-address], [role="grid"] [role="gridcell"], [aria-label^="Register 0x"]'
			);
			if (cells.length !== 256) return false;
			const firstText = (cells[0].textContent ?? '').trim();
			return firstText.length > 0 && firstText !== '--';
		},
		undefined,
		{ timeout: 10_000 }
	);
	if (pauseAfterConnect) await pauseIfRunning(page);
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
		.waitForFunction(
			() => {
				const text = document.body.innerText;
				return text.includes('256 mapped') || text.includes('bench.rdl');
			},
			undefined,
			{ timeout: 10_000 }
		)
		.catch(() => undefined);
	await waitTwoFrames(page);
	return page.evaluate(() => {
		const text = document.body.innerText;
		return text.includes('256 mapped') || text.includes('bench.rdl');
	});
}

async function extractVisibleProseBlocks(page: Page, viewName: string): Promise<ProseBlockEntry[]> {
	const rawBlocks = await page.evaluate((view) => {
		const TELEMETRY_RE =
			/^(?:\d[\d,]*\s+characters|0x[0-9A-Fa-f]+|--|\[\d+:\d+\]|\d+\s+fields?|\d+\s+mapped|Snapshot\s+\d{2}:\d{2}:\d{2}|[\w.:-]+\s*·\s*slot\s*\d+|(?:bun|curl)\s+.+)$/i;
		const PROSE_SELECTOR =
			'p, small, figcaption, [data-slot="alert-description"], [data-slot="dialog-description"]';
		const results: Array<{ view: string; tag: string; text: string }> = [];
		const seenText = new Set<string>();

		function isElementVisible(el: Element): boolean {
			const htmlEl = el as HTMLElement;
			if (typeof htmlEl.checkVisibility === 'function') {
				return htmlEl.checkVisibility();
			}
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

		for (const pre of document.querySelectorAll('pre')) {
			if (!isElementVisible(pre)) continue;
			const text = (pre.textContent ?? '').replace(/\s+/gu, ' ').trim();
			const words = text.split(/\s+/u).filter((token) => /[\p{L}\p{N}]/u.test(token)).length;
			if (/^No\s+/.test(text) && text.endsWith('.') && words <= 10) {
				recordIfValid(pre, text);
			}
		}

		return results;
	}, viewName);

	return rawBlocks.map((entry) => ({
		...entry,
		words: countWords(entry.text)
	}));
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

async function expandInlineBridgeSetupDetails(page: Page): Promise<void> {
	for (const label of ['Bun', 'Advanced']) {
		const summary = page
			.locator('[data-testid="bridge-setup"] summary', { hasText: label })
			.first();
		if (await summary.isVisible().catch(() => false)) {
			await summary.click();
			await waitOneFrame(page);
		}
	}
}

async function measureProse(
	browser: Browser,
	siteUrl: string,
	pageErrors: string[]
): Promise<ProseMetrics> {
	const session = await createBenchPage(browser, siteUrl, pageErrors);
	const page = session.page;
	const defaultBlocks = await extractVisibleProseBlocks(page, 'initial');

	await clickOptionalButton(page, /^(OGP\s+)?Bridge$/i);
	const hasInlineSetup = await page
		.locator('[data-testid="bridge-setup"]')
		.first()
		.isVisible()
		.catch(() => false);
	let setupBlocks: ProseBlockEntry[] = [];
	if (hasInlineSetup) {
		await expandInlineBridgeSetupDetails(page);
		setupBlocks = await extractVisibleProseBlocks(page, 'bridge-setup');
	} else {
		const openedSetup = await clickOptionalButton(page, /bridge setup|^setup$/i);
		setupBlocks = openedSetup ? await extractVisibleProseBlocks(page, 'bridge-setup') : [];
		if (openedSetup) {
			await page.keyboard.press('Escape');
			await waitTwoFrames(page);
		}
	}

	const renderedAndSetup = dedupeProseBlocks([...defaultBlocks, ...setupBlocks]);

	const extraTabBlocks: ProseBlockEntry[] = [];
	const watchTab = page.getByRole('tab', { name: /watch(list)?/i }).first();
	if (await watchTab.isVisible().catch(() => false)) {
		await watchTab.click();
		await waitTwoFrames(page);
		extraTabBlocks.push(...(await extractVisibleProseBlocks(page, 'watchlist-empty')));
	}
	const rawTab = page.getByRole('tab', { name: /^(raw(\s+log)?|log)$/i }).first();
	if (await rawTab.isVisible().catch(() => false)) {
		await rawTab.click();
		await waitTwoFrames(page);
		extraTabBlocks.push(...(await extractVisibleProseBlocks(page, 'raw-log-empty')));
	}

	await session.close();
	return {
		renderedAndSetup,
		allEmptyStates: dedupeProseBlocks([...renderedAndSetup.blocks, ...extraTabBlocks])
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
			const cells = Array.from(
				document.querySelectorAll(
					'[data-register-address], [role="grid"] [role="gridcell"], [aria-label^="Register 0x"]'
				)
			);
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

async function closeDialogIfOpen(page: Page): Promise<boolean> {
	const dialog = page.locator('[role="dialog"]').first();
	if (!(await dialog.isVisible().catch(() => false))) return false;
	const closeBtn = dialog
		.locator('[aria-label="Close dialog"], button[aria-label*="Close" i]')
		.first();
	if (await closeBtn.isVisible().catch(() => false)) {
		await closeBtn.click();
	} else {
		await page.keyboard.press('Escape');
	}
	await dialog.waitFor({ state: 'hidden', timeout: 3_000 }).catch(() => undefined);
	await page.waitForTimeout(180);
	return true;
}

async function getInspectorText(page: Page): Promise<string> {
	return page.evaluate(() => {
		const container =
			document.querySelector('[role="dialog"]') ??
			document.querySelector('[data-testid="register-inspector"]') ??
			document.querySelector('aside');
		return container?.textContent?.replace(/\s+/gu, ' ').trim() ?? '';
	});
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

async function measureGeometryAndEfficiency(
	browser: Browser,
	siteUrl: string,
	mockWs: MockWsBridgeHandle,
	baseBytes: Uint8Array,
	pageErrors: string[]
): Promise<{
	readonly geometry: {
		readonly live: GeometrySuite;
		readonly bridgePreConnect: GeometrySuite;
	};
	readonly efficiency: EfficiencyMetrics;
}> {
	mockWs.setMode('baseline');
	const session = await createBenchPage(browser, siteUrl, pageErrors, {
		seedLongInterval: true
	});
	const page = session.page;

	const preSnapshotGridPresent = await page.evaluate(() => {
		const cells = document.querySelectorAll(
			'[data-register-address], [role="grid"] [role="gridcell"], [aria-label^="Register 0x"]'
		);
		return cells.length === 256;
	});

	await clickOptionalButton(page, /^(OGP\s+)?Bridge$/i);
	const bridgePreConnect = await measureGeometrySuite(page);

	await connectToMockBridge(page, mockWs);
	const live = await measureGeometrySuite(page);

	const gridTabStops = await page.evaluate(() => {
		const cells = Array.from(
			document.querySelectorAll(
				'[data-register-address], [role="grid"] [role="gridcell"], [aria-label^="Register 0x"]'
			)
		);
		const container =
			cells[0]?.closest('[role="grid"]') ??
			cells[0]?.closest('[role="region"]') ??
			cells[0]?.parentElement;
		if (!container) return 0;
		let stops = 0;
		for (const el of container.querySelectorAll('button, [tabindex], a[href], input')) {
			const htmlEl = el as HTMLElement;
			const disabled = 'disabled' in htmlEl && Boolean((htmlEl as HTMLButtonElement).disabled);
			const visible =
				typeof htmlEl.checkVisibility === 'function' ? htmlEl.checkVisibility() : true;
			if (!disabled && visible && htmlEl.tabIndex >= 0) stops += 1;
		}
		return stops;
	});

	const cellLocator = page.locator(
		'[data-register-address], [role="grid"] [role="gridcell"], [aria-label^="Register 0x"]'
	);
	await cellLocator.nth(0).focus();
	await page.keyboard.press('ArrowRight');
	const arrowKeyNavigationWorks = await page.evaluate(() => {
		const cells = Array.from(
			document.querySelectorAll(
				'[data-register-address], [role="grid"] [role="gridcell"], [aria-label^="Register 0x"]'
			)
		);
		return document.activeElement === cells[1];
	});

	let totalClicks = 0;
	let selectClicks = 0;
	let closeClicks = 0;
	let modalBlockedGrid = false;
	let verifiedRegisters = 0;

	for (let addr = 0; addr < 8; addr += 1) {
		const isBlocked = await page.evaluate((index) => {
			const cells = document.querySelectorAll(
				'[data-register-address], [role="grid"] [role="gridcell"], [aria-label^="Register 0x"]'
			);
			const target = cells[index];
			if (!target) return false;
			const rect = target.getBoundingClientRect();
			const topEl = document.elementFromPoint(
				rect.left + rect.width / 2,
				rect.top + rect.height / 2
			);
			return topEl !== null && !target.contains(topEl) && topEl !== target;
		}, addr);
		if (isBlocked) {
			modalBlockedGrid = true;
			const closed = await closeDialogIfOpen(page);
			closeClicks += closed ? 1 : 0;
			totalClicks += closed ? 1 : 0;
		}
		await cellLocator.nth(addr).click();
		selectClicks += 1;
		totalClicks += 1;
		await waitTwoFrames(page);
		const text = await getInspectorText(page);
		const expectedAddr = `0x${formatHexByte(addr)}`;
		const expectedVal = formatHexByte(baseBytes[addr]);
		if (
			text.toUpperCase().includes(expectedAddr.toUpperCase()) &&
			text.toUpperCase().includes(expectedVal)
		) {
			verifiedRegisters += 1;
		}
	}

	await closeDialogIfOpen(page);

	// U8: Clicks to read Hex + Dec + Bin of register 0x00 (0x2E = 46 = 0010 1110).
	await cellLocator.nth(0).click();
	await waitTwoFrames(page);
	const initialInspectorText = await getInspectorText(page);
	const expectedHex = `0x${formatHexByte(baseBytes[0])}`;
	const expectedDec = String(baseBytes[0]);
	const rawBin = baseBytes[0].toString(2).padStart(8, '0');
	const binPattern = new RegExp(`${rawBin.slice(0, 4)}\\s*${rawBin.slice(4)}`);
	const decPattern = new RegExp(`\\b${expectedDec}\\b`);

	let verifiedHex = initialInspectorText.toUpperCase().includes(expectedHex.toUpperCase());
	let verifiedDec = decPattern.test(initialInspectorText);
	let verifiedBin = binPattern.test(initialInspectorText);
	const simultaneousBasesVisible = verifiedHex && verifiedDec && verifiedBin;
	let baseClicks = 0;

	if (!verifiedDec) {
		const decBtn = page.getByRole('button', { name: /^dec(imal)?$/i }).first();
		if (await decBtn.isVisible().catch(() => false)) {
			await decBtn.click();
			baseClicks += 1;
			await waitTwoFrames(page);
			verifiedDec = decPattern.test(await getInspectorText(page));
		}
	}
	if (!verifiedBin) {
		const binBtn = page.getByRole('button', { name: /^bin(ary)?$/i }).first();
		if (await binBtn.isVisible().catch(() => false)) {
			await binBtn.click();
			baseClicks += 1;
			await waitTwoFrames(page);
			verifiedBin = binPattern.test(await getInspectorText(page));
		}
	}

	// U9: Dedicated register byte Copy button inside inspector
	const hasRegisterByteCopyButton = await page.evaluate(() => {
		const container =
			document.querySelector('[role="dialog"]') ??
			document.querySelector('[data-testid="register-inspector"]') ??
			document.querySelector('aside');
		if (!container) return false;
		const buttons = Array.from(container.querySelectorAll('button'));
		return buttons.some((button) => {
			const label = `${button.textContent ?? ''} ${button.getAttribute('aria-label') ?? ''}`;
			return /copy/i.test(label);
		});
	});

	await closeDialogIfOpen(page);

	// U10: Dedicated bridge command Copy button inside setup panel/popover/dialog
	let openedSetup = false;
	const targetChip = page.locator('[data-testid="bridge-target-chip"]').first();
	if (await targetChip.isVisible().catch(() => false)) {
		await targetChip.click();
		await waitTwoFrames(page);
		openedSetup = true;
	} else {
		openedSetup = await clickOptionalButton(page, /bridge setup|^setup$/i);
	}
	const hasBridgeCommandCopyButton = openedSetup
		? await page.evaluate(() => {
				const setupContainer =
					document.querySelector('[data-testid="bridge-setup"]') ??
					document.querySelector('[data-slot="popover-content"]') ??
					document.querySelector('[role="dialog"]');
				if (!setupContainer) return false;
				return Array.from(setupContainer.querySelectorAll('button')).some((button) => {
					const label = `${button.textContent ?? ''} ${button.getAttribute('aria-label') ?? ''}`;
					return /copy/i.test(label);
				});
			})
		: false;

	await session.close();
	return {
		geometry: { live, bridgePreConnect },
		efficiency: {
			preSnapshotGridPresent,
			gridTabStops,
			arrowKeyNavigationWorks,
			clicksToInspect8Adjacent: {
				totalClicks,
				selectClicks,
				closeClicks,
				modalBlockedGrid,
				verifiedRegisters
			},
			clicksToReadHexDecBin: {
				clicks: baseClicks,
				simultaneousBasesVisible,
				verifiedHex,
				verifiedDec,
				verifiedBin
			},
			hasBridgeCommandCopyButton,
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
			const cells = document.querySelectorAll(
				'[data-register-address], [role="grid"] [role="gridcell"], [aria-label^="Register 0x"]'
			);
			const cell = cells[addr] as HTMLElement | undefined;
			if (!cell) throw new Error(`Missing register cell ${addr}`);

			const expectedAddr = `0X${addr.toString(16).padStart(2, '0').toUpperCase()}`;
			const expectedName = `REGISTER ${addr}`;
			const findInspector = (): Element | null =>
				document.querySelector('[role="dialog"]') ??
				document.querySelector('[data-testid="register-inspector"]') ??
				document.querySelector('aside');
			const matches = (): boolean => {
				const text = findInspector()?.textContent?.toUpperCase() ?? '';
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
			const isModal = document.querySelector('[role="dialog"]') !== null;
			return {
				handlerMs,
				domMs,
				rafMs,
				verified: matches(),
				isModal
			};
		},
		{ addr: address, expectedByte: expectedHexByte.toUpperCase() }
	);
}

async function measureSelectionLatency(
	browser: Browser,
	siteUrl: string,
	mockWs: MockWsBridgeHandle,
	baseBytes: Uint8Array,
	rdlSource: string,
	pageErrors: string[]
): Promise<SelectionLatencyMetrics> {
	mockWs.setMode('baseline');
	const session = await createBenchPage(browser, siteUrl, pageErrors, {
		seedLongInterval: true
	});
	const page = session.page;
	const cdp = await page.context().newCDPSession(page);
	await cdp.send('Performance.enable');

	await uploadRdlFixture(page, rdlSource);
	await connectToMockBridge(page, mockWs);

	const warmupRuns = 3;
	for (let index = 0; index < warmupRuns; index += 1) {
		const sample = await measureSingleSelection(page, index, formatHexByte(baseBytes[index]));
		if (sample.isModal) await closeDialogIfOpen(page);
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
		if (sample.isModal) await closeDialogIfOpen(page);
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

async function clickRefreshOnce(page: Page, mockWs: MockWsBridgeHandle): Promise<void> {
	const expectedCount = mockWs.getRequestCount() + 1;
	await page.evaluate(() => {
		const buttons = Array.from(document.querySelectorAll('button'));
		const refreshBtn = buttons.find((button) => {
			const label = `${button.textContent ?? ''} ${button.getAttribute('aria-label') ?? ''}`.trim();
			return /\brefresh(\s+now)?\b/i.test(label);
		});
		if (!refreshBtn) throw new Error('Could not find Refresh button');
		refreshBtn.click();
	});
	await mockWs.waitForRequestCount(expectedCount);
	await waitOneFrame(page);
}

async function measureUnrelatedLiveUpdates(
	browser: Browser,
	siteUrl: string,
	mockWs: MockWsBridgeHandle,
	rdlSource: string,
	pageErrors: string[]
): Promise<UnrelatedLiveUpdateMetrics> {
	mockWs.setMode('baseline');
	const session = await createBenchPage(browser, siteUrl, pageErrors, {
		seedLongInterval: true
	});
	const page = session.page;
	await uploadRdlFixture(page, rdlSource);
	await connectToMockBridge(page, mockWs, true);

	// Select 0x00 in inspector and open Find dropdown with a query
	await page.locator('[data-register-address="0"]').first().click();
	const findInput = page.locator('input[aria-label="Find register"]').first();
	if (await findInput.isVisible().catch(() => false)) {
		await findInput.click();
		await findInput.fill('Register');
		await waitTwoFrames(page);
	}

	await page.evaluate(() => {
		const inspector = document.querySelector('[data-testid="register-inspector"], aside');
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

	mockWs.resetSparse();
	mockWs.setMode('unrelated');
	const snapshots = 100;
	let verifiedGridUpdates = 0;

	for (let step = 0; step < snapshots; step += 1) {
		await clickRefreshOnce(page, mockWs);
		const mutation = mockWs.getLastSparseMutation();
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
	mockWs: MockWsBridgeHandle,
	pageErrors: string[],
	selectUnmutatedAddress = false
): Promise<RawLogPerfMetrics> {
	mockWs.setMode('raw-log');
	const session = await createBenchPage(browser, siteUrl, pageErrors, {
		seedLongInterval: true
	});
	const page = session.page;
	const cdp = await page.context().newCDPSession(page);
	await cdp.send('Performance.enable');
	await cdp.send('HeapProfiler.enable');

	await connectToMockBridge(page, mockWs);
	if (selectUnmutatedAddress) {
		const cell255 = page.locator('[data-register-address="255"]').first();
		if (await cell255.isVisible().catch(() => false)) {
			await cell255.click();
			await waitOneFrame(page);
		}
	}
	const rawTab = page.getByRole('tab', { name: /^(raw(\s+log)?|log)$/i }).first();
	await rawTab.click();
	await waitTwoFrames(page);

	const warmupSnapshots = 45;
	for (let step = 0; step < warmupSnapshots; step += 1) {
		await clickRefreshOnce(page, mockWs);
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
		const beforeRequests = mockWs.getRequestCount();

		for (let step = 0; step < snapshotsPerBatch; step += 1) {
			await clickRefreshOnce(page, mockWs);
		}
		await waitTwoFrames(page);

		const afterCdp = await getCdpMetrics(cdp);
		const delivered = mockWs.getRequestCount() - beforeRequests;
		if (delivered !== snapshotsPerBatch) {
			throw new Error(`Expected ${snapshotsPerBatch} delivered snapshots, got ${delivered}`);
		}
		const expectedRow0 = mockWs.getLastRawLogLine0();
		if (!expectedRow0) {
			throw new Error('Mock bridge did not record expected raw log row 00:');
		}
		const domHasLatest = await page.evaluate((marker) => {
			const el =
				document.querySelector('[data-testid="raw-log"]') ??
				document.querySelector('[role="log"]') ??
				document.querySelector('pre');
			return (el?.textContent ?? '').includes(marker);
		}, expectedRow0);
		if (!domHasLatest) {
			throw new Error(`Virtualized RawLog DOM missing latest snapshot marker: ${expectedRow0}`);
		}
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
		const domElementCount = await page.evaluate(() => document.querySelectorAll('*').length);
		domNodesSamples.push(afterCdp.Nodes);
		domElementsSamples.push(domElementCount);
		heapSamples.push(afterCdp.JSHeapUsedSize);
		postGcHeapSamples.push(postGcCdp.JSHeapUsedSize);
	}

	const logState = await page.evaluate(() => {
		const el =
			document.querySelector('pre') ??
			document.querySelector('[role="log"]') ??
			document.querySelector('[data-testid="raw-log"]');
		const htmlEl = el as HTMLElement | null;
		const visible = htmlEl
			? typeof htmlEl.checkVisibility === 'function'
				? htmlEl.checkVisibility()
				: htmlEl.getBoundingClientRect().height > 0
			: false;
		return {
			visible,
			chars: el?.textContent?.length ?? 0
		};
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
	mockWs: MockWsBridgeHandle,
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
		const cells = Array.from(
			document.querySelectorAll(
				'[data-register-address], [role="grid"] [role="gridcell"], [aria-label^="Register 0x"]'
			)
		);
		const container =
			cells[0]?.closest('[role="grid"]') ??
			cells[0]?.closest('[role="region"]') ??
			cells[0]?.parentElement;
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
		await clickRefreshOnce(page, mockWs);
		const mutation = mockWs.getLastSparseMutation();
		if (!mutation) throw new Error('Missing sparse mutation record');
		const expectedHex = formatHexByte(mutation.value);
		await page.waitForFunction(
			({ addr, hex }) => {
				const cells = document.querySelectorAll(
					'[data-register-address], [role="grid"] [role="gridcell"], [aria-label^="Register 0x"]'
				);
				return (cells[addr]?.textContent ?? '').trim().toUpperCase() === hex;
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
	mockWs: MockWsBridgeHandle,
	pageErrors: string[]
): Promise<SparseGridMutationMetrics> {
	mockWs.setMode('baseline');
	const session = await createBenchPage(browser, siteUrl, pageErrors, {
		seedLongInterval: true
	});
	const page = session.page;
	const cdp = await page.context().newCDPSession(page);
	await cdp.send('Performance.enable');
	await connectToMockBridge(page, mockWs);

	mockWs.resetSparse();
	mockWs.setMode('sparse');

	const snapshotsPerRun = 20;
	const warmupRuns = 1;
	await runSingleSparseMutationBatch(page, mockWs, snapshotsPerRun);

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
		const counts = await runSingleSparseMutationBatch(page, mockWs, snapshotsPerRun);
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

async function locateHostOrUrlInput(page: Page): Promise<{
	readonly selector: string;
	readonly kind: 'url' | 'host';
	readonly label: string;
}> {
	const inlineHostSelector = '#bridge-host';
	if (
		await page
			.locator(inlineHostSelector)
			.first()
			.isVisible()
			.catch(() => false)
	) {
		return { selector: inlineHostSelector, kind: 'host', label: 'Host' };
	}
	const urlSelector = '[aria-label="Bridge WebSocket URL"]';
	if (
		await page
			.locator(urlSelector)
			.first()
			.isVisible()
			.catch(() => false)
	) {
		return { selector: urlSelector, kind: 'url', label: 'Bridge WebSocket URL' };
	}
	await clickOptionalButton(page, /bridge setup|^setup$/i);
	const hostSelector = '#bridge-host, [aria-label="Host"], input[placeholder*="host" i]';
	if (
		await page
			.locator(hostSelector)
			.first()
			.isVisible()
			.catch(() => false)
	) {
		return { selector: hostSelector, kind: 'host', label: 'Host' };
	}
	throw new Error('Could not find Bridge WebSocket URL or Host input for storage benchmark');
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
	await clickOptionalButton(page, /^(OGP\s+)?Bridge$/i);
	const targetInput = await locateHostOrUrlInput(page);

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
			({ selector, kind, trialIdx, count }) => {
				const input = document.querySelector(selector) as HTMLInputElement | null;
				if (!input) throw new Error(`Missing storage input ${selector}`);
				for (let step = 0; step < count; step += 1) {
					const port = 8765 + ((trialIdx * count + step) % 200);
					input.value =
						kind === 'url' ? `ws://127.0.0.1:${port}` : `frame-${trialIdx}-${step}.local`;
					input.dispatchEvent(new Event('input', { bubbles: true }));
				}
				const win = window as BenchWindow;
				const duringTyping = (win.__regmonBench?.storageWrites ?? []).slice();
				input.dispatchEvent(new Event('change', { bubbles: true }));
				input.dispatchEvent(new Event('blur', { bubbles: true }));
				return duringTyping;
			},
			{
				selector: targetInput.selector,
				kind: targetInput.kind,
				trialIdx: trial,
				count: editsPerTrial
			}
		);
		await page.waitForTimeout(350);

		const writes = await page.evaluate(() => {
			const win = window as BenchWindow;
			return win.__regmonBench?.storageWrites ?? [];
		});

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
		inputLabel: targetInput.label,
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
	buildDir: string,
	baseBytes: Uint8Array,
	wireVersion: 1 | 2
): Promise<BrowserBenchResult> {
	const site = startStaticSiteServer(buildDir);
	const mockWs = startMockWsBridge(baseBytes, wireVersion);
	const rdlSource = generateRdlFixture();
	const pageErrors: string[] = [];

	const browser = await chromium.launch({ headless: true });
	const chromiumVersion = browser.version();

	const u1Prose = await measureProse(browser, site.url, pageErrors);
	const { geometry, efficiency } = await measureGeometryAndEfficiency(
		browser,
		site.url,
		mockWs,
		baseBytes,
		pageErrors
	);
	const p4Selection = await measureSelectionLatency(
		browser,
		site.url,
		mockWs,
		baseBytes,
		rdlSource,
		pageErrors
	);
	const p5Unrelated = await measureUnrelatedLiveUpdates(
		browser,
		site.url,
		mockWs,
		rdlSource,
		pageErrors
	);
	const p7RawLog = await measureRawLogPerformance(browser, site.url, mockWs, pageErrors, false);
	const p7RawLogIsolated = await measureRawLogPerformance(
		browser,
		site.url,
		mockWs,
		pageErrors,
		true
	);
	const p9Sparse = await measureSparseGridMutations(browser, site.url, mockWs, pageErrors);
	const pStorage = await measureStorageSerialization(browser, site.url, rdlSource, pageErrors);

	await browser.close();
	mockWs.stop();
	site.stop();

	return {
		chromiumVersion,
		wireVersion,
		pageErrors,
		u1_prose: u1Prose,
		u2_u3_geometry: geometry,
		u6_to_u10_efficiency: efficiency,
		p4_selection_latency: p4Selection,
		p5_unrelated_updates: p5Unrelated,
		p7_raw_log: p7RawLog,
		p7_raw_log_isolated: p7RawLogIsolated,
		p9_sparse_grid_mutations: p9Sparse,
		p_storage_serialization: pStorage
	};
}
