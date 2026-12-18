import './layout.css';
import { page, userEvent } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-svelte';
import {
	HEADER_SNAPSHOT_CAPTURED_AT,
	HEADER_SNAPSHOT_SEQ,
	encodeSnapshotBase64,
	encodeSseEvent,
	type StreamEvent
} from '$lib/contracts/device-api';
import Page from './+page.svelte';

const SETTINGS_STORAGE_KEY = 'regmon.settings.v3';
const RDL_STORAGE_KEY = 'regmon.rdl.v2';
const MAX_DRIFT_PX = 0.02;

const VIEWPORTS = [
	{ width: 1440, height: 900 },
	{ width: 1366, height: 768 },
	{ width: 1280, height: 720 },
	{ width: 1024, height: 768 },
	{ width: 1920, height: 1080 }
] as const;

const RICH_RDL_SOURCE = `addrmap board {
	enum mode_e {
		NORMAL_OPERATION_STANDARD_CLOCK_MODE = 2'd0;
		EXTENDED_DIAGNOSTIC_LOOPBACK_CALIBRATION_MODE = 2'd1;
		HIGH_SPEED_BURST_CAPTURE_OVERRIDE_MODE = 2'd2;
		LOW_POWER_STANDBY_SAFE_SHUTDOWN_MODE = 2'd3;
	};
	reg {
		name = "Empty Register";
	} EMPTY_REG @ 0x01;
	reg {
		name = "Eight Field Control";
		desc = "Control register with 8 separate 1-bit fields.";
		field { name = "Bit Zero"; } F0[0:0];
		field { name = "Bit One"; } F1[1:1];
		field { name = "Bit Two"; } F2[2:2];
		field { name = "Bit Three"; } F3[3:3];
		field { name = "Bit Four"; } F4[4:4];
		field { name = "Bit Five"; } F5[5:5];
		field { name = "Bit Six"; } F6[6:6];
		field { name = "Bit Seven"; } F7[7:7];
	} EIGHT_FIELDS @ 0x02;
	reg {
		name = "Long Enum Configuration Register With Extended Display Title";
		desc = "Operating mode and status register.";
		field { name = "Operating Mode"; encode = mode_e; } OP_MODE[1:0];
		field { name = "Status Flag"; } READY[7:7];
	} LONG_ENUM_REG @ 0x03;
};`;

const REPLACEMENT_RDL_SOURCE = `addrmap alt_board {
	reg {
		name = "Alt Control";
		field { name = "Enable"; } EN[0:0];
	} ALT_CTRL @ 0x04;
};`;

