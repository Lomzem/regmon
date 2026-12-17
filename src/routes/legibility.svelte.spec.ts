import './layout.css';
import { page, userEvent } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-svelte';
import { encodeSnapshotBase64, encodeSseEvent, type StreamEvent } from '$lib/contracts/device-api';
import Page from './+page.svelte';

const RDL_FILE_NAME = 'alt-very-long-register-definition-name.rdl';

const LEGIBILITY_RDL_SOURCE = `addrmap legibility_board {
	enum video_fmt_e {
		FMT_1280X720P = 4'd1;
		FMT_1920X1080I = 4'd2;
		FMT_1920X1080P = 4'd3;
		FMT_3840X2160P = 4'd5;
	};
	enum frame_rate_e {
		FPS_29_97 = 4'd1;
		FPS_59_94 = 4'd2;
		FPS_60_00 = 4'd3;
	};
	enum diag_mode_e {
		NORMAL_OPERATION_STANDARD_CLOCK_MODE = 2'd0;
		EXTENDED_DIAGNOSTIC_LOOPBACK_CALIBRATION_MODE = 2'd1;
		HIGH_SPEED_BURST_CAPTURE_OVERRIDE_MODE = 2'd2;
		LOW_POWER_STANDBY_SAFE_SHUTDOWN_MODE = 2'd3;
	};
	reg {
		name = "Video Format Configuration";
		desc = "Configures preferred output video format and frame rate.";
		field { name = "Preferred Video Format"; encode = video_fmt_e; } PREF_VID_FMT[3:0];
		field { name = "Frame Rate"; encode = frame_rate_e; } PREF_FPS[7:4];
	} VIDEO_FMT_CFG @ 0x01;
	reg {
		name = "Long Enum Configuration Register With Extended Display Title";
		desc = "Stress register with long display title and 45-character enum labels.";
		field { name = "Operating Mode"; encode = diag_mode_e; } OP_MODE[1:0];
		field { name = "Status Flag"; } READY[7:7];
	} LONG_ENUM_REG @ 0x03;
	reg {
		name = "Mixed Access Control";
		desc = "Writable and read-only hex and enum fields.";
		field { name = "Control Enable"; sw = rw; } EN[0:0];
		field { name = "Output Format"; sw = rw; encode = video_fmt_e; } OUT_FMT[4:1];
		field { name = "Diagnostic State"; sw = r; encode = diag_mode_e; } DIAG_STATE[6:5];
		field { name = "Lock Status"; sw = r; } LOCK_STAT[7:7];
	} MIXED_ACCESS @ 0x04;
	reg {
		name = "Hardware Counter";
		desc = "Read-only 8-bit hardware counter.";
		field { name = "Hardware Counter"; sw = r; } HW_CNT[7:0];
	} RO_COUNTER @ 0x05;
};`;

const VIEWPORTS = [
	{ width: 1024, height: 768 },
	{ width: 1280, height: 720 },
	{ width: 1366, height: 768 },
	{ width: 1440, height: 900 },
	{ width: 1920, height: 1080 }
] as const;

interface FakeStreamApi {
	readonly streamUrls: string[];
	readonly emitSnapshot: (bytes: Uint8Array) => void;
}

function waitTwoFrames(): Promise<void> {
	return new Promise((resolve) =>
		requestAnimationFrame(() => {
			requestAnimationFrame(() => resolve());
		})
	);
}

function buildBytes(overrides: Readonly<Record<number, number>>): Uint8Array {
	const bytes = new Uint8Array(256);
	for (let index = 0; index < 256; index += 1) {
		bytes[index] = index & 0xff;
	}
	for (const [addrKey, value] of Object.entries(overrides)) {
		bytes[Number(addrKey)] = value & 0xff;
	}
	return bytes;
}

