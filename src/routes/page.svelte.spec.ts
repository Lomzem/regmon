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

function buildSnapshotBytes(base: number): Uint8Array {
	const bytes = new Uint8Array(256);
	for (let index = 0; index < 256; index += 1) {
		bytes[index] = (base + index) & 0xff;
	}
	return bytes;
}

function buildHexDump(bytes: Uint8Array): string {
	return Array.from({ length: 16 }, (_, row) => {
		const offset = row * 16;
		const line = Array.from({ length: 16 }, (_, col) =>
			bytes[offset + col].toString(16).padStart(2, '0')
		).join(' ');
		return `${offset.toString(16).padStart(2, '0')}: ${line}\n`;
	}).join('');
}

interface RecordedWrite {
	readonly address: number;
	readonly value: number;
}

interface FakeApiController {
	readonly streamUrls: string[];
	readonly snapshotUrls: string[];
	readonly writes: RecordedWrite[];
	readonly setSnapshotBytes: (bytes: Uint8Array) => void;
	readonly setNextWriteReported: (reported: number | null) => void;
	readonly emitSnapshot: (base: number, includeRaw?: boolean) => void;
	readonly emitSnapshotBytes: (bytes: Uint8Array, includeRaw?: boolean) => void;
	readonly emitError: (code: 'incomplete' | 'unreachable', detail?: string) => void;
	readonly closeStream: () => void;
}

function parseWritePayload(init?: RequestInit): RecordedWrite {
	const raw = typeof init?.body === 'string' ? init.body : '{}';
	const parsed = JSON.parse(raw) as { readonly address?: number; readonly value?: number };
	return { address: parsed.address ?? 0, value: parsed.value ?? 0 };
}