interface RectSnapshot {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

interface LayoutShiftSourceLike {
	readonly node?: Node | null;
}

interface LayoutShiftLike extends PerformanceEntry {
	readonly value: number;
	readonly hadRecentInput: boolean;
	readonly sources?: readonly LayoutShiftSourceLike[];
}

interface ClsTracker {
	readonly supported: boolean;
	readonly cls: () => number;
	readonly details: () => string;
	readonly disconnect: () => void;
}

interface PendingWriteResolver {
	readonly address: number;
	readonly requested: number;
	readonly finish: (reported: number) => void;
}

interface FakeDeviceApiOptions {
	readonly writable?: boolean;
	readonly healthDelayMs?: number;
}

interface FakeDeviceApi {
	readonly streamUrls: string[];
	readonly snapshotUrls: string[];
	readonly pendingWrites: PendingWriteResolver[];
	readonly isHealthSettled: () => boolean;
	readonly setSnapshotBytes: (bytes: Uint8Array) => void;
	readonly setHoldWrites: (hold: boolean) => void;
	readonly setNextWriteReported: (reported: number | null) => void;
	readonly emitSnapshot: (bytes: Uint8Array, includeRaw?: boolean) => void;
	readonly emitTick: () => void;
	readonly emitError: (code: 'unreachable' | 'incomplete', detail?: string) => void;
	readonly closeStream: () => void;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitFrame(): Promise<void> {
	return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function waitTwoFrames(): Promise<void> {
	return new Promise((resolve) =>
		requestAnimationFrame(() => {
			requestAnimationFrame(() => resolve());
		})
	);
}

function buildPatternBytes(base: number): Uint8Array {
	const bytes = new Uint8Array(256);
	for (let index = 0; index < 256; index += 1) {
		bytes[index] = (base + index) & 0xff;
	}
	return bytes;
}

function buildHexDump(bytes: Uint8Array): string {
	return Array.from({ length: 16 }, (_, row) => {
		const offset = row * 16;
		const cells = Array.from({ length: 16 }, (_, col) =>
			bytes[offset + col].toString(16).padStart(2, '0')
		).join(' ');
		return `${offset.toString(16).padStart(2, '0')}: ${cells}\n`;
	}).join('');
}

function describeShiftNode(node: Node | null | undefined): string {
	if (!node) return '<null>';
	if (node instanceof Element) {
		const id = node.getAttribute('data-testid') ?? node.getAttribute('aria-label') ?? node.id;
		const parentTestId =
			node.parentElement?.getAttribute('data-testid') ??
			node.parentElement?.tagName.toLowerCase() ??
			'';
		const cls = typeof node.className === 'string' ? node.className.slice(0, 40) : '';
		return `${node.tagName.toLowerCase()}${id ? `[${id}]` : ''}(in ${parentTestId} "${cls}")`;
	}
	const parent = node.parentElement;
	return `#text("${(node.textContent ?? '').trim().slice(0, 20)}") in ${parent ? parent.tagName.toLowerCase() : 'none'}`;
}

function createClsTracker(): ClsTracker {
	const startedAt = performance.now();
	let clsTotal = 0;
	const records: string[] = [];
	let observer: PerformanceObserver | null = null;

	const supported =
		typeof PerformanceObserver !== 'undefined' &&
		Array.isArray(PerformanceObserver.supportedEntryTypes) &&
		PerformanceObserver.supportedEntryTypes.includes('layout-shift');

	if (supported) {
		observer = new PerformanceObserver((list) => {
			for (const entry of list.getEntries()) {
				if (entry.startTime < startedAt) continue;
				const shift = entry as LayoutShiftLike;
				if (typeof shift.value !== 'number' || shift.hadRecentInput) continue;
				clsTotal += shift.value;
				const srcList = (shift.sources ?? []).map((s) => describeShiftNode(s.node)).join(', ');
				records.push(`val=${shift.value.toFixed(6)} sources=[${srcList}]`);
			}
		});
		observer.observe({ type: 'layout-shift', buffered: true });
	}

	return {
		supported,
		cls: () => clsTotal,
		details: () => records.join(' | '),
		disconnect: () => observer?.disconnect()
	};
}

function assertZeroCls(tracker: ClsTracker, label: string): void {
	if (/Chrom(?:e|ium)\//.test(navigator.userAgent)) {
		expect(
			tracker.supported,
			`${label}: expected layout-shift PerformanceObserver support in Chromium`
		).toBe(true);
	}
	if (tracker.supported) {
		expect(
			tracker.cls(),
			`${label}: expected CLS === 0, got ${tracker.cls()} (${tracker.details()})`
		).toBe(0);
	}
}

function readRect(el: Element | null): RectSnapshot | null {
	if (!el) return null;
	const rect = el.getBoundingClientRect();
	return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
}

function captureLandmarks(
	includeGridCells: boolean,
	expectRdlFields: boolean
): Record<string, RectSnapshot> {
	const tabs = document.querySelectorAll('[role="tablist"] [role="tab"]');
	const entries: Array<[string, Element | null]> = [
		['header', document.querySelector('header')],
		['connection-control', document.querySelector('[data-testid="connection-control"]')],
		['session-action', document.querySelector('[data-testid="session-action"]')],
		['session-refresh', document.querySelector('[data-testid="session-refresh"]')],
		['settings-toggle', document.querySelector('[data-testid="settings-toggle"]')],
		['session-status', document.querySelector('[data-testid="session-status"]')],
		['workspace-toolbar', document.querySelector('[data-testid="workspace-toolbar"]')],
		['tab-registers', tabs[0] ?? null],
		['tab-watch', tabs[1] ?? null],
		['tab-log', tabs[2] ?? null],
		['baseline-reset', document.querySelector('[data-testid="baseline-reset"]')],
		['rdl-control', document.querySelector('[data-testid="rdl-control"]')],
		['rdl-primary', document.querySelector('[data-testid="rdl-control"] button')],
		['workspace-panel', document.querySelector('[data-testid="workspace-panel"]')],
		['register-inspector', document.querySelector('[data-testid="register-inspector"]')],
		['tile-hex', document.querySelector('[aria-label="Copy Hex"]')],
		['tile-dec', document.querySelector('[aria-label="Copy Dec"]')],
		['tile-bin', document.querySelector('[aria-label="Copy Bin"]')],
		['bit-grid', document.querySelector('[data-testid="bit-grid"]')],
		['inspector-history', document.querySelector('[data-testid="inspector-history"]')]
	];
	if (expectRdlFields) {
		entries.push(['inspector-fields', document.querySelector('[data-testid="inspector-fields"]')]);
	} else {
		expect(
			document.querySelector('[data-testid="inspector-fields"]'),
			'Expected inspector-fields to be absent without RDL'
		).toBeNull();
	}
	if (includeGridCells) {
		entries.push(['cell-0', document.querySelector('[data-register-address="0"]')]);
		entries.push(['cell-255', document.querySelector('[data-register-address="255"]')]);
	}

	const rects: Record<string, RectSnapshot> = {};
	for (const [name, el] of entries) {
		const rect = readRect(el);
		expect(rect, `Missing persistent landmark "${name}"`).not.toBeNull();
		if (rect) rects[name] = rect;
	}
	return rects;
}

function maxRectDelta(left: RectSnapshot, right: RectSnapshot, checkHeight = true): number {
	const base = Math.max(
		Math.abs(left.x - right.x),
		Math.abs(left.y - right.y),
		Math.abs(left.width - right.width)
	);
	return checkHeight ? Math.max(base, Math.abs(left.height - right.height)) : base;
}

function assertLandmarksStable(
	baseline: Readonly<Record<string, RectSnapshot>>,
	current: Readonly<Record<string, RectSnapshot>>,
	stepLabel: string
): void {
	for (const [name, currentRect] of Object.entries(current)) {
		const baseRect = baseline[name];
		if (!baseRect) continue;
		const checkHeight = name !== 'inspector-history';
		const delta = maxRectDelta(baseRect, currentRect, checkHeight);
		expect(
			delta,
			`Landmark "${name}" drifted ${delta.toFixed(4)}px during "${stepLabel}" (before=${JSON.stringify(baseRect)}, after=${JSON.stringify(currentRect)})`
		).toBeLessThanOrEqual(MAX_DRIFT_PX);
	}
}

function parseWriteBody(init?: RequestInit): { readonly address: number; readonly value: number } {
	const raw = typeof init?.body === 'string' ? init.body : '{}';
	const parsed = JSON.parse(raw) as { readonly address?: number; readonly value?: number };
	return {
		address: parsed.address ?? 0,
		value: parsed.value ?? 0
	};
}

function installFakeDeviceApi(options?: FakeDeviceApiOptions): FakeDeviceApi {
	const writable = options?.writable ?? true;
	const healthDelayMs = options?.healthDelayMs ?? 0;
	const encoder = new TextEncoder();
	const streamUrls: string[] = [];
	const snapshotUrls: string[] = [];
	const pendingWrites: PendingWriteResolver[] = [];
	let activeController: ReadableStreamDefaultController<Uint8Array> | null = null;
	let snapshotBytes = buildPatternBytes(0x30);
	let seq = 0;
	let holdWrites = false;
	let nextWriteReported: number | null = null;
	let healthSettled = false;

	const makeWriteResponse = (address: number, requested: number, reported: number): Response => {
		seq += 1;
		return new Response(
			JSON.stringify({
				address,
				requested,
				reported,
				seq,
				at: Date.now(),
				raw: `Register 0x${address.toString(16)} = 0x${reported.toString(16).padStart(2, '0')}`
			}),
			{ status: 200, headers: { 'Content-Type': 'application/json' } }
		);
	};

	const stubFetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
		if (url.includes('/api/health')) {
			const makeHealthResponse = (): Response => {
				healthSettled = true;
				return new Response(JSON.stringify({ ok: true, writable }), {
					status: 200,
					headers: { 'Content-Type': 'application/json' }
				});
			};
			if (healthDelayMs > 0) {
				return new Promise<Response>((resolve) => {
					setTimeout(() => resolve(makeHealthResponse()), healthDelayMs);
				});
			}
			return Promise.resolve(makeHealthResponse());
		}
		if (url.includes('/api/write')) {
			const { address, value } = parseWriteBody(init);
			if (holdWrites) {
				return new Promise<Response>((resolve) => {
					pendingWrites.push({
						address,
						requested: value,
						finish: (reported: number) => resolve(makeWriteResponse(address, value, reported))
					});
				});
			}
			const reported = nextWriteReported ?? value;
			nextWriteReported = null;
			return Promise.resolve(makeWriteResponse(address, value, reported));
		}
		if (url.includes('/api/stream')) {
			streamUrls.push(url);
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					activeController = controller;
					init?.signal?.addEventListener(
						'abort',
						() => {
							if (activeController === controller) activeController = null;
						},
						{ once: true }
					);
				},
				cancel() {
					activeController = null;
				}
			});
			return Promise.resolve(
				new Response(stream, {
					status: 200,
					headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }
				})
			);
		}
		if (url.includes('/api/snapshot')) {
			snapshotUrls.push(url);
			seq += 1;
			return Promise.resolve(
				new Response(new Uint8Array(snapshotBytes), {
					status: 200,
					headers: {
						'Content-Type': 'application/octet-stream',
						ETag: `"snap-${seq}"`,
						[HEADER_SNAPSHOT_SEQ]: String(seq),
						[HEADER_SNAPSHOT_CAPTURED_AT]: String(Date.now())
					}
				})
			);
		}
		return Promise.resolve(new Response(JSON.stringify({ code: 'unreachable' }), { status: 502 }));
	});

	vi.stubGlobal('fetch', stubFetch);

	const push = (event: StreamEvent): void => {
		activeController?.enqueue(encoder.encode(encodeSseEvent(event)));
	};

	return {
		streamUrls,
		snapshotUrls,
		pendingWrites,
		isHealthSettled: () => healthSettled,
		setSnapshotBytes: (bytes: Uint8Array) => {
			snapshotBytes = bytes.slice();
		},
		setHoldWrites: (hold: boolean) => {
			holdWrites = hold;
		},
		setNextWriteReported: (reported: number | null) => {
			nextWriteReported = reported;
		},
		emitSnapshot: (bytes: Uint8Array, includeRaw = false) => {
			seq += 1;
			push({
				type: 'snapshot',
				seq,
				capturedAt: Date.now(),
				data: encodeSnapshotBase64(bytes),
				...(includeRaw ? { raw: buildHexDump(bytes) } : {})
			});
		},
		emitTick: () => {
			seq += 1;
			push({ type: 'tick', seq, capturedAt: Date.now() });
		},
		emitError: (code: 'unreachable' | 'incomplete', detail?: string) => {
			push({ type: 'error', code, ...(detail ? { detail } : {}) });
		},
		closeStream: () => {
			activeController?.close();
			activeController = null;
		}
	};
}