function installFakeApi(): FakeStreamApi {
	const encoder = new TextEncoder();
	const streamUrls: string[] = [];
	let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
	let seq = 0;

	const stubFetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
		if (url.includes('/api/health')) {
			return Promise.resolve(
				new Response(JSON.stringify({ ok: true, writable: true }), {
					status: 200,
					headers: { 'Content-Type': 'application/json' }
				})
			);
		}
		if (url.includes('/api/stream')) {
			streamUrls.push(url);
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controllerRef = controller;
					init?.signal?.addEventListener(
						'abort',
						() => {
							if (controllerRef === controller) controllerRef = null;
						},
						{ once: true }
					);
				},
				cancel() {
					controllerRef = null;
				}
			});
			return Promise.resolve(
				new Response(stream, {
					status: 200,
					headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }
				})
			);
		}
		return Promise.resolve(new Response(JSON.stringify({ code: 'unreachable' }), { status: 502 }));
	});

	vi.stubGlobal('fetch', stubFetch);

	const push = (event: StreamEvent): void => {
		controllerRef?.enqueue(encoder.encode(encodeSseEvent(event)));
	};

	return {
		streamUrls,
		emitSnapshot: (bytes: Uint8Array) => {
			seq += 1;
			push({
				type: 'snapshot',
				seq,
				capturedAt: Date.now(),
				data: encodeSnapshotBase64(bytes)
			});
		}
	};
}

function isVisibleElement(el: Element): boolean {
	const style = window.getComputedStyle(el);
	if (style.display === 'none' || style.visibility === 'hidden') return false;
	const rect = el.getBoundingClientRect();
	return rect.width > 0 && rect.height > 0;
}

function isOverflowClipped(value: string): boolean {
	return value === 'hidden' || value === 'clip';
}

function assertNotClippedByOverflowAncestor(el: HTMLElement, label: string, text: string): void {
	const elRect = el.getBoundingClientRect();
	let ancestor = el.parentElement;
	while (ancestor && ancestor !== document.body && ancestor !== document.documentElement) {
		const style = window.getComputedStyle(ancestor);
		const ancRect = ancestor.getBoundingClientRect();
		if (isOverflowClipped(style.overflowX)) {
			expect(
				elRect.left,
				`${label}: left edge of "${text}" clipped by overflow-x:${style.overflowX} ancestor`
			).toBeGreaterThanOrEqual(ancRect.left - 1);
			expect(
				elRect.right,
				`${label}: right edge of "${text}" clipped by overflow-x:${style.overflowX} ancestor`
			).toBeLessThanOrEqual(ancRect.right + 1);
		}
		if (isOverflowClipped(style.overflowY)) {
			expect(
				elRect.top,
				`${label}: top edge of "${text}" clipped by overflow-y:${style.overflowY} ancestor`
			).toBeGreaterThanOrEqual(ancRect.top - 1);
			expect(
				elRect.bottom,
				`${label}: bottom edge of "${text}" clipped by overflow-y:${style.overflowY} ancestor`
			).toBeLessThanOrEqual(ancRect.bottom + 1);
		}
		ancestor = ancestor.parentElement;
	}
}

function assertLegibleElementsUnclipped(container: Element, label: string): void {
	const nodes = Array.from(container.querySelectorAll<HTMLElement>('[data-legible]')).filter(
		isVisibleElement
	);
	expect(
		nodes.length,
		`${label}: expected at least one visible [data-legible] element`
	).toBeGreaterThan(0);
	for (const el of nodes) {
		const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
		expect(el.clientWidth, `${label}: zero clientWidth on "${text}"`).toBeGreaterThan(0);
		expect(el.clientHeight, `${label}: zero clientHeight on "${text}"`).toBeGreaterThan(0);
		const widthDelta = el.scrollWidth - el.clientWidth;
		const heightDelta = el.scrollHeight - el.clientHeight;
		expect(
			widthDelta,
			`${label}: horizontal clip on "${text}" (scrollWidth=${el.scrollWidth}, clientWidth=${el.clientWidth})`
		).toBeLessThanOrEqual(1);
		expect(
			heightDelta,
			`${label}: vertical clip on "${text}" (scrollHeight=${el.scrollHeight}, clientHeight=${el.clientHeight})`
		).toBeLessThanOrEqual(1);
		assertNotClippedByOverflowAncestor(el, label, text);
	}
}

function assertVisibleLeavesUnclippedX(container: Element, label: string): void {
	const elements = Array.from(container.querySelectorAll<HTMLElement>('*'));
	for (const el of elements) {
		if (el.children.length > 0 || !isVisibleElement(el)) continue;
		const text = (el.textContent ?? '').trim();
		if (text.length === 0) continue;
		const delta = el.scrollWidth - el.clientWidth;
		expect(
			delta,
			`${label}: horizontal overflow on Inspector leaf "${text}" (scrollWidth=${el.scrollWidth}, clientWidth=${el.clientWidth})`
		).toBeLessThanOrEqual(1);
	}
}

