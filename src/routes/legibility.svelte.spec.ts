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
			0x03: 0x01 // OP_MODE=EXTENDED_DIAGNOSTIC_LOOPBACK_CALIBRATION_MODE (1), READY=0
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
			0x03: 0x80 // OP_MODE=NORMAL_OPERATION_STANDARD_CLOCK_MODE (0), READY=1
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
	}, 30_000);
});
