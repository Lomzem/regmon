import './layout.css';
import { page, userEvent } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-svelte';
import { BRIDGE_PROTOCOL_VERSION } from '$lib/bridge/protocol';
import Page from './+page.svelte';

function buildHexDump(base: number): string {
	return Array.from({ length: 16 }, (_, row) => {
		const offset = row * 16;
		const bytes = Array.from({ length: 16 }, (_, column) =>
			((base + offset + column) & 0xff).toString(16).padStart(2, '0')
		).join(' ');
		return `${offset.toString(16).padStart(2, '0')}: ${bytes}\n`;
	}).join('');
}

interface FakeBridgeController {
	readonly lastUrl: () => string;
	readonly pendingSnapshotId: () => string | null;
	readonly emitSnapshot: (base: number) => void;
	readonly serverClose: (code?: number, reason?: string) => void;
}

function installFakeBridgeWebSocket(): FakeBridgeController {
	const bus = new EventTarget();
	let lastUrl = '';
	let pendingId: string | null = null;

	class FakeBridgeSocket extends EventTarget {
		static readonly CONNECTING = 0;
		static readonly OPEN = 1;
		static readonly CLOSING = 2;
		static readonly CLOSED = 3;
		readonly CONNECTING = 0;
		readonly OPEN = 1;
		readonly CLOSING = 2;
		readonly CLOSED = 3;
		readyState = FakeBridgeSocket.CONNECTING;

		private readonly onServerMessage = (event: Event): void => {
			if (this.readyState !== FakeBridgeSocket.OPEN) return;
			const detail = (event as CustomEvent<string>).detail;
			this.dispatchEvent(new MessageEvent('message', { data: detail }));
		};

		private readonly onServerClose = (event: Event): void => {
			if (this.readyState === FakeBridgeSocket.CLOSED) return;
			const { code, reason } = (event as CustomEvent<{ code: number; reason: string }>).detail;
			this.readyState = FakeBridgeSocket.CLOSED;
			this.detachBus();
			this.dispatchEvent(new CloseEvent('close', { code, reason }));
		};

		constructor(readonly url: string) {
			super();
			lastUrl = url;
			bus.addEventListener('server-message', this.onServerMessage);
			bus.addEventListener('server-close', this.onServerClose);
			queueMicrotask(() => {
				if (this.readyState === FakeBridgeSocket.CLOSED) return;
				this.readyState = FakeBridgeSocket.OPEN;
				this.dispatchEvent(new Event('open'));
				this.dispatchEvent(
					new MessageEvent('message', {
						data: JSON.stringify({
							version: BRIDGE_PROTOCOL_VERSION,
							type: 'ready',
							target: { host: '10.0.0.9', port: 5253, slot: 6 }
						})
					})
				);
			});
		}

		send(raw: string): void {
			const parsed = JSON.parse(raw) as { type?: string; id?: string };
			if (parsed.type === 'snapshot' && typeof parsed.id === 'string') {
				pendingId = parsed.id;
			}
		}

		close(): void {
			this.readyState = FakeBridgeSocket.CLOSED;
			this.detachBus();
		}

		private detachBus(): void {
			bus.removeEventListener('server-message', this.onServerMessage);
			bus.removeEventListener('server-close', this.onServerClose);
		}
	}

	vi.stubGlobal('WebSocket', FakeBridgeSocket);

	return {
		lastUrl: () => lastUrl,
		pendingSnapshotId: () => pendingId,
		emitSnapshot: (base: number) => {
			if (!pendingId) return;
			const id = pendingId;
			pendingId = null;
			bus.dispatchEvent(
				new CustomEvent('server-message', {
					detail: JSON.stringify({
						version: BRIDGE_PROTOCOL_VERSION,
						type: 'chunk',
						id,
						text: buildHexDump(base)
					})
				})
			);
			bus.dispatchEvent(
				new CustomEvent('server-message', {
					detail: JSON.stringify({
						version: BRIDGE_PROTOCOL_VERSION,
						type: 'done',
						id
					})
				})
			);
		},
		serverClose: (code = 1006, reason = 'bridge closed') => {
			bus.dispatchEvent(new CustomEvent('server-close', { detail: { code, reason } }));
		}
	};
}

