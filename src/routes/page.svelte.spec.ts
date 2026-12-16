import './layout.css';
import { page, userEvent } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-svelte';
import { encodeSnapshotBase64, encodeSseEvent, type StreamEvent } from '$lib/contracts/device-api';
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

interface FakeApiController {
	readonly streamUrls: string[];
	readonly emitSnapshot: (base: number, includeRaw?: boolean) => void;
	readonly emitError: (code: 'incomplete' | 'unreachable', detail?: string) => void;
	readonly closeStream: () => void;
}

function installFakeDeviceApi(): FakeApiController {
	const encoder = new TextEncoder();
	const streamUrls: string[] = [];
	let activeController: ReadableStreamDefaultController<Uint8Array> | null = null;
	let seq = 0;

	const stubFetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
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

	return {
		streamUrls,
		emitSnapshot: (base: number, includeRaw = false) => {
			seq += 1;
			const bytes = buildSnapshotBytes(base);
			push({
				type: 'snapshot',
				seq,
				capturedAt: Date.now(),
				data: encodeSnapshotBase64(bytes),
				...(includeRaw ? { raw: buildHexDump(bytes) } : {})
			});
		},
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
	it('connects over SSE network stream, renders live bytes, and surfaces errors without shifting layout', async () => {
		const fakeApi = installFakeDeviceApi();
		render(Page);

		const hostInput = page.getByLabelText('Host');
		const slotInput = page.getByLabelText('Slot');
		await userEvent.clear(hostInput);
		await userEvent.type(hostInput, '10.0.0.9');
		await userEvent.clear(slotInput);
		await userEvent.type(slotInput, '6');

		await page.getByRole('button', { name: 'Connect' }).click();
		await expect.poll(() => fakeApi.streamUrls.length).toBe(1);
		expect(fakeApi.streamUrls[0]).toContain('host=10.0.0.9');
		expect(fakeApi.streamUrls[0]).toContain('slot=6');
		expect(window.location.search).toBe('?host=10.0.0.9&slot=6');
		expect(window.localStorage.getItem('regmon.settings.v3')).toContain('10.0.0.9');

		fakeApi.emitSnapshot(0x2e);
		await expect
			.element(page.getByRole('gridcell', { name: 'Register 0x00' }))
			.toHaveTextContent('2E');

		const inspector = page.getByTestId('register-inspector');
		await expect.element(inspector).toHaveTextContent('0x2E');
		await expect.element(inspector).toHaveTextContent('46');
		await expect.element(inspector).toHaveTextContent('0010 1110');
		await expect.element(page.getByTestId('session-status')).toHaveTextContent('');
		expect(document.querySelector('[role="dialog"]')).toBeNull();

		fakeApi.emitError('incomplete', '10/16');
		await expect.element(page.getByTestId('session-status')).toHaveTextContent('Incomplete 10/16');
		await expect.element(page.getByRole('button', { name: 'Retry' })).toBeEnabled();

		fakeApi.closeStream();
		await expect.element(page.getByRole('button', { name: 'Connect' })).toBeVisible();
		await expect.element(page.getByTestId('session-status')).toHaveTextContent('Disconnected');
	});

	it('navigates the 16x16 grid with a single tab stop and arrow keys', async () => {
		render(Page);

		const grid = page.getByTestId('register-grid');
		await expect.element(grid).toBeVisible();
		const cells = grid.element().querySelectorAll<HTMLButtonElement>('[data-register-address]');
		expect(cells).toHaveLength(256);

		const tabStops = Array.from(cells).filter((cell) => cell.tabIndex === 0);
		expect(tabStops).toHaveLength(1);
		expect(cells[0].textContent?.trim()).toBe('--');

		cells[0].focus();
		await userEvent.keyboard('{ArrowRight}');
		expect(document.activeElement).toBe(cells[1]);
		await expect.element(page.getByTestId('register-inspector')).toHaveTextContent('0x01');

		await userEvent.keyboard('{ArrowDown}');
		expect(document.activeElement).toBe(cells[17]);
		await expect.element(page.getByTestId('register-inspector')).toHaveTextContent('0x11');

		await userEvent.keyboard('p');
		await expect.element(page.getByRole('tab', { name: 'Watch (1)' })).toBeVisible();
	});

	it('renders pre-snapshot RDL fields, collapsed Details, and ignores malformed RDL without warnings', async () => {
		render(Page);

		const validRdl = new File(
			[
				`addrmap board {
					reg {
						name = "System Control";
						desc = "Primary control register.";
						field { name = "Enable Output"; } OUT_EN[0:0];
						field { name = "Clock Mode"; } CLK_MODE[3:1];
					} SYS_CTRL @ 0x00;
					reg {
						name = "Status Flags";
						field { name = "Ready"; } RDY[0:0];
					} STATUS @ 0x05;
				};`
			],
			'board.rdl',
			{ type: 'text/plain' }
		);

		const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
		expect(fileInput).not.toBeNull();
		await userEvent.upload(fileInput as HTMLInputElement, validRdl);

		await expect.element(page.getByText('board.rdl')).toBeVisible();
		const inspector = page.getByTestId('register-inspector');
		await expect.element(inspector).toHaveTextContent('System Control');
		await expect.element(inspector).toHaveTextContent('Enable Output');
		await expect.element(inspector).toHaveTextContent('Clock Mode');
		await expect.element(page.getByTestId('bit-grid')).toBeVisible();

		const detailsEl = inspector.element().querySelector('details');
		expect(detailsEl).not.toBeNull();
		expect(detailsEl?.open).toBe(false);

		const malformedRdl = new File(
			['addrmap broken { reg { field {} A[0]; } R @ 0x00;'],
			'bad.rdl',
			{
				type: 'text/plain'
			}
		);
		await userEvent.upload(fileInput as HTMLInputElement, malformedRdl);
		await expect.element(page.getByText('board.rdl')).toBeVisible();
		expect(document.body.textContent).not.toContain('parse error');
		expect(document.body.textContent).not.toContain('warning');

		await userEvent.keyboard('/');
		const findInput = page.getByRole('combobox', { name: 'Find register' });
		expect(document.activeElement).toBe(findInput.element());
		await userEvent.type(findInput, '0x05');
		await userEvent.keyboard('{Enter}');

		await expect.element(inspector).toHaveTextContent('0x05');
		await expect.element(inspector).toHaveTextContent('Status Flags');
		await expect
			.poll(() => document.activeElement?.getAttribute('data-register-address'))
			.toBe('5');
		await userEvent.keyboard('{ArrowRight}');
		await expect
			.poll(() => document.activeElement?.getAttribute('data-register-address'))
			.toBe('6');
		await expect.element(inspector).toHaveTextContent('0x06');
		await expect.element(page.getByRole('tab', { name: 'Watch (0)' })).toBeVisible();
	});
});