function installFakeDeviceApi(options?: { readonly writable?: boolean }): FakeApiController {
	const writable = options?.writable ?? true;
	const encoder = new TextEncoder();
	const streamUrls: string[] = [];
	const snapshotUrls: string[] = [];
	const writes: RecordedWrite[] = [];
	let activeController: ReadableStreamDefaultController<Uint8Array> | null = null;
	let snapshotBytes = buildSnapshotBytes(0x10);
	let nextWriteReported: number | null = null;
	let seq = 0;

	const stubFetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
		if (url.includes('/api/health')) {
			return Promise.resolve(
				new Response(JSON.stringify({ ok: true, writable }), {
					status: 200,
					headers: { 'Content-Type': 'application/json' }
				})
			);
		}
		if (url.includes('/api/write')) {
			const req = parseWritePayload(init);
			writes.push(req);
			if (!writable) {
				return Promise.resolve(
					new Response(JSON.stringify({ code: 'read-only' }), { status: 403 })
				);
			}
			const reported = nextWriteReported ?? req.value;
			nextWriteReported = null;
			seq += 1;
			return Promise.resolve(
				new Response(
					JSON.stringify({
						address: req.address,
						requested: req.value,
						reported,
						seq,
						at: Date.now(),
						raw: `Register 0x${req.address.toString(16)} = 0x${reported.toString(16).padStart(2, '0')}`
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } }
				)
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
		return Promise.resolve(new Response(JSON.stringify({ code: 'unreachable' }), { status: 502 }));
	});

	vi.stubGlobal('fetch', stubFetch);

	const push = (event: StreamEvent): void => {
		activeController?.enqueue(encoder.encode(encodeSseEvent(event)));
	};

	const emitBytes = (bytes: Uint8Array, includeRaw = false): void => {
		seq += 1;
		push({
			type: 'snapshot',
			seq,
			capturedAt: Date.now(),
			data: encodeSnapshotBase64(bytes),
			...(includeRaw ? { raw: buildHexDump(bytes) } : {})
		});
	};

	return {
		streamUrls,
		snapshotUrls,
		writes,
		setSnapshotBytes: (bytes: Uint8Array) => {
			snapshotBytes = bytes.slice();
		},
		setNextWriteReported: (reported: number | null) => {
			nextWriteReported = reported;
		},
		emitSnapshot: (base: number, includeRaw = false) => {
			emitBytes(buildSnapshotBytes(base), includeRaw);
		},
		emitSnapshotBytes: emitBytes,
		emitError: (code: 'incomplete' | 'unreachable', detail?: string) => {
			push({
				type: 'error',
				code,
				...(detail ? { detail } : {})
			});
		},
		closeStream: () => {
			activeController?.close();
			activeController = null;
		}
	};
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

describe('Regmon page', () => {
	it('configures Settings dialog, supports disconnected Refresh, and streams live SSE without Pause', async () => {
		const fakeApi = installFakeDeviceApi();
		render(Page);

		expect(document.querySelector('[data-testid="session-pause"]')).toBeNull();
		expect(document.querySelector('button[aria-label="Pause"]')).toBeNull();

		await userEvent.fill(page.getByLabelText('Host'), '10.0.0.9');
		await userEvent.fill(page.getByLabelText('Slot'), '6');

		// Open Settings dialog: Transport (if serial), Port, Interval, no Save button
		await page.getByTestId('settings-toggle').click();
		const dialog = page.getByTestId('settings-dialog');
		await expect.element(dialog).toBeVisible();
		expect(dialog.element().textContent).not.toContain('Save');

		const transportGroup = dialog.element().querySelector('[aria-label="Transport"]');
		if ('serial' in navigator && navigator.serial) {
			expect(transportGroup).not.toBeNull();
			const buttons = Array.from(transportGroup?.querySelectorAll('button') ?? []).map((btn) => ({
				label: btn.textContent?.trim(),
				pressed: btn.getAttribute('aria-pressed')
			}));
			expect(buttons).toEqual([
				{ label: 'Network', pressed: 'true' },
				{ label: 'Serial', pressed: 'false' }
			]);
		} else {
			expect(transportGroup).toBeNull();
		}

		await userEvent.fill(page.getByLabelText('Port', { exact: true }), '5259');
		await page.getByRole('button', { name: '100ms' }).click();
		await expect.element(page.getByTestId('settings-dot')).toBeVisible();
		await userEvent.keyboard('{Escape}');

		// Disconnected single-shot Refresh triggers /api/snapshot?fresh=1
		fakeApi.setSnapshotBytes(buildSnapshotBytes(0x40));
		await page.getByTestId('session-refresh').click();
		await expect.poll(() => fakeApi.snapshotUrls.length).toBe(1);
		expect(fakeApi.snapshotUrls[0]).toContain('port=5259');
		expect(fakeApi.snapshotUrls[0]).toContain('fresh=1');
		await expect
			.poll(() => document.querySelector('[data-register-address="0"]')?.textContent?.trim())
			.toBe('40');

		// Connect opens SSE stream & updates URL + localStorage
		await page.getByRole('button', { name: 'Connect' }).click();
		await expect.poll(() => fakeApi.streamUrls.length).toBe(1);
		expect(fakeApi.streamUrls[0]).toContain('host=10.0.0.9');
		expect(fakeApi.streamUrls[0]).toContain('port=5259');
		expect(fakeApi.streamUrls[0]).toContain('slot=6');
		expect(fakeApi.streamUrls[0]).toContain('interval=100');
		expect(window.location.search).toBe('?host=10.0.0.9&port=5259&slot=6');
		expect(window.localStorage.getItem('regmon.settings.v3')).toContain('10.0.0.9');

		fakeApi.emitSnapshot(0x2e);
		await expect
			.poll(() => document.querySelector('[data-register-address="0"]')?.textContent?.trim())
			.toBe('2E');

		await expect.element(page.getByTestId('inspector-hex-input')).toHaveValue('0x2E');
		await expect.element(page.getByTestId('inspector-dec-input')).toHaveValue('46');
		await expect.element(page.getByTestId('inspector-bin-input')).toHaveValue('0010 1110');
		await expect.element(page.getByTestId('session-status')).toHaveTextContent('');

		fakeApi.emitError('incomplete', '10/16');
		await expect.element(page.getByTestId('session-status')).toHaveTextContent('Incomplete 10/16');
		await expect.element(page.getByRole('button', { name: 'Retry' })).toBeEnabled();

		fakeApi.closeStream();
		await expect.element(page.getByRole('button', { name: 'Retry' })).toBeVisible();
		await expect.element(page.getByTestId('session-status')).toHaveTextContent('Disconnected');
	});

	it('honors ?addr= deep link, hides RDL chrome when absent, shows hover tooltip/crosshair, and resets Baseline', async () => {
		window.history.replaceState(null, '', `${window.location.pathname}?addr=0x2A`);
		const fakeApi = installFakeDeviceApi();
		render(Page);

		const inspector = page.getByTestId('register-inspector');
		await expect.element(inspector).toHaveTextContent('0x2A');
		expect(document.querySelector('[data-testid="inspector-fields"]')).toBeNull();
		expect(document.querySelector('[data-testid="inspector-info-trigger"]')).toBeNull();
		expect(
			page.getByRole('combobox', { name: 'Find register' }).element().getAttribute('placeholder')
		).toBe('0x2A');

		const grid = page.getByTestId('register-grid').element();
		const cells = grid.querySelectorAll<HTMLButtonElement>('[data-register-address]');
		expect(cells).toHaveLength(256);
		expect(Array.from(cells).filter((cell) => cell.tabIndex === 0)).toHaveLength(1);
		expect(cells[0x2a].tabIndex).toBe(0);

		cells[0x2a].focus();
		await userEvent.keyboard('{ArrowRight}');
		expect(document.activeElement).toBe(cells[0x2b]);
		expect(new URLSearchParams(window.location.search).get('addr')).toBe('0x2B');

		await userEvent.keyboard('p');
		await expect.element(page.getByRole('tab', { name: 'Watch (1)' })).toBeVisible();

		// Connect and emit two snapshots to verify Baseline diff + reset + RDL-less tooltip
		await userEvent.fill(page.getByLabelText('Host'), '10.0.0.5');
		await page.getByRole('button', { name: 'Connect' }).click();
		await expect.poll(() => fakeApi.streamUrls.length).toBe(1);

		const snap1 = buildSnapshotBytes(0x10);
		fakeApi.emitSnapshotBytes(snap1);
		await expect
			.poll(() => document.querySelector('[data-register-address="43"]')?.textContent?.trim())
			.toBe('3B');
		expect(inspector.element().textContent).not.toContain('--');

		const snap2 = snap1.slice();
		snap2[0x2b] = 0x77;
		fakeApi.emitSnapshotBytes(snap2);
		await expect.element(page.getByTestId('inspector-diff')).toHaveTextContent('0x3B → 0x77');
		await expect.element(page.getByTestId('baseline-reset')).toHaveTextContent(/Δ 1 ·/);

		// Hover a different cell (0x15) -> crosshair updates & tooltip displays address, value, diff
		const headerEl = document.querySelector<HTMLElement>('header');
		expect(headerEl).not.toBeNull();
		await userEvent.hover(page.elementLocator(cells[0x15]));
		await expect
			.poll(() => grid.querySelector('[data-grid-row="1"]')?.hasAttribute('data-highlighted'))
			.toBe(true);
		await expect
			.poll(() => grid.querySelector('[data-grid-col="5"]')?.hasAttribute('data-highlighted'))
			.toBe(true);
		expect(grid.querySelectorAll('[data-highlighted]')).toHaveLength(2);
		await expect.element(page.getByTestId('grid-tooltip')).toBeVisible();
		await expect.element(page.getByTestId('grid-tooltip')).toHaveTextContent('0x15');

		await userEvent.hover(page.elementLocator(cells[0x2b]));
		await expect.element(page.getByTestId('grid-tooltip')).toHaveTextContent('0x2B');
		await expect.element(page.getByTestId('grid-tooltip')).toHaveTextContent('0x3B → 0x77');

		await userEvent.hover(page.elementLocator(headerEl as HTMLElement));
		await expect.poll(() => document.querySelector('[data-testid="grid-tooltip"]')).toBeNull();

		// Reset baseline clears diff badge
		await page.getByTestId('baseline-reset').click();
		await expect.poll(() => document.querySelector('[data-testid="inspector-diff"]')).toBeNull();
		await expect.element(page.getByTestId('baseline-reset')).toHaveTextContent(/Δ 0 ·/);
	});

	it('renders Info popover, multi-field Baseline diffs, ignores malformed RDL, and searches by field/enum', async () => {
		const fakeApi = installFakeDeviceApi();
		render(Page);

		const rdlFile = new File(
			[
				`addrmap board {
					enum mode_e {
						OFF = 2'd0;
						ACTIVE = 2'd1;
						BYPASS = 2'd2;
					};
					reg {
						name = "System Control";
						desc = "Primary control register.";
						field { name = "Gain"; } GAIN[7:4];
						field { name = "Mode"; encode = mode_e; } MODE[3:2];
						field { name = "Enable"; } ENABLE[0:0];
					} SYS_CTRL @ 0x00;
					reg {
						name = "Status Flags";
						field { name = "Ready Signal"; } RDY[0:0];
					} STATUS @ 0x05;
				};`
			],
			'diff.rdl',
			{ type: 'text/plain' }
		);

		const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
		expect(fileInput).not.toBeNull();
		await userEvent.upload(fileInput as HTMLInputElement, rdlFile);
		await expect.element(page.getByRole('button', { name: 'Replace RDL diff.rdl' })).toBeVisible();

		// Info popover replaces <details>
		const inspector = page.getByTestId('register-inspector');
		expect(inspector.element().querySelector('details')).toBeNull();
		await page.getByTestId('inspector-info-trigger').click();
		const popover = page.getByTestId('inspector-info-popover');
		await expect.element(popover).toBeVisible();
		await expect.element(popover).toHaveTextContent('Primary control register.');
		await expect.element(popover).toHaveTextContent('BYPASS');
		await userEvent.keyboard('{Escape}');

		// Malformed RDL ignored without diagnostics
		await userEvent.upload(
			fileInput as HTMLInputElement,
			new File(['addrmap broken { reg { field {} A[0]; } R @ 0x00;'], 'bad.rdl', {
				type: 'text/plain'
			})
		);
		await expect.element(page.getByRole('button', { name: 'Replace RDL diff.rdl' })).toBeVisible();
		expect(document.body.textContent).not.toContain('parse error');
		expect(document.body.textContent).not.toContain('warning');

		// Connect and verify multi-field Baseline diffs persist earlier field changes until Baseline reset
		await userEvent.fill(page.getByLabelText('Host'), '10.0.0.9');
		await page.getByRole('button', { name: 'Connect' }).click();
		await expect.poll(() => fakeApi.streamUrls.length).toBe(1);

		const fieldsTable = page.getByTestId('inspector-fields');
		const fieldRow = (name: string): HTMLElement => {
			const row = fieldsTable.element().querySelector<HTMLElement>(`[data-field-name="${name}"]`);
			expect(row, `Missing field row ${name}`).not.toBeNull();
			return row as HTMLElement;
		};

		const snap1 = new Uint8Array(256);
		snap1[0] = 0b0010_0100; // GAIN=0x2, MODE=ACTIVE (1), ENABLE=0
		fakeApi.emitSnapshotBytes(snap1);
		await expect.poll(() => fieldRow('MODE').textContent).toContain('ACTIVE');
		expect(fieldRow('MODE').getAttribute('data-field-changed')).toBe('false');

		const snap2 = new Uint8Array(256);
		snap2[0] = 0b0010_1001; // GAIN=0x2, MODE=BYPASS (2), ENABLE=1
		fakeApi.emitSnapshotBytes(snap2);
		await expect.poll(() => fieldRow('MODE').getAttribute('data-field-changed')).toBe('true');
		expect(fieldRow('MODE').textContent).toContain('ACTIVE →');
		expect(fieldRow('MODE').textContent).toContain('BYPASS');
		expect(fieldRow('ENABLE').getAttribute('data-field-changed')).toBe('true');
		expect(fieldRow('GAIN').getAttribute('data-field-changed')).toBe('false');

		// Subsequent poll changes GAIN while MODE stays BYPASS -> MODE stays changed vs Baseline!
		const snap3 = new Uint8Array(256);
		snap3[0] = 0b0101_1001; // GAIN=0x5, MODE=BYPASS (2), ENABLE=1
		fakeApi.emitSnapshotBytes(snap3);
		await expect.poll(() => fieldRow('GAIN').getAttribute('data-field-changed')).toBe('true');
		expect(fieldRow('MODE').getAttribute('data-field-changed')).toBe('true');

		// Find by field display name navigates to STATUS (0x05)
		await userEvent.keyboard('/');
		const findInput = page.getByRole('combobox', { name: 'Find register' });
		await userEvent.type(findInput, 'Ready Signal');
		await userEvent.keyboard('{Enter}');
		await expect.element(inspector).toHaveTextContent('0x05');
		await expect.element(inspector).toHaveTextContent('Status Flags');
	});

	it('streams timestamped Events and Raw logs and copies HH:MM:SS.mmm formatted text', async () => {
		const fakeApi = installFakeDeviceApi();
		const copiedTexts: string[] = [];
		const writeTextSpy = vi.fn((text: string) => {
			copiedTexts.push(text);
			return Promise.resolve();
		});
		Object.defineProperty(navigator, 'clipboard', {
			configurable: true,
			value: { writeText: writeTextSpy }
		});

		render(Page);
		await userEvent.fill(page.getByLabelText('Host'), '10.0.0.9');
		await page.getByRole('button', { name: 'Connect' }).click();
		await expect.poll(() => fakeApi.streamUrls.length).toBe(1);

		const snap1 = buildSnapshotBytes(0x10);
		fakeApi.emitSnapshotBytes(snap1);
		const snap2 = snap1.slice();
		snap2[0] = 0x99;
		fakeApi.emitSnapshotBytes(snap2);

		// Log defaults to Events mode without requesting raw=1
		await page.getByRole('tab', { name: 'Log' }).click();
		const logEl = page.getByTestId('raw-log');
		await expect.element(logEl).toBeVisible();
		expect(fakeApi.streamUrls.every((url) => !url.includes('raw=1'))).toBe(true);
		await expect.element(logEl).toHaveTextContent('0x00');
		await expect.element(logEl).toHaveTextContent('0x10 → 0x99');

		await page.getByRole('button', { name: 'Copy', exact: true }).click();
		await expect.poll(() => copiedTexts.length).toBe(1);
		expect(copiedTexts[0]).toMatch(/^\d{2}:\d{2}:\d{2}\.\d{3}\s+0x00\s+0x10 → 0x99/m);

		// Switch to Raw mode -> requests raw=1 and copies timestamped raw lines
		await page.getByTestId('log-mode-raw').click();
		await expect.poll(() => fakeApi.streamUrls.some((url) => url.includes('raw=1'))).toBe(true);
		fakeApi.emitSnapshotBytes(snap2, true);
		await expect.element(logEl).toHaveTextContent('00: 99');

		await page.getByRole('button', { name: 'Copy', exact: true }).click();
		await expect.poll(() => copiedTexts.length).toBe(2);
		expect(copiedTexts[1]).toMatch(/^\d{2}:\d{2}:\d{2}\.\d{3}\s+00: 99/m);
	});

	it('commits staged writes, flags readback mismatches, enforces RDL sw=r locks, and respects read-only server mode', async () => {
		const fakeApi = installFakeDeviceApi({ writable: true });
		const screen = render(Page);

		const rdlFile = new File(
			[
				`addrmap board {
					reg {
						name = "Writable Ctrl";
						field { name = "Lock Bit"; sw = r; } RO_BIT[7:7];
						field { name = "Enable"; sw = rw; } EN[0:0];
					} WR_CTRL @ 0x00;
					reg {
						name = "Hardware ID";
						field { name = "Rev"; sw = r; } REV[7:0];
					} HW_ID @ 0x01;
				};`
			],
			'write.rdl',
			{ type: 'text/plain' }
		);
		const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
		await userEvent.upload(fileInput as HTMLInputElement, rdlFile);
		await expect.element(page.getByRole('button', { name: 'Replace RDL write.rdl' })).toBeVisible();

		await userEvent.fill(page.getByLabelText('Host'), '10.0.0.9');
		await page.getByRole('button', { name: 'Connect' }).click();
		await expect.poll(() => fakeApi.streamUrls.length).toBe(1);

		const snap = new Uint8Array(256);
		snap[0] = 0x10;
		snap[1] = 0xa5;
		fakeApi.emitSnapshotBytes(snap);
		await expect.element(page.getByTestId('inspector-hex-input')).toHaveValue('0x10');

		// Read-only bit 7 cannot be toggled
		const bit7 = document.querySelector<HTMLButtonElement>('[data-bit="7"]');
		expect(bit7?.getAttribute('aria-disabled')).toBe('true');
		bit7?.click();
		expect(document.querySelector('[data-testid="draft-diff"]')).toBeNull();

		// Writable bit 0 stages draft & commits OK
		const bit0 = document.querySelector<HTMLButtonElement>('[data-bit="0"]');
		bit0?.click();
		await expect.element(page.getByTestId('draft-diff')).toHaveTextContent('0x10 → 0x11');
		await page.getByTestId('write-commit').click();
		await expect.poll(() => fakeApi.writes.length).toBe(1);
		expect(fakeApi.writes[0]).toEqual({ address: 0, value: 0x11 });
		await expect.element(page.getByTestId('write-status')).toHaveTextContent('Wrote 0x11');
		await expect.element(page.getByTestId('inspector-history')).toHaveTextContent('✎');

		// Readback mismatch keeps draft and shows ≠ reported/requested; Esc discards
		fakeApi.setNextWriteReported(0x10);
		await userEvent.fill(page.getByTestId('inspector-hex-input'), '0x13');
		await page.getByTestId('write-commit').click();
		await expect.element(page.getByTestId('write-status')).toHaveTextContent('≠ 0x10/0x13');
		await expect.element(page.getByTestId('draft-diff')).toBeVisible();
		await page.getByTestId('write-discard').click();
		await expect.poll(() => document.querySelector('[data-testid="draft-diff"]')).toBeNull();
		await expect.element(page.getByTestId('inspector-hex-input')).toHaveValue('0x10');

		// Regression: refocusing Hex after discard shows live byte (0x10), never stale draft (0x13)
		await page.getByTestId('inspector-hex-input').click();
		await expect.element(page.getByTestId('inspector-hex-input')).toHaveValue('0x10');

		// Regression: typing draft -> Escape key discard -> refocusing Hex shows live byte (0x10)
		await userEvent.fill(page.getByTestId('inspector-hex-input'), '0x15');
		await expect.element(page.getByTestId('draft-diff')).toHaveTextContent('0x10 → 0x15');
		await userEvent.keyboard('{Escape}');
		await expect.poll(() => document.querySelector('[data-testid="draft-diff"]')).toBeNull();
		await page.getByTestId('inspector-hex-input').click();
		await expect.element(page.getByTestId('inspector-hex-input')).toHaveValue('0x10');

		// Fully sw=r register (0x01) hides inline inputs
		document.querySelector<HTMLButtonElement>('[data-register-address="1"]')?.click();
		await expect.element(page.getByTestId('register-inspector')).toHaveTextContent('Hardware ID');
		expect(document.querySelector('[data-testid="inspector-hex-input"]')).toBeNull();
		screen.unmount();

		// Read-only server mode (/api/health writable: false) hides write editors & shows Read-only in Settings
		window.localStorage.clear();
		window.history.replaceState(null, '', window.location.pathname);
		const roApi = installFakeDeviceApi({ writable: false });
		render(Page);
		await userEvent.fill(page.getByLabelText('Host'), '10.0.0.9');
		await page.getByRole('button', { name: 'Connect' }).click();
		await expect.poll(() => roApi.streamUrls.length).toBe(1);
		roApi.emitSnapshot(0x20);
		await expect
			.poll(() => document.querySelector('[data-register-address="0"]')?.textContent?.trim())
			.toBe('20');
		expect(document.querySelector('[data-testid="inspector-hex-input"]')).toBeNull();

		await page.getByTestId('settings-toggle').click();
		await expect.element(page.getByTestId('settings-dialog')).toHaveTextContent('Read-only');
	});

	it('clears staged drafts on Serial switch and sw=r RDL upload, blocks Enter on invalid partial hex, and dismisses grid tooltip on keydown', async () => {
		const hadSerial = 'serial' in navigator;
		const originalSerialDescriptor = Object.getOwnPropertyDescriptor(navigator, 'serial');
		const restoreSerial = (): void => {
			if (hadSerial) return;
			if (originalSerialDescriptor) {
				Object.defineProperty(navigator, 'serial', originalSerialDescriptor);
			} else {
				Reflect.deleteProperty(navigator, 'serial');
			}
		};
		if (!hadSerial) {
			Object.defineProperty(navigator, 'serial', {
				configurable: true,
				value: {
					getPorts: async () => [],
					requestPort: async () => Promise.reject(new Error('not used')),
					addEventListener: () => undefined,
					removeEventListener: () => undefined
				}
			});
		}

		await (async () => {
			const fakeApi = installFakeDeviceApi({ writable: true });
			const screen = render(Page);

			await userEvent.fill(page.getByLabelText('Host'), '10.0.0.9');
			await page.getByRole('button', { name: 'Connect' }).click();
			await expect.poll(() => fakeApi.streamUrls.length).toBe(1);

			const snap = buildSnapshotBytes(0x10);
			fakeApi.emitSnapshotBytes(snap);
			await expect.element(page.getByTestId('inspector-hex-input')).toHaveValue('0x10');

			// 1. Invalid partial hex input (0x11Z) + Enter must NOT commit the previous valid draft (0x11)
			const hexInput = page.getByTestId('inspector-hex-input');
			await userEvent.fill(hexInput, '0x11');
			await expect.element(page.getByTestId('draft-diff')).toHaveTextContent('0x10 → 0x11');
			await userEvent.type(hexInput, 'Z');
			await userEvent.keyboard('{Enter}');
			expect(fakeApi.writes).toHaveLength(0);
			await expect.element(page.getByTestId('draft-diff')).toBeVisible();

			// 2. Upload RDL marking 0x00 sw=r -> draft clears immediately and write controls disappear
			const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
			await userEvent.upload(
				fileInput as HTMLInputElement,
				new File(
					[
						`addrmap locked {
							reg {
								name = "Locked Status";
								sw = r;
								field { sw = r; } BITS[7:0];
							} LOCKED @ 0x00;
						};`
					],
					'locked.rdl',
					{ type: 'text/plain' }
				)
			);
			await expect
				.element(page.getByRole('button', { name: 'Replace RDL locked.rdl' }))
				.toBeVisible();
			expect(document.querySelector('[data-testid="draft-diff"]')).toBeNull();
			expect(document.querySelector('[data-testid="write-commit"]')).toBeNull();
			expect(document.querySelector('[data-testid="inspector-hex-input"]')).toBeNull();

			// 3. Hover over grid cell -> tooltip appears -> pressing 'b' dismisses tooltip immediately
			const cell1 = document.querySelector<HTMLElement>('[data-register-address="1"]');
			expect(cell1).not.toBeNull();
			await userEvent.hover(page.elementLocator(cell1 as HTMLElement));
			await expect.element(page.getByTestId('grid-tooltip')).toBeVisible();
			await userEvent.keyboard('b');
			await expect.poll(() => document.querySelector('[data-testid="grid-tooltip"]')).toBeNull();

			// 4. Select writable 0x01 -> stage draft -> Disconnect -> Settings -> switch to Serial -> draft & Write vanish
			cell1?.click();
			await expect.element(page.getByTestId('inspector-hex-input')).toBeVisible();
			const bit0 = document.querySelector<HTMLButtonElement>('[data-bit="0"]');
			bit0?.click();
			await expect.element(page.getByTestId('write-commit')).toBeVisible();

			await page.getByRole('button', { name: 'Disconnect' }).click();
			await expect.element(page.getByRole('button', { name: 'Connect' })).toBeVisible();
			expect(document.querySelector('[data-testid="write-commit"]')).toBeNull();

			// Re-stage draft while disconnected on same loadedTarget, then switch to Serial
			bit0?.click();
			await expect.element(page.getByTestId('write-commit')).toBeVisible();

			await page.getByTestId('settings-toggle').click();
			await expect.element(page.getByTestId('settings-dialog')).toBeVisible();
			await page.getByRole('button', { name: 'Serial' }).click();
			await userEvent.keyboard('{Escape}');

			expect(document.querySelector('[data-testid="draft-diff"]')).toBeNull();
			expect(document.querySelector('[data-testid="write-commit"]')).toBeNull();
			expect(document.querySelector('[data-testid="inspector-hex-input"]')).toBeNull();

			screen.unmount();
		})().finally(restoreSerial);
	});
});