beforeEach(() => {
	window.localStorage.clear();
});

afterEach(() => {
	vi.unstubAllGlobals();
	window.localStorage.clear();
});

describe('Regmon page', () => {
	it('renders the header, transport switcher, and register workspace tabs', async () => {
		render(Page);

		await expect.element(page.getByRole('heading', { name: 'regmon' })).toBeVisible();
		await expect.element(page.getByRole('button', { name: 'Web Serial' })).toBeVisible();
		await expect.element(page.getByRole('button', { name: 'OGP Bridge' })).toBeVisible();
		await expect.element(page.getByRole('tab', { name: 'All registers' })).toBeVisible();
		await expect.element(page.getByRole('tab', { name: /Watchlist/ })).toBeVisible();
		await expect.element(page.getByRole('tab', { name: 'Raw log' })).toBeVisible();
	});

	it('switches to OGP Bridge mode, edits the WebSocket URL, and opens setup instructions', async () => {
		render(Page);

		const bridgeButton = page.getByRole('button', { name: 'OGP Bridge' });
		await bridgeButton.click();
		await expect.element(bridgeButton).toHaveAttribute('aria-pressed', 'true');

		const urlInput = page.getByLabelText('Bridge WebSocket URL');
		await expect.element(urlInput).toBeVisible();
		await userEvent.clear(urlInput);
		await userEvent.type(urlInput, 'ws://127.0.0.1:9123');
		await expect.element(urlInput).toHaveValue('ws://127.0.0.1:9123');

		const stored = window.localStorage.getItem('regmon.monitor.v1');
		expect(stored).toContain('ws://127.0.0.1:9123');

		await page.getByRole('button', { name: 'Bridge setup instructions' }).click();
		await expect.element(page.getByText(/bun run bridge -- --host/)).toBeVisible();
	});

	it('loads a valid SystemRDL file and displays mapped register names and fields', async () => {
		render(Page);

		const rdlFile = new File(
			[
				`addrmap board {
					reg {
						name = "System Control";
						field { name = "Enable Output"; } OUT_EN[0:0];
						field { name = "Clock Mode"; } CLK_MODE[3:1];
					} SYS_CTRL @ 0x00;
				};`
			],
			'board.rdl',
			{ type: 'text/plain' }
		);

		const fileInput = document.querySelector<HTMLInputElement>('#rdl-file');
		expect(fileInput).not.toBeNull();
		await userEvent.upload(fileInput as HTMLInputElement, rdlFile);

		await expect.element(page.getByText('board.rdl')).toBeVisible();
		await expect.element(page.getByText('1 mapped')).toBeVisible();

		await page.getByRole('button', { name: /Register 0x00,/ }).click();
		await expect.element(page.getByText('System Control')).toBeVisible();
		await expect.element(page.getByText('Enable Output')).toBeVisible();
		await expect.element(page.getByText('Clock Mode')).toBeVisible();
	});

	it('scrolls decoded fields when a register has more than four fields', async () => {
		render(Page);

		const fields = Array.from(
			{ length: 8 },
			(_, bit) =>
				`field { name = "Status Bit ${bit}"; desc = "Detailed description for field ${bit}."; } BIT_${bit}[${bit}:${bit}];`
		).join('\n');
		const rdlFile = new File(
			[
				`addrmap board {
					reg {
						name = "Status Flags";
						${fields}
					} STATUS @ 0x00;
				};`
			],
			'status.rdl',
			{ type: 'text/plain' }
		);

		const fileInput = document.querySelector<HTMLInputElement>('#rdl-file');
		expect(fileInput).not.toBeNull();
		await userEvent.upload(fileInput as HTMLInputElement, rdlFile);

		await page.getByRole('button', { name: /Register 0x00,/ }).click();
		await expect.element(page.getByText('8 fields')).toBeVisible();

		const viewport = document.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]');
		expect(viewport).not.toBeNull();
		const scroller = viewport as HTMLElement;
		await expect.poll(() => scroller.scrollHeight > scroller.clientHeight).toBe(true);

		scroller.scrollTop = scroller.scrollHeight;
		await expect.poll(() => scroller.scrollTop).toBeGreaterThan(0);

		const lastField = page.getByText('Status Bit 7');
		await expect.element(lastField).toBeVisible();
		const lastFieldRect = lastField.element().getBoundingClientRect();
		const viewportRect = scroller.getBoundingClientRect();
		expect(lastFieldRect.top).toBeGreaterThanOrEqual(viewportRect.top - 1);
		expect(lastFieldRect.bottom).toBeLessThanOrEqual(viewportRect.bottom + 1);
	});

	it('displays a located RDL error alert when loading a malformed SystemRDL file', async () => {
		render(Page);

		const badFile = new File(
			['addrmap broken {\n\treg { field {} A[0]; } R @ 0x00;\n'],
			'bad.rdl',
			{
				type: 'text/plain'
			}
		);

		const fileInput = document.querySelector<HTMLInputElement>('#rdl-file');
		expect(fileInput).not.toBeNull();
		await userEvent.upload(fileInput as HTMLInputElement, badFile);

		await expect.element(page.getByText('SystemRDL parse error')).toBeVisible();
		await expect.element(page.getByText(/at \d+:\d+/)).toBeVisible();
		await expect.element(page.getByRole('heading', { name: 'regmon' })).toBeVisible();
	});

	it('renders null-snapshot placeholders, connects over OGP Bridge with live updates, and handles unexpected close', async () => {
		const fakeBridge = installFakeBridgeWebSocket();
		window.localStorage.setItem(
			'regmon.monitor.v1',
			JSON.stringify({
				intervalMs: 5_000,
				watchlist: [0x00],
				rdlSource: `addrmap board {
					reg {
						name = "System Control";
						field { name = "Enable Output"; } OUT_EN[0:0];
					} SYS_CTRL @ 0x00;
				};`,
				rdlFileName: 'board.rdl',
				transportMode: 'bridge',
				bridgeUrl: 'ws://127.0.0.1:8765'
			})
		);

		render(Page);

		const tokenInput = page.getByLabelText('Bridge token');
		await userEvent.type(tokenInput, 'browser-secret');
		expect(window.localStorage.getItem('regmon.monitor.v1')).not.toContain('browser-secret');

		await page.getByRole('button', { name: 'Connect' }).click();
		await expect.element(page.getByRole('button', { name: 'Disconnect' })).toBeVisible();
		await expect.element(page.getByText('10.0.0.9:5253 · slot 6').first()).toBeVisible();
		expect(fakeBridge.lastUrl()).toContain('token=browser-secret');

		await page.getByRole('tab', { name: /Watchlist/ }).click();
		const watchCard = page.getByRole('button', { name: 'Inspect register 0x00' });
		await expect.element(watchCard).toHaveTextContent('--');
		await expect.element(watchCard).not.toHaveTextContent(/System Control\s*00/);

		await watchCard.click();
		await expect
			.element(page.getByText('No snapshot received yet. Connect to read live register values.'))
			.toBeVisible();
		await expect.element(page.getByText('System Control (8-bit)')).toBeVisible();
		await expect.element(page.getByText('Enable Output')).not.toBeInTheDocument();

		await expect.poll(() => fakeBridge.pendingSnapshotId()).not.toBeNull();
		fakeBridge.emitSnapshot(0xab);

		await expect.element(page.getByText('0xAB')).toBeVisible();
		await expect.element(page.getByText('Enable Output')).toBeVisible();

		await page.getByRole('button', { name: 'Close dialog' }).click();
		await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
		await expect.element(watchCard).toHaveTextContent('AB');

		await page.getByRole('tab', { name: 'All registers' }).click();
		await expect
			.element(page.getByRole('button', { name: /Register 0x00, value 0xAB/ }))
			.toBeVisible();

		fakeBridge.serverClose(1006, 'bridge stopped');
		await expect.element(page.getByRole('button', { name: 'Connect' })).toBeVisible();
		await expect.element(page.getByText('Bridge transport error')).toBeVisible();
		await expect.element(page.getByText(/bridge stopped/)).toBeVisible();
	});
});