function seedPopulatedStorage(): void {
	const watches = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
	window.localStorage.setItem(
		SETTINGS_STORAGE_KEY,
		JSON.stringify({
			transportMode: 'network',
			intervalMs: 250,
			host: '10.0.0.5',
			port: '5259',
			slot: '3',
			watches
		})
	);
	window.localStorage.setItem(
		RDL_STORAGE_KEY,
		JSON.stringify({
			fileName: 'board.rdl',
			source: RICH_RDL_SOURCE
		})
	);
}

beforeEach(() => {
	window.localStorage.clear();
	window.history.replaceState(null, '', window.location.pathname);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	window.localStorage.clear();
	window.history.replaceState(null, '', window.location.pathname);
});

async function verifyColdLoadViewport(
	viewport: { readonly width: number; readonly height: number },
	mode: 'empty' | 'populated'
): Promise<void> {
	window.localStorage.clear();
	window.history.replaceState(null, '', window.location.pathname);
	const hasRdl = mode === 'populated';
	if (hasRdl) {
		seedPopulatedStorage();
	}

	const api = installFakeDeviceApi();
	const tracker = createClsTracker();
	const screen = render(Page);
	await document.fonts.ready;
	await waitTwoFrames();

	const labelPrefix = `${viewport.width}x${viewport.height}/${mode}`;
	const baseline = captureLandmarks(true, hasRdl);

	if (hasRdl) {
		expect(page.getByTestId('settings-toggle').element().getAttribute('title')).toBe(
			'Settings · :5259'
		);
		await expect.element(page.getByRole('tab', { name: 'Watch (12)' })).toBeVisible();
		await expect.element(page.getByText('board.rdl')).toBeVisible();
	}

	const hostInput = page.getByLabelText('Host');
	if (!hasRdl) {
		await userEvent.fill(hostInput, '10.0.0.5');
	}
	await page.getByRole('button', { name: 'Connect' }).click();
	await expect.poll(() => api.streamUrls.length).toBe(1);

	api.emitSnapshot(buildPatternBytes(0x50));
	await expect
		.poll(() => document.querySelector('[data-register-address="0"]')?.textContent?.trim())
		.toBe('50');
	await expect.element(page.getByTestId('session-status')).toHaveTextContent('Connected');
	await waitFrame();
	assertLandmarksStable(baseline, captureLandmarks(true, hasRdl), `${labelPrefix} live snapshot`);

	await page.getByRole('tab', { name: /Watch/ }).click();
	await waitFrame();
	assertLandmarksStable(baseline, captureLandmarks(false, hasRdl), `${labelPrefix} watch tab`);

	await page.getByRole('tab', { name: 'Registers' }).click();
	await waitTwoFrames();
	assertLandmarksStable(baseline, captureLandmarks(true, hasRdl), `${labelPrefix} registers tab`);

	assertZeroCls(tracker, labelPrefix);
	tracker.disconnect();
	screen.unmount();
}