interface RgbaColor {
	readonly r: number;
	readonly g: number;
	readonly b: number;
	readonly a: number;
}

const MIN_WCAG_AA_CONTRAST = 4.5;

function clamp01(value: number): number {
	if (value <= 0) return 0;
	if (value >= 1) return 1;
	return value;
}

function linearToSrgb(channel: number): number {
	const c = clamp01(channel);
	return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

function srgbToLinear(channel: number): number {
	const c = clamp01(channel);
	return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function parseAlphaToken(raw: string | undefined): number {
	if (!raw) return 1;
	const trimmed = raw.trim();
	if (trimmed.endsWith('%')) return clamp01(Number.parseFloat(trimmed.slice(0, -1)) / 100);
	return clamp01(Number.parseFloat(trimmed));
}

function parsePercentOrUnit(raw: string, percentScale: number): number {
	if (raw === 'none') return 0;
	if (raw.endsWith('%')) return (Number.parseFloat(raw.slice(0, -1)) / 100) * percentScale;
	return Number.parseFloat(raw);
}

function parseHueDegrees(raw: string): number {
	if (raw === 'none') return 0;
	const lower = raw.toLowerCase();
	if (lower.endsWith('deg')) return Number.parseFloat(lower.slice(0, -3));
	if (lower.endsWith('rad')) return (Number.parseFloat(lower.slice(0, -3)) * 180) / Math.PI;
	if (lower.endsWith('turn')) return Number.parseFloat(lower.slice(0, -4)) * 360;
	if (lower.endsWith('grad')) return Number.parseFloat(lower.slice(0, -4)) * 0.9;
	return Number.parseFloat(lower);
}

function oklabToSrgb(lVal: number, aVal: number, bVal: number, alpha: number): RgbaColor {
	const lPrime = lVal + 0.3963377774 * aVal + 0.2158037573 * bVal;
	const mPrime = lVal - 0.1055613458 * aVal - 0.0638541728 * bVal;
	const sPrime = lVal - 0.0894841775 * aVal - 1.291485548 * bVal;
	const l = lPrime * lPrime * lPrime;
	const m = mPrime * mPrime * mPrime;
	const s = sPrime * sPrime * sPrime;
	const rLin = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
	const gLin = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
	const bLin = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
	return { r: linearToSrgb(rLin), g: linearToSrgb(gLin), b: linearToSrgb(bLin), a: alpha };
}

function parseRgbArgs(rawBody: string): RgbaColor | null {
	const [rgbPart, alphaPart] = rawBody.split('/');
	const parts = rgbPart.replace(/,/g, ' ').trim().split(/\s+/).filter(Boolean);
	if (parts.length < 3) return null;
	const channel = (token: string): number =>
		token.endsWith('%')
			? clamp01(Number.parseFloat(token.slice(0, -1)) / 100)
			: clamp01(Number.parseFloat(token) / 255);
	const alpha = alphaPart !== undefined ? parseAlphaToken(alphaPart) : parseAlphaToken(parts[3]);
	return { r: channel(parts[0]), g: channel(parts[1]), b: channel(parts[2]), a: alpha };
}

function parseSrgbColorFn(rawBody: string): RgbaColor | null {
	const [colorPart, alphaPart] = rawBody.split('/');
	const parts = colorPart.trim().split(/\s+/).filter(Boolean);
	if (parts.length < 4 || parts[0].toLowerCase() !== 'srgb') return null;
	return {
		r: clamp01(parsePercentOrUnit(parts[1], 1)),
		g: clamp01(parsePercentOrUnit(parts[2], 1)),
		b: clamp01(parsePercentOrUnit(parts[3], 1)),
		a: parseAlphaToken(alphaPart)
	};
}

function parseOklabArgs(rawBody: string): RgbaColor | null {
	const [labPart, alphaPart] = rawBody.split('/');
	const parts = labPart.trim().split(/\s+/).filter(Boolean);
	if (parts.length < 3) return null;
	return oklabToSrgb(
		parsePercentOrUnit(parts[0], 1),
		parsePercentOrUnit(parts[1], 0.4),
		parsePercentOrUnit(parts[2], 0.4),
		parseAlphaToken(alphaPart)
	);
}

function parseOklchArgs(rawBody: string): RgbaColor | null {
	const [lchPart, alphaPart] = rawBody.split('/');
	const parts = lchPart.trim().split(/\s+/).filter(Boolean);
	if (parts.length < 3) return null;
	const l = parsePercentOrUnit(parts[0], 1);
	const c = parsePercentOrUnit(parts[1], 0.4);
	const rad = (parseHueDegrees(parts[2]) * Math.PI) / 180;
	return oklabToSrgb(l, c * Math.cos(rad), c * Math.sin(rad), parseAlphaToken(alphaPart));
}

function parseCssColorViaCanvas(cssColor: string): RgbaColor {
	const canvas = document.createElement('canvas');
	canvas.width = 1;
	canvas.height = 1;
	const ctx = canvas.getContext('2d');
	if (!ctx) return { r: 0, g: 0, b: 0, a: 0 };
	ctx.clearRect(0, 0, 1, 1);
	ctx.fillStyle = cssColor;
	ctx.fillRect(0, 0, 1, 1);
	const data = ctx.getImageData(0, 0, 1, 1).data;
	return { r: data[0] / 255, g: data[1] / 255, b: data[2] / 255, a: data[3] / 255 };
}

function parseCssColor(raw: string): RgbaColor {
	const trimmed = raw.trim();
	if (trimmed === '' || trimmed === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
	const fnMatch = /^([a-z]+)\((.+)\)$/i.exec(trimmed);
	if (!fnMatch) return parseCssColorViaCanvas(trimmed);
	const fnName = fnMatch[1].toLowerCase();
	const body = fnMatch[2];
	if (fnName === 'rgb' || fnName === 'rgba') {
		return parseRgbArgs(body) ?? parseCssColorViaCanvas(trimmed);
	}
	if (fnName === 'oklab') return parseOklabArgs(body) ?? parseCssColorViaCanvas(trimmed);
	if (fnName === 'oklch') return parseOklchArgs(body) ?? parseCssColorViaCanvas(trimmed);
	if (fnName === 'color') return parseSrgbColorFn(body) ?? parseCssColorViaCanvas(trimmed);
	return parseCssColorViaCanvas(trimmed);
}

function compositeOverOpaque(src: RgbaColor, dst: RgbaColor): RgbaColor {
	const a = src.a;
	if (a <= 0) return dst;
	if (a >= 1) return { r: src.r, g: src.g, b: src.b, a: 1 };
	return {
		r: src.r * a + dst.r * (1 - a),
		g: src.g * a + dst.g * (1 - a),
		b: src.b * a + dst.b * (1 - a),
		a: 1
	};
}

function resolveEffectiveBackground(el: Element): {
	readonly color: RgbaColor;
	readonly chain: string;
} {
	const layers: RgbaColor[] = [];
	const labels: string[] = [];
	let current: Element | null = el;
	while (current) {
		const bgRaw = window.getComputedStyle(current).backgroundColor;
		const parsed = parseCssColor(bgRaw);
		if (parsed.a > 0) {
			layers.push(parsed);
			labels.push(bgRaw);
		}
		if (parsed.a >= 1) break;
		current = current.parentElement;
	}
	let composite: RgbaColor = { r: 1, g: 1, b: 1, a: 1 };
	for (let index = layers.length - 1; index >= 0; index -= 1) {
		composite = compositeOverOpaque(layers[index], composite);
	}
	return { color: composite, chain: labels.reverse().join(' -> ') };
}

function resolveEffectiveOpacity(el: Element): number {
	let opacity = 1;
	let current: Element | null = el;
	while (current) {
		const raw = Number.parseFloat(window.getComputedStyle(current).opacity);
		if (Number.isFinite(raw)) opacity *= clamp01(raw);
		current = current.parentElement;
	}
	return opacity;
}

function wcagContrastRatio(fg: RgbaColor, bg: RgbaColor): number {
	const lum = (c: RgbaColor): number =>
		0.2126 * srgbToLinear(c.r) + 0.7152 * srgbToLinear(c.g) + 0.0722 * srgbToLinear(c.b);
	const l1 = lum(fg);
	const l2 = lum(bg);
	return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function hasDirectNonEmptyText(el: Element): boolean {
	for (const node of el.childNodes) {
		if (node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').trim().length > 0) {
			return true;
		}
	}
	return false;
}

function directTextSummary(el: Element): string {
	if (el instanceof HTMLInputElement) return el.value.trim();
	const parts: string[] = [];
	for (const node of el.childNodes) {
		if (node.nodeType !== Node.TEXT_NODE) continue;
		const text = (node.textContent ?? '').trim();
		if (text.length > 0) parts.push(text);
	}
	return parts.join(' ');
}

function isDisabledElement(el: Element): boolean {
	return el.closest(':disabled, [aria-disabled="true"]') !== null;
}

function isTextLeafCandidate(el: Element): boolean {
	if (!isVisibleElement(el) || isDisabledElement(el)) return false;
	if (el instanceof HTMLInputElement) return el.value.trim().length > 0;
	return hasDirectNonEmptyText(el);
}

function assertContainerWcagContrast(container: Element, label: string): number {
	const candidates = [container, ...Array.from(container.querySelectorAll('*'))].filter(
		isTextLeafCandidate
	);
	expect(
		candidates.length,
		`${label}: expected at least one visible non-disabled text leaf`
	).toBeGreaterThan(0);

	for (const el of candidates) {
		const style = window.getComputedStyle(el);
		const rawFg = parseCssColor(style.color);
		const effectiveOpacity = resolveEffectiveOpacity(el);
		const fgWithOpacity: RgbaColor = { ...rawFg, a: rawFg.a * effectiveOpacity };
		const bg = resolveEffectiveBackground(el);
		const resolvedFg = compositeOverOpaque(fgWithOpacity, bg.color);
		const ratio = wcagContrastRatio(resolvedFg, bg.color);
		const text = directTextSummary(el);
		expect(
			ratio,
			`${label}: contrast ${ratio.toFixed(2)}:1 < ${MIN_WCAG_AA_CONTRAST}:1 on <${el.tagName.toLowerCase()}> "${text}" (color=${style.color}, opacity=${effectiveOpacity.toFixed(2)}, bg=[${bg.chain}])`
		).toBeGreaterThanOrEqual(MIN_WCAG_AA_CONTRAST);
	}
	return candidates.length;
}

function assertBand1Unclipped(fieldRow: Element, label: string): void {
	const band1 = fieldRow.firstElementChild as HTMLElement | null;
	expect(band1, `${label}: missing Band 1 container`).not.toBeNull();
	if (!band1) return;
	expect(
		band1.scrollWidth,
		`${label}: Band 1 horizontal overflow (scrollWidth=${band1.scrollWidth}, clientWidth=${band1.clientWidth})`
	).toBeLessThanOrEqual(band1.clientWidth + 1);
	const leaves = Array.from(band1.querySelectorAll<HTMLElement>('*')).filter(
		(el) =>
			el.children.length === 0 && isVisibleElement(el) && (el.textContent ?? '').trim().length > 0
	);
	expect(leaves.length, `${label}: expected visible Band 1 leaves`).toBeGreaterThan(0);
	for (const el of leaves) {
		const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
		expect(
			el.scrollWidth - el.clientWidth,
			`${label}: Band 1 horizontal clip on "${text}" (scrollWidth=${el.scrollWidth}, clientWidth=${el.clientWidth})`
		).toBeLessThanOrEqual(1);
		expect(
			el.scrollHeight - el.clientHeight,
			`${label}: Band 1 vertical clip on "${text}" (scrollHeight=${el.scrollHeight}, clientHeight=${el.clientHeight})`
		).toBeLessThanOrEqual(1);
		assertNotClippedByOverflowAncestor(el, label, text);
	}
}

function assertGridGeometry(viewport: { readonly width: number; readonly height: number }): void {
	const label = `${viewport.width}x${viewport.height}`;
	const grid = document.querySelector<HTMLElement>('[data-testid="register-grid"]');
	expect(grid, `${label}: missing register-grid`).not.toBeNull();
	if (!grid) return;

	if (viewport.width >= 1280) {
		expect(
			grid.scrollWidth,
			`${label}: grid horizontal overflow (scrollWidth=${grid.scrollWidth}, clientWidth=${grid.clientWidth})`
		).toBeLessThanOrEqual(grid.clientWidth + 1);
	}

	if (viewport.width === 1366 || viewport.width === 1440) {
		const cells = grid.querySelectorAll<HTMLElement>('[data-register-address]');
		expect(cells).toHaveLength(256);
		for (const cell of cells) {
			const rect = cell.getBoundingClientRect();
			const addr = cell.getAttribute('data-register-address') ?? '?';
			expect(
				rect.bottom,
				`${label}: cell-${addr} bottom (${rect.bottom.toFixed(1)}) exceeds viewport height (${window.innerHeight})`
			).toBeLessThanOrEqual(window.innerHeight);
		}
	}
}

async function selectCell(address: number): Promise<void> {
	const cell = document.querySelector<HTMLButtonElement>(`[data-register-address="${address}"]`);
	expect(cell, `Missing cell ${address}`).not.toBeNull();
	cell?.click();
	await waitTwoFrames();
}

beforeEach(() => {
	window.localStorage.clear();
	window.history.replaceState(null, '', window.location.pathname);
});

afterEach(() => {
	document.documentElement.classList.remove('dark');
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	window.localStorage.clear();
	window.history.replaceState(null, '', window.location.pathname);
});

describe('legibility & zero-truncation contract', () => {
	it('renders real-user and stress names without clipping across all target viewports', async () => {
		const api = installFakeApi();
		const screen = render(Page);
		await document.fonts.ready;

		const inspector = page.getByTestId('register-inspector').element();
		await userEvent.fill(page.getByLabelText('Host'), '10.0.0.5');
		await page.getByRole('button', { name: 'Connect' }).click();
		await expect.poll(() => api.streamUrls.length).toBe(1);

		const snapBaseline = buildBytes({
			0x01: 0x23, // PREF_FPS=FPS_59_94 (2), PREF_VID_FMT=FMT_1920X1080P (3)
			0x03: 0x01, // OP_MODE=EXTENDED_DIAGNOSTIC_LOOPBACK_CALIBRATION_MODE (1), READY=0
			0x05: 0xff // HW_CNT=0xFF (worst-case RO Band 1 diff baseline)
		});
		api.emitSnapshot(snapBaseline);
		await expect
			.poll(() => document.querySelector('[data-register-address="1"]')?.textContent?.trim())
			.toBe('23');

		// 1. Without RDL across all 5 viewports
		for (const viewport of VIEWPORTS) {
			await page.viewport(viewport.width, viewport.height);
			await waitTwoFrames();
			const vpLabel = `${viewport.width}x${viewport.height}`;
			expect(document.querySelector('[data-testid="inspector-fields"]')).toBeNull();
			expect(document.querySelector('[data-testid="inspector-info-trigger"]')).toBeNull();
			expect(
				inspector.textContent ?? '',
				`${vpLabel}: unexpected "--" in RDL-less inspector`
			).not.toContain('--');
			assertVisibleLeavesUnclippedX(inspector, `${vpLabel}/no-rdl`);
			assertGridGeometry(viewport);
		}

		// 2. Upload 42-char RDL file with real-user & stress strings
		const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
		expect(fileInput).not.toBeNull();
		await userEvent.upload(
			fileInput as HTMLInputElement,
			new File([LEGIBILITY_RDL_SOURCE], RDL_FILE_NAME, { type: 'text/plain' })
		);
		await expect
			.element(page.getByRole('button', { name: `Replace RDL ${RDL_FILE_NAME}` }))
			.toBeVisible();
		const rdlPrimaryBtn = document.querySelector<HTMLButtonElement>(
			'[data-testid="rdl-control"] button'
		);
		expect(rdlPrimaryBtn?.getAttribute('title')).toBe(RDL_FILE_NAME);

		const snapChanged = buildBytes({
			0x01: 0x15, // PREF_FPS=FPS_29_97 (1), PREF_VID_FMT=FMT_3840X2160P (5)
			0x03: 0x80, // OP_MODE=NORMAL_OPERATION_STANDARD_CLOCK_MODE (0), READY=1
			0x05: 0x00 // HW_CNT=0xFF->0x00 (worst-case RO Band 1 diff)
		});

		// 3. With RDL loaded across all 5 viewports (unchanged + changed + Info popover)
		for (const viewport of VIEWPORTS) {
			await page.viewport(viewport.width, viewport.height);
			await waitTwoFrames();
			const vpLabel = `${viewport.width}x${viewport.height}`;

			api.emitSnapshot(snapBaseline);
			await waitTwoFrames();
			await page.getByTestId('baseline-reset').click();
			await waitTwoFrames();

			// Real user register VIDEO_FMT_CFG: unchanged
			await selectCell(0x01);
			await expect
				.element(page.getByTestId('inspector-fields'))
				.toHaveTextContent('Preferred Video Format');
			await expect
				.element(page.getByTestId('inspector-fields'))
				.toHaveTextContent('FMT_1920X1080P');
			await expect.element(page.getByTestId('inspector-fields')).toHaveTextContent('FPS_59_94');
			assertLegibleElementsUnclipped(inspector, `${vpLabel}/VIDEO_FMT_CFG/unchanged`);

			// Stress register LONG_ENUM_REG: unchanged
			await selectCell(0x03);
			await expect
				.element(page.getByTestId('register-inspector'))
				.toHaveTextContent('Long Enum Configuration Register With Extended Display Title');
			await expect
				.element(page.getByTestId('inspector-fields'))
				.toHaveTextContent('EXTENDED_DIAGNOSTIC_LOOPBACK_CALIBRATION_MODE');
			assertLegibleElementsUnclipped(inspector, `${vpLabel}/LONG_ENUM_REG/unchanged`);

			// Changed against baseline for both registers
			api.emitSnapshot(snapChanged);
			await expect
				.poll(() =>
					document.querySelector('[data-field-name="OP_MODE"]')?.getAttribute('data-field-changed')
				)
				.toBe('true');
			await waitTwoFrames();
			assertLegibleElementsUnclipped(inspector, `${vpLabel}/LONG_ENUM_REG/changed`);

			await selectCell(0x01);
			await expect
				.poll(() =>
					document
						.querySelector('[data-field-name="PREF_VID_FMT"]')
						?.getAttribute('data-field-changed')
				)
				.toBe('true');
			await waitTwoFrames();
			assertLegibleElementsUnclipped(inspector, `${vpLabel}/VIDEO_FMT_CFG/changed`);

			// Worst-case RO pill + 0xFF->0x00 hex diff inside Band 1
			await selectCell(0x05);
			await expect
				.poll(() =>
					document.querySelector('[data-field-name="HW_CNT"]')?.getAttribute('data-field-changed')
				)
				.toBe('true');
			await waitTwoFrames();
			const hwCntRow = document.querySelector('[data-field-name="HW_CNT"]');
			expect(hwCntRow, `${vpLabel}: missing HW_CNT row`).not.toBeNull();
			expect(hwCntRow?.textContent).toContain('RO');
			expect(hwCntRow?.textContent).toContain('0xFF→0x00');
			assertLegibleElementsUnclipped(inspector, `${vpLabel}/RO_COUNTER/changed`);
			if (hwCntRow) {
				assertBand1Unclipped(hwCntRow, `${vpLabel}/RO_COUNTER/band1`);
			}

			// Info popover on LONG_ENUM_REG with 45-char enum members
			await selectCell(0x03);
			await page.getByTestId('inspector-info-trigger').click();
			const popover = page.getByTestId('inspector-info-popover');
			await expect.element(popover).toBeVisible();
			await waitTwoFrames();
			await expect
				.element(popover)
				.toHaveTextContent('EXTENDED_DIAGNOSTIC_LOOPBACK_CALIBRATION_MODE');
			assertLegibleElementsUnclipped(popover.element(), `${vpLabel}/LONG_ENUM_REG/info-popover`);

			await userEvent.keyboard('{Escape}');
			await waitTwoFrames();
			assertGridGeometry(viewport);
		}

		screen.unmount();
	}, 45_000);

	it('enforces WCAG AA >= 4.5:1 contrast in .dark theme on draft-diff, inspector-diff, inspector-fields, and grid-tooltip', async () => {
		document.documentElement.classList.add('dark');
		await page.viewport(1440, 900);
		const api = installFakeApi();
		const screen = render(Page);
		await document.fonts.ready;

		const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
		expect(fileInput).not.toBeNull();
		await userEvent.upload(
			fileInput as HTMLInputElement,
			new File([LEGIBILITY_RDL_SOURCE], RDL_FILE_NAME, { type: 'text/plain' })
		);
		await expect
			.element(page.getByRole('button', { name: `Replace RDL ${RDL_FILE_NAME}` }))
			.toBeVisible();

		await userEvent.fill(page.getByLabelText('Host'), '10.0.0.5');
		await page.getByRole('button', { name: 'Connect' }).click();
		await expect.poll(() => api.streamUrls.length).toBe(1);

		const snapBaseline = buildBytes({
			0x04: 0x22, // LOCK_STAT=0, DIAG_STATE=1, OUT_FMT=1, EN=0
			0x05: 0xff // HW_CNT=0xFF
		});
		api.emitSnapshot(snapBaseline);
		await expect
			.poll(() => document.querySelector('[data-register-address="5"]')?.textContent?.trim())
			.toBe('FF');

		const snapChanged = buildBytes({
			0x04: 0xca, // LOCK_STAT=1, DIAG_STATE=2, OUT_FMT=5, EN=0
			0x05: 0x00 // HW_CNT=0x00 (0xFF->0x00)
		});
		api.emitSnapshot(snapChanged);
		await expect
			.poll(() => document.querySelector('[data-register-address="5"]')?.textContent?.trim())
			.toBe('00');

		// 1. Read-only 8-bit hex diff register (RO pill + 0xFF->0x00 + inspector-diff)
		await selectCell(0x05);
		await expect.element(page.getByTestId('inspector-diff')).toHaveTextContent('0xFF → 0x00');
		await waitTwoFrames();
		assertContainerWcagContrast(
			page.getByTestId('inspector-diff').element(),
			'.dark/RO_COUNTER/inspector-diff'
		);
		assertContainerWcagContrast(
			page.getByTestId('inspector-fields').element(),
			'.dark/RO_COUNTER/inspector-fields'
		);

		// 2. Mixed writable & sw=r register (hex + enum diffs + RO badges + inspector-diff)
		await selectCell(0x04);
		await expect.element(page.getByTestId('inspector-diff')).toHaveTextContent('0x22 → 0xCA');
		await expect
			.poll(() =>
				document.querySelector('[data-field-name="DIAG_STATE"]')?.getAttribute('data-field-changed')
			)
			.toBe('true');
		await waitTwoFrames();
		assertContainerWcagContrast(
			page.getByTestId('inspector-diff').element(),
			'.dark/MIXED_ACCESS/inspector-diff'
		);
		assertContainerWcagContrast(
			page.getByTestId('inspector-fields').element(),
			'.dark/MIXED_ACCESS/inspector-fields'
		);

		// 3. Hover changed cell -> grid-tooltip contrast
		const cell4 = document.querySelector<HTMLElement>('[data-register-address="4"]');
		const headerEl = document.querySelector<HTMLElement>('header');
		expect(cell4).not.toBeNull();
		expect(headerEl).not.toBeNull();
		await userEvent.hover(page.elementLocator(cell4 as HTMLElement));
		await expect.element(page.getByTestId('grid-tooltip')).toBeVisible();
		await waitTwoFrames();
		assertContainerWcagContrast(
			page.getByTestId('grid-tooltip').element(),
			'.dark/MIXED_ACCESS/grid-tooltip'
		);
		await userEvent.hover(page.elementLocator(headerEl as HTMLElement));
		await expect.poll(() => document.querySelector('[data-testid="grid-tooltip"]')).toBeNull();

		// 4. Stage draft edit on writable bit 0 -> draft-diff contrast
		const bit0 = document.querySelector<HTMLButtonElement>('[data-bit="0"]');
		expect(bit0).not.toBeNull();
		bit0?.click();
		await expect.element(page.getByTestId('draft-diff')).toHaveTextContent('0xCA → 0xCB');
		await waitTwoFrames();
		assertContainerWcagContrast(
			page.getByTestId('draft-diff').element(),
			'.dark/MIXED_ACCESS/draft-diff'
		);
		assertContainerWcagContrast(
			page.getByTestId('inspector-fields').element(),
			'.dark/MIXED_ACCESS/inspector-fields-dirty'
		);

		screen.unmount();
	}, 20_000);
});