describe('zero layout shift contract', () => {
	it(
		'maintains CLS === 0 and <= 0.02px landmark drift across all critical live transitions',
		{ timeout: 45_000 },
		async () => {
			await page.viewport(1440, 900);
			const api = installFakeDeviceApi();
			const tracker = createClsTracker();

			const screen = render(Page);
			await document.fonts.ready;
			await waitTwoFrames();

			const baseline = captureLandmarks(true, false);
			const waitOutsideInputWindow = async (ms: number): Promise<void> => {
				if (tracker.supported) await sleep(ms);
			};
			const check = async (label: string, onRegistersTab = true, hasRdl = false): Promise<void> => {
				await waitFrame();
				assertLandmarksStable(baseline, captureLandmarks(onRegistersTab, hasRdl), label);
			};

			// 1. Settings dialog open/close and Port change while disconnected
			await page.getByTestId('settings-toggle').click();
			await expect.element(page.getByTestId('settings-dialog')).toBeVisible();
			await check('settings dialog open');
			const portInput = page.getByLabelText('Port', { exact: true });
			await userEvent.fill(portInput, '5259');
			expect(page.getByTestId('settings-toggle').element().getAttribute('title')).toBe(
				'Settings · :5259'
			);
			await userEvent.fill(portInput, '5253');
			expect(page.getByTestId('settings-toggle').element().getAttribute('title')).toBe('Settings');
			await userEvent.keyboard('{Escape}');
			await check('settings dialog closed after port change');

			// 2. Type host & slot, Connect, wait > 600ms (outside Chromium 500ms hadRecentInput), then emit snapshot
			await userEvent.fill(page.getByLabelText('Host'), '10.0.0.9');
			await userEvent.fill(page.getByLabelText('Slot'), '14');
			await check('type host and slot');

			await page.getByRole('button', { name: 'Connect' }).click();
			await expect.poll(() => api.streamUrls.length).toBe(1);
			await check('connecting state');

			await waitOutsideInputWindow(620);
			const initialBytes = buildPatternBytes(0x20);
			api.emitSnapshot(initialBytes);
			await expect
				.poll(() => document.querySelector('[data-register-address="0"]')?.textContent?.trim())
				.toBe('20');
			await check('delayed first SSE snapshot (>600ms)');

			// 3. Unchanged tick -> single-byte diff -> Baseline reset -> all-bytes change
			api.emitTick();
			await check('unchanged SSE tick');

			const singleChange = initialBytes.slice();
			singleChange[0] = 0xa5;
			api.emitSnapshot(singleChange);
			await expect.element(page.getByTestId('inspector-diff')).toHaveTextContent('0x20 → 0xA5');
			await check('single-byte change diff visible');

			await page.getByTestId('baseline-reset').click();
			await expect.poll(() => document.querySelector('[data-testid="inspector-diff"]')).toBeNull();
			await check('baseline reset clears diff');

			const allChanged = buildPatternBytes(0x80);
			api.emitSnapshot(allChanged);
			await expect
				.poll(() => document.querySelector('[data-register-address="0"]')?.textContent?.trim())
				.toBe('80');
			await check('all-bytes change');

			// 4. Error events (unreachable, incomplete 5/16) -> Disconnect -> Connect -> Recovery
			api.emitError('unreachable');
			await expect.element(page.getByTestId('session-status')).toHaveTextContent('Unreachable');
			await check('unreachable error');

			api.emitError('incomplete', '5/16');
			await expect.element(page.getByTestId('session-status')).toHaveTextContent('Incomplete 5/16');
			await check('incomplete error');

			await page.getByRole('button', { name: 'Disconnect' }).click();
			await expect.element(page.getByTestId('session-status')).toHaveTextContent('Idle');
			await check('disconnect while degraded');

			await page.getByRole('button', { name: 'Connect' }).click();
			await expect.poll(() => api.streamUrls.length).toBe(2);
			api.emitSnapshot(allChanged);
			await expect.element(page.getByTestId('session-status')).toHaveTextContent('Connected');
			await check('retry recovery');

			// 5. Refresh (/api/snapshot) and Interval change inside Settings dialog
			const refreshBytes = buildPatternBytes(0x41);
			api.setSnapshotBytes(refreshBytes);
			await page.getByTestId('session-refresh').click();
			await expect.poll(() => api.snapshotUrls.length).toBe(1);
			await expect
				.poll(() => document.querySelector('[data-register-address="0"]')?.textContent?.trim())
				.toBe('41');
			await check('manual refresh');

			await page.getByTestId('settings-toggle').click();
			await expect.element(page.getByTestId('settings-dialog')).toBeVisible();
			await page.getByRole('button', { name: '100ms' }).click();
			await check('interval 100ms');
			await page.getByRole('button', { name: '1s' }).click();
			await check('interval 1s');
			await page.getByRole('button', { name: '250ms' }).click();
			await userEvent.keyboard('{Escape}');
			await check('interval 250ms and close settings');

			// 6. RDL load (after >500ms outside Chromium hadRecentInput), selection, field diffs, baseline reset
			await waitOutsideInputWindow(550);
			const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
			expect(fileInput).not.toBeNull();
			await userEvent.upload(
				fileInput as HTMLInputElement,
				new File([RICH_RDL_SOURCE], 'board.rdl', { type: 'text/plain' })
			);
			await expect
				.element(page.getByRole('button', { name: 'Replace RDL board.rdl' }))
				.toBeVisible();
			await check('RDL load', true, true);

			const cell0 = document.querySelector<HTMLButtonElement>('[data-register-address="0"]');
			expect(cell0).not.toBeNull();
			cell0?.focus();
			await check('select unmapped 0x00', true, true);

			await userEvent.keyboard('{ArrowRight}');
			await expect
				.element(page.getByTestId('register-inspector'))
				.toHaveTextContent('Empty Register');
			await check('select 0-field register 0x01', true, true);

			await userEvent.keyboard('{ArrowRight}');
			await expect
				.element(page.getByTestId('register-inspector'))
				.toHaveTextContent('Eight Field Control');
			await check('select 8-field register 0x02', true, true);

			await userEvent.keyboard('{ArrowRight}');
			await expect
				.element(page.getByTestId('register-inspector'))
				.toHaveTextContent('Long Enum Configuration');
			await check('select long-enum register 0x03', true, true);

			// 6b. Multi-field diff transitions on 0x03 + baseline reset ('b')
			const fieldDiffA = refreshBytes.slice();
			fieldDiffA[0x03] = 0x00;
			api.emitSnapshot(fieldDiffA);
			await expect
				.element(page.getByTestId('inspector-fields'))
				.toHaveTextContent('NORMAL_OPERATION_STANDARD_CLOCK_MODE');
			await page.getByTestId('baseline-reset').click();
			await check('RDL field baseline snapshot on 0x03', true, true);

			const opModeRow = document.querySelector('[data-field-name="OP_MODE"]');
			const readyRow = document.querySelector('[data-field-name="READY"]');
			const opModeBaselineRect = readRect(opModeRow);
			const readyBaselineRect = readRect(readyRow);
			expect(opModeBaselineRect).not.toBeNull();
			expect(readyBaselineRect).not.toBeNull();

			await waitOutsideInputWindow(550);
			const fieldDiffB = fieldDiffA.slice();
			fieldDiffB[0x03] = 0x01;
			api.emitSnapshot(fieldDiffB);
			await expect
				.poll(() =>
					document.querySelector('[data-field-name="OP_MODE"]')?.getAttribute('data-field-changed')
				)
				.toBe('true');
			await check('RDL field long-enum diff visible', true, true);
			expect(maxRectDelta(opModeBaselineRect!, readRect(opModeRow)!)).toBeLessThanOrEqual(
				MAX_DRIFT_PX
			);
			expect(maxRectDelta(readyBaselineRect!, readRect(readyRow)!)).toBeLessThanOrEqual(
				MAX_DRIFT_PX
			);

			const fieldDiffC = fieldDiffB.slice();
			fieldDiffC[0x03] = 0x82;
			api.emitSnapshot(fieldDiffC);
			await expect
				.poll(() =>
					document.querySelector('[data-field-name="READY"]')?.getAttribute('data-field-changed')
				)
				.toBe('true');
			await check('RDL field multi-field diff visible', true, true);
			expect(maxRectDelta(opModeBaselineRect!, readRect(opModeRow)!)).toBeLessThanOrEqual(
				MAX_DRIFT_PX
			);
			expect(maxRectDelta(readyBaselineRect!, readRect(readyRow)!)).toBeLessThanOrEqual(
				MAX_DRIFT_PX
			);

			await userEvent.keyboard('b');
			await expect
				.poll(() =>
					document.querySelector('[data-field-name="OP_MODE"]')?.getAttribute('data-field-changed')
				)
				.toBe('false');
			await check('keyboard baseline reset clears field diffs', true, true);

			// 7. Grid hover enter, glide across multiple cells, and leave (floating tooltip + crosshair)
			const cell2El = document.querySelector<HTMLElement>('[data-register-address="2"]');
			const cell3El = document.querySelector<HTMLElement>('[data-register-address="3"]');
			const headerEl = document.querySelector<HTMLElement>('header');
			expect(cell2El).not.toBeNull();
			expect(cell3El).not.toBeNull();
			expect(headerEl).not.toBeNull();

			await userEvent.hover(page.elementLocator(cell2El as HTMLElement));
			await expect.element(page.getByTestId('grid-tooltip')).toBeVisible();
			await check('grid hover enter tooltip visible', true, true);

			await userEvent.hover(page.elementLocator(cell3El as HTMLElement));
			await expect.element(page.getByTestId('grid-tooltip')).toHaveTextContent('0x03');
			await check('grid hover glide to cell 3', true, true);

			await userEvent.hover(page.elementLocator(headerEl as HTMLElement));
			await expect.poll(() => document.querySelector('[data-testid="grid-tooltip"]')).toBeNull();
			await check('grid hover leave hides tooltip', true, true);

			// 8. Inspector Info popover open & close
			await page.getByTestId('inspector-info-trigger').click();
			await expect.element(page.getByTestId('inspector-info-popover')).toBeVisible();
			await check('inspector info popover open', true, true);
			await userEvent.keyboard('{Escape}');
			await expect
				.poll(() => document.querySelector('[data-testid="inspector-info-popover"]'))
				.toBeNull();
			await check('inspector info popover closed', true, true);

			// 9. Staged write draft: bit toggle + Esc discard, Hex edit + optimistic pending + OK, Enum picker + mismatch + Esc
			const bit7Btn = document.querySelector<HTMLButtonElement>('[data-bit="7"]');
			bit7Btn?.click();
			await expect.element(page.getByTestId('draft-diff')).toBeVisible();
			await check('staged write bit toggle dirty', true, true);
			await userEvent.keyboard('{Escape}');
			await expect.poll(() => document.querySelector('[data-testid="draft-diff"]')).toBeNull();
			await check('staged write Esc discard', true, true);

			api.setHoldWrites(true);
			const hexInput = page.getByTestId('inspector-hex-input');
			await userEvent.fill(hexInput, '0x03');
			await expect.element(page.getByTestId('write-commit')).toBeVisible();
			await check('staged write hex edit dirty', true, true);

			await page.getByTestId('write-commit').click();
			await expect.poll(() => api.pendingWrites.length).toBe(1);
			await expect.element(page.getByTestId('write-commit')).toHaveTextContent('Writing');
			await check('optimistic pending write', true, true);

			api.pendingWrites.shift()?.finish(0x03);
			api.setHoldWrites(false);
			await expect.element(page.getByTestId('write-status')).toHaveTextContent('Wrote 0x03');
			await check('write OK completed', true, true);

			api.setNextWriteReported(0x03);
			await page.getByTestId('field-enum-trigger-OP_MODE').click();
			await page.getByRole('option', { name: /HIGH_SPEED_BURST_CAPTURE_OVERRIDE_MODE/ }).click();
			await expect.element(page.getByTestId('draft-diff')).toBeVisible();
			await check('staged write enum picker dirty', true, true);

			await page.getByTestId('write-commit').click();
			await expect.element(page.getByTestId('write-status')).toHaveTextContent('≠ 0x03/0x02');
			await check('write mismatch rollback', true, true);

			await page.getByTestId('write-discard').click();
			await expect.poll(() => document.querySelector('[data-testid="draft-diff"]')).toBeNull();
			await check('write mismatch discard', true, true);

			// 10. Pin/Unpin across 0 -> 1 -> 9 -> 10 boundary
			for (let addr = 0; addr < 10; addr += 1) {
				const cell = document.querySelector<HTMLButtonElement>(`[data-register-address="${addr}"]`);
				cell?.click();
				await Promise.resolve();
				const pinBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Pin"]');
				pinBtn?.click();
				if (addr === 0 || addr === 8 || addr === 9) {
					await check(`pin count ${addr + 1}`, true, true);
				}
			}
			await expect.element(page.getByRole('tab', { name: 'Watch (10)' })).toBeVisible();

			await page.getByRole('button', { name: 'Unpin' }).click();
			await expect.element(page.getByRole('tab', { name: 'Watch (9)' })).toBeVisible();
			await check('unpin 10 -> 9', true, true);

			// 11. Find open, type query, select match, close
			await userEvent.keyboard('/');
			const findInput = page.getByRole('combobox', { name: 'Find register' });
			await userEvent.fill(findInput, 'LONG_ENUM');
			const findResults = page.getByRole('listbox', { name: 'Search results' });
			await expect
				.element(findResults.getByRole('option', { selected: true }))
				.toHaveTextContent('0x03');
			await check('find open with matches', true, true);
			await userEvent.type(findInput, '{Enter}');
			await expect.element(findResults).not.toBeInTheDocument();
			await expect.element(page.getByTestId('register-inspector')).toHaveTextContent('0x03');
			await check('find select match and close', true, true);

			// 12. Tab switches (Registers <-> Watch <-> Log) + Events | Raw toggle + Copy buttons
			await page.getByRole('tab', { name: 'Watch (9)' }).click();
			await expect.element(page.getByTestId('watch-list')).toBeVisible();
			await check('switch to Watch tab', false, true);

			await page.getByRole('tab', { name: 'Log' }).click();
			await expect.element(page.getByTestId('raw-log')).toBeVisible();
			await check('switch to Log tab (Events mode)', false, true);

			await page.getByTestId('log-mode-raw').click();
			await expect.poll(() => api.streamUrls.some((url) => url.includes('raw=1'))).toBe(true);
			api.emitSnapshot(refreshBytes, true);
			await expect.element(page.getByTestId('raw-log')).toHaveTextContent('00: 41');
			await check('RawLog switched to Raw mode', false, true);

			await page.getByTestId('log-mode-events').click();
			await check('RawLog switched back to Events mode', false, true);

			await page.getByRole('button', { name: 'Copy address' }).click();
			await page.getByRole('button', { name: 'Copy Hex' }).click();
			await page.getByRole('button', { name: 'Copy Dec' }).click();
			await page.getByRole('button', { name: 'Copy Bin' }).click();
			await page.getByRole('button', { name: 'Copy', exact: true }).click();
			await check('copy feedback active', false, true);

			await page.getByRole('tab', { name: 'Registers' }).click();
			await expect.element(page.getByTestId('register-grid')).toBeVisible();
			await check('switch back to Registers tab', true, true);

			// 13. RDL replace (after >500ms outside hadRecentInput), invalid file, clear
			await waitOutsideInputWindow(550);
			await userEvent.upload(
				fileInput as HTMLInputElement,
				new File([REPLACEMENT_RDL_SOURCE], 'alt-very-long-register-definition-name.rdl', {
					type: 'text/plain'
				})
			);
			await expect
				.element(
					page.getByRole('button', {
						name: 'Replace RDL alt-very-long-register-definition-name.rdl'
					})
				)
				.toBeVisible();
			await check('RDL replace with long filename', true, true);

			await userEvent.upload(
				fileInput as HTMLInputElement,
				new File(['addrmap broken {'], 'invalid.rdl', { type: 'text/plain' })
			);
			await check('RDL invalid file ignored', true, true);

			await page.getByRole('button', { name: 'Clear RDL' }).click();
			await expect.element(page.getByRole('button', { name: 'Load RDL' })).toBeVisible();
			await check('RDL clear', true, false);

			// 14. Disconnect
			await page.getByRole('button', { name: 'Disconnect' }).click();
			await expect.element(page.getByRole('button', { name: 'Connect' })).toBeVisible();
			await check('disconnect', true, false);

			await waitTwoFrames();
			assertZeroCls(tracker, 'live transitions');
			tracker.disconnect();
			screen.unmount();
		}
	);

	it('maintains CLS === 0 and <= 0.02px landmark drift on empty and populated cold loads across key viewports', async () => {
		for (const viewport of VIEWPORTS) {
			await page.viewport(viewport.width, viewport.height);
			await verifyColdLoadViewport(viewport, 'empty');
			await verifyColdLoadViewport(viewport, 'populated');
		}
	}, 30_000);

	it('maintains CLS === 0 when pre-loaded RDL selects a mapped writable register (?addr=0x02) and first snapshot arrives after 700ms', async () => {
		await page.viewport(1440, 900);
		const preloadedRdl = `addrmap preload_board {
			enum mode_e {
				MODE_OFF = 2'd0;
				MODE_ACTIVE_STANDARD = 2'd1;
				MODE_EXTENDED_LOOPBACK = 2'd2;
			};
			reg {
				name = "Preloaded Mixed Control";
				field { name = "Operating Mode"; encode = mode_e; } OP_MODE[1:0];
				field { name = "Enable Gate"; } EN[2:2];
				field { name = "Gain Trim"; } GAIN[6:3];
				field { name = "Status Ready"; sw = r; } READY[7:7];
			} MIXED_CTRL @ 0x02;
		};`;
		window.localStorage.setItem(
			SETTINGS_STORAGE_KEY,
			JSON.stringify({
				transportMode: 'network',
				intervalMs: 250,
				host: '10.0.0.5',
				port: '5253',
				slot: '1',
				watches: []
			})
		);
		window.localStorage.setItem(
			RDL_STORAGE_KEY,
			JSON.stringify({
				fileName: 'preload.rdl',
				source: preloadedRdl
			})
		);
		window.history.replaceState(null, '', `${window.location.pathname}?addr=0x02`);

		const api = installFakeDeviceApi();
		const tracker = createClsTracker();
		const screen = render(Page);
		await document.fonts.ready;
		await waitTwoFrames();

		const baseline = captureLandmarks(true, true);
		const modeRowBefore = readRect(document.querySelector('[data-field-name="OP_MODE"]'));
		const enRowBefore = readRect(document.querySelector('[data-field-name="EN"]'));
		const gainRowBefore = readRect(document.querySelector('[data-field-name="GAIN"]'));
		const readyRowBefore = readRect(document.querySelector('[data-field-name="READY"]'));
		expect(modeRowBefore).not.toBeNull();
		expect(enRowBefore).not.toBeNull();
		expect(gainRowBefore).not.toBeNull();
		expect(readyRowBefore).not.toBeNull();
		expect(
			document.querySelector('[data-field-name="READY"] [title="Read-only"]')?.textContent?.trim()
		).toBe('RO');

		await page.getByRole('button', { name: 'Connect' }).click();
		await expect.poll(() => api.streamUrls.length).toBe(1);

		// Wait >500ms outside Chromium's hadRecentInput exclusion window before delivering first snapshot
		await sleep(700);
		const snap = buildPatternBytes(0x40);
		snap[0x02] = 0x8d; // READY=1, GAIN=1, EN=1, OP_MODE=MODE_ACTIVE_STANDARD
		api.emitSnapshot(snap);
		await expect
			.poll(() => document.querySelector('[data-register-address="2"]')?.textContent?.trim())
			.toBe('8D');
		await waitTwoFrames();

		assertLandmarksStable(baseline, captureLandmarks(true, true), 'preloaded RDL delayed snapshot');
		expect(
			maxRectDelta(modeRowBefore!, readRect(document.querySelector('[data-field-name="OP_MODE"]'))!)
		).toBeLessThanOrEqual(MAX_DRIFT_PX);
		expect(
			maxRectDelta(enRowBefore!, readRect(document.querySelector('[data-field-name="EN"]'))!)
		).toBeLessThanOrEqual(MAX_DRIFT_PX);
		expect(
			maxRectDelta(gainRowBefore!, readRect(document.querySelector('[data-field-name="GAIN"]'))!)
		).toBeLessThanOrEqual(MAX_DRIFT_PX);
		expect(
			maxRectDelta(readyRowBefore!, readRect(document.querySelector('[data-field-name="READY"]'))!)
		).toBeLessThanOrEqual(MAX_DRIFT_PX);
		expect(
			document.querySelector('[data-field-name="READY"] [title="Read-only"]')?.textContent?.trim()
		).toBe('RO');

		assertZeroCls(tracker, 'preloaded RDL ?addr=0x02 + 700ms first snapshot');
		tracker.disconnect();
		screen.unmount();
	}, 20_000);

	it('maintains CLS === 0 and <= 0.02px field row drift on read-only server when delayed /api/health returns writable:false after 600ms', async () => {
		await page.viewport(1440, 900);
		const preloadedRdl = `addrmap preload_ro_board {
			enum mode_e {
				MODE_OFF = 2'd0;
				MODE_ACTIVE_STANDARD = 2'd1;
				MODE_EXTENDED_LOOPBACK = 2'd2;
			};
			reg {
				name = "Preloaded Mixed Control";
				field { name = "Operating Mode"; encode = mode_e; } OP_MODE[1:0];
				field { name = "Enable Gate"; } EN[2:2];
				field { name = "Gain Trim"; } GAIN[6:3];
				field { name = "Status Ready"; sw = r; } READY[7:7];
			} MIXED_CTRL @ 0x02;
		};`;
		window.localStorage.setItem(
			SETTINGS_STORAGE_KEY,
			JSON.stringify({
				transportMode: 'network',
				intervalMs: 250,
				host: '10.0.0.5',
				port: '5253',
				slot: '1',
				watches: []
			})
		);
		window.localStorage.setItem(
			RDL_STORAGE_KEY,
			JSON.stringify({
				fileName: 'preload.rdl',
				source: preloadedRdl
			})
		);
		window.history.replaceState(null, '', `${window.location.pathname}?addr=0x02`);

		// Delay /api/health (>500ms outside Chromium's hadRecentInput exclusion window)
		const api = installFakeDeviceApi({ writable: false, healthDelayMs: 600 });
		const tracker = createClsTracker();
		const screen = render(Page);
		await document.fonts.ready;
		await waitTwoFrames();

		const baseline = captureLandmarks(true, true);
		const modeRowBefore = readRect(document.querySelector('[data-field-name="OP_MODE"]'));
		const enRowBefore = readRect(document.querySelector('[data-field-name="EN"]'));
		const gainRowBefore = readRect(document.querySelector('[data-field-name="GAIN"]'));
		const readyRowBefore = readRect(document.querySelector('[data-field-name="READY"]'));
		expect(modeRowBefore).not.toBeNull();
		expect(enRowBefore).not.toBeNull();
		expect(gainRowBefore).not.toBeNull();
		expect(readyRowBefore).not.toBeNull();
		expect(
			document.querySelector('[data-field-name="READY"] [title="Read-only"]')?.textContent?.trim()
		).toBe('RO');

		// Wait until delayed /api/health settles with writable: false (outside recent-input window)
		await expect.poll(() => api.isHealthSettled(), { timeout: 3000 }).toBe(true);
		await waitTwoFrames();

		assertLandmarksStable(baseline, captureLandmarks(true, true), 'read-only health settled');
		expect(
			maxRectDelta(modeRowBefore!, readRect(document.querySelector('[data-field-name="OP_MODE"]'))!)
		).toBeLessThanOrEqual(MAX_DRIFT_PX);
		expect(
			maxRectDelta(enRowBefore!, readRect(document.querySelector('[data-field-name="EN"]'))!)
		).toBeLessThanOrEqual(MAX_DRIFT_PX);
		expect(
			maxRectDelta(gainRowBefore!, readRect(document.querySelector('[data-field-name="GAIN"]'))!)
		).toBeLessThanOrEqual(MAX_DRIFT_PX);
		expect(
			maxRectDelta(readyRowBefore!, readRect(document.querySelector('[data-field-name="READY"]'))!)
		).toBeLessThanOrEqual(MAX_DRIFT_PX);

		// Connect and deliver snapshot after >500ms outside hadRecentInput; editors stay hidden & rows stay invariant
		await page.getByRole('button', { name: 'Connect' }).click();
		await expect.poll(() => api.streamUrls.length).toBe(1);
		if (tracker.supported) await sleep(600);
		const snap = buildPatternBytes(0x40);
		snap[0x02] = 0x8d;
		api.emitSnapshot(snap);
		await expect
			.poll(() => document.querySelector('[data-register-address="2"]')?.textContent?.trim())
			.toBe('8D');
		await waitTwoFrames();

		expect(document.querySelector('[data-testid="inspector-hex-input"]')).toBeNull();
		expect(document.querySelector('[data-testid="field-enum-trigger-OP_MODE"]')).toBeNull();
		expect(document.querySelector('[data-testid="field-toggle-EN"]')).toBeNull();
		expect(document.querySelector('[data-testid="field-input-GAIN"]')).toBeNull();

		assertLandmarksStable(
			baseline,
			captureLandmarks(true, true),
			'read-only server delayed snapshot'
		);
		expect(
			maxRectDelta(modeRowBefore!, readRect(document.querySelector('[data-field-name="OP_MODE"]'))!)
		).toBeLessThanOrEqual(MAX_DRIFT_PX);
		expect(
			maxRectDelta(enRowBefore!, readRect(document.querySelector('[data-field-name="EN"]'))!)
		).toBeLessThanOrEqual(MAX_DRIFT_PX);
		expect(
			maxRectDelta(gainRowBefore!, readRect(document.querySelector('[data-field-name="GAIN"]'))!)
		).toBeLessThanOrEqual(MAX_DRIFT_PX);
		expect(
			maxRectDelta(readyRowBefore!, readRect(document.querySelector('[data-field-name="READY"]'))!)
		).toBeLessThanOrEqual(MAX_DRIFT_PX);
		expect(
			document.querySelector('[data-field-name="READY"] [title="Read-only"]')?.textContent?.trim()
		).toBe('RO');

		assertZeroCls(tracker, 'read-only server preloaded RDL ?addr=0x02 + 600ms /api/health');
		tracker.disconnect();
		screen.unmount();
	}, 20_000);

	it(
		'maintains CLS === 0 and <= 0.02px landmark drift across Baseline digit buckets, centered RDL transitions, and ExportPopover scopes',
		{ timeout: 30_000 },
		async () => {
			await page.viewport(1440, 900);
			const api = installFakeDeviceApi();
			const tracker = createClsTracker();
			const screen = render(Page);
			await document.fonts.ready;
			await waitTwoFrames();

			const baseline = captureLandmarks(true, false);
			const check = async (label: string, onRegistersTab = true, hasRdl = false): Promise<void> => {
				await waitFrame();
				assertLandmarksStable(baseline, captureLandmarks(onRegistersTab, hasRdl), label);
			};

			// Connect and deliver initial baseline snapshot (diffCount = 0)
			await userEvent.fill(page.getByLabelText('Host'), '10.0.0.5');
			await page.getByRole('button', { name: 'Connect' }).click();
			await expect.poll(() => api.streamUrls.length).toBe(1);

			const baseBytes = buildPatternBytes(0x10);
			api.emitSnapshot(baseBytes);
			await expect
				.poll(() => document.querySelector('[data-register-address="0"]')?.textContent?.trim())
				.toBe('10');
			await expect.element(page.getByTestId('session-status')).toHaveTextContent('Connected');
			await expect.element(page.getByTestId('baseline-reset')).toHaveTextContent(/Δ 0 ·/);
			await check('baseline initial Δ 0');

			// 1. Step Baseline diffCount across digit buckets (0 -> 1 -> 12 -> 120) outside 500ms recent-input window
			if (tracker.supported) await sleep(600);
			for (const count of [1, 12, 120]) {
				const mutated = baseBytes.slice();
				for (let index = 0; index < count; index += 1) {
					mutated[index] = (mutated[index] + 1) & 0xff;
				}
				api.emitSnapshot(mutated);
				await expect
					.element(page.getByTestId('baseline-reset'))
					.toHaveTextContent(new RegExp(`Δ ${count} ·`));
				await check(`baseline diffCount -> ${count}`);
			}

			await page.getByTestId('baseline-reset').click();
			await expect.element(page.getByTestId('baseline-reset')).toHaveTextContent(/Δ 0 ·/);
			await check('baseline reset 120 -> 0');

			// 2. Centered empty Load RDL -> loaded filename -> cleared back to centered Load RDL
			if (tracker.supported) await sleep(600);
			const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
			expect(fileInput).not.toBeNull();
			await userEvent.upload(
				fileInput as HTMLInputElement,
				new File([RICH_RDL_SOURCE], 'board.rdl', { type: 'text/plain' })
			);
			await expect
				.element(page.getByRole('button', { name: 'Replace RDL board.rdl' }))
				.toBeVisible();
			await check('centered Load RDL -> loaded board.rdl', true, true);

			await page.getByRole('button', { name: 'Clear RDL' }).click();
			await expect.element(page.getByRole('button', { name: 'Load RDL' })).toBeVisible();
			await check('loaded board.rdl -> cleared centered Load RDL', true, false);

			// 3. ExportPopover from Inspector & Log: open, switch register / watch / all scopes, close
			await page.getByRole('button', { name: 'Pin' }).click();
			await expect.element(page.getByRole('tab', { name: 'Watch (1)' })).toBeVisible();

			await page.getByTestId('inspector-export-trigger').click();
			await expect.element(page.getByTestId('export-popover')).toBeVisible();
			await check('inspector export popover open', true, false);
			await page.getByTestId('export-scope-watch').click();
			await check('inspector export scope -> watch', true, false);
			await page.getByTestId('export-scope-all').click();
			await check('inspector export scope -> all', true, false);
			await page.getByTestId('export-scope-register').click();
			await check('inspector export scope -> register', true, false);
			await userEvent.keyboard('{Escape}');
			await expect.poll(() => document.querySelector('[data-testid="export-popover"]')).toBeNull();
			await check('inspector export popover closed', true, false);

			await page.getByRole('tab', { name: 'Log' }).click();
			await expect.element(page.getByTestId('raw-log')).toBeVisible();
			await page.getByTestId('log-export-trigger').click();
			await expect.element(page.getByTestId('export-popover')).toBeVisible();
			await check('log export popover open', false, false);
			await page.getByTestId('export-scope-register').click();
			await check('log export scope -> register', false, false);
			await page.getByTestId('export-scope-watch').click();
			await check('log export scope -> watch', false, false);
			await page.getByTestId('export-scope-all').click();
			await check('log export scope -> all', false, false);
			await userEvent.keyboard('{Escape}');
			await expect.poll(() => document.querySelector('[data-testid="export-popover"]')).toBeNull();
			await check('log export popover closed', false, false);

			await waitTwoFrames();
			assertZeroCls(tracker, 'baseline digit buckets + centered RDL + export popovers');
			tracker.disconnect();
			screen.unmount();
		}
	);
});
