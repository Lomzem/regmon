import './layout.css';
import { page, userEvent } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-svelte';
import { BRIDGE_PROTOCOL_VERSION } from '$lib/contracts/bridge-wire';
import { bytesToHex } from '$lib/contracts/register-values';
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

interface FakeBridgeController {
	readonly lastUrl: () => string;
	readonly pendingSnapshotId: () => string | null;
	readonly emitSnapshot: (base: number) => void;
	readonly emitError: (code: string, message: string, detail?: string) => void;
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
							v: BRIDGE_PROTOCOL_VERSION,
							type: 'ready',
							target: { host: '10.0.0.9', port: 5253, slot: 6 }
						})
					})
				);
			});
		}

		send(raw: string): void {
			const parsed = JSON.parse(raw) as { v?: number; type?: string; id?: string };
			if (
				parsed.v === BRIDGE_PROTOCOL_VERSION &&
				parsed.type === 'snapshot' &&
				typeof parsed.id === 'string'
			) {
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
			const bytes = buildSnapshotBytes(base);
			bus.dispatchEvent(
				new CustomEvent('server-message', {
					detail: JSON.stringify({
						v: BRIDGE_PROTOCOL_VERSION,
						type: 'snapshot',
						id,
						bytes: bytesToHex(bytes),
						raw: buildHexDump(bytes)
					})
				})
			);
		},
		emitError: (code: string, message: string, detail?: string) => {
			const id = pendingId ?? undefined;
			pendingId = null;
			bus.dispatchEvent(
				new CustomEvent('server-message', {
					detail: JSON.stringify({
						v: BRIDGE_PROTOCOL_VERSION,
						type: 'error',
						...(id ? { id } : {}),
						code,
						message,
						...(detail ? { detail } : {})
					})
				})
			);
		},
		serverClose: (code = 1006, reason = 'bridge closed') => {
			bus.dispatchEvent(new CustomEvent('server-close', { detail: { code, reason } }));
		}
	};
}

async function ensureBridgeMode(): Promise<void> {
	const bridgeBtn = page.getByRole('button', { name: 'Bridge', exact: true });
	if (bridgeBtn.element().getAttribute('aria-pressed') !== 'true') {
		await bridgeBtn.click();
	}
}

beforeEach(() => {
	window.localStorage.clear();
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	window.localStorage.clear();
});

describe('Regmon page', () => {
	it('updates the bridge setup command live and copies it on demand', async () => {
		const copied: string[] = [];
		Object.defineProperty(navigator, 'clipboard', {
			configurable: true,
			value: {
				writeText: (text: string) => {
					copied.push(text);
					return Promise.resolve();
				}
			}
		});

		render(Page);
		await ensureBridgeMode();

		const hostInput = page.getByLabelText('Host');
		const slotInput = page.getByLabelText('Slot');
		await userEvent.type(hostInput, '10.0.0.9');
		await userEvent.type(slotInput, '6');
		await hostInput.click();
		await slotInput.click();
		(slotInput.element() as HTMLInputElement).blur();

		const commandEl = page.getByTestId('bridge-command');
		await expect
			.element(commandEl)
			.toHaveTextContent(
				/curl -fsSLo regmon-bridge\.js .+bridge\.js && bun regmon-bridge\.js --host 10\.0\.0\.9 --slot 6/
			);

		const copyBtn = page.getByTestId('copy-bridge-command');
		await copyBtn.click();
		await expect.element(copyBtn).toHaveTextContent('Copied');
		expect(copied).toHaveLength(1);
		expect(copied[0]).toContain('--host 10.0.0.9 --slot 6');
		expect(window.localStorage.getItem('regmon.settings.v2')).toContain('10.0.0.9');
	});

	it('connects over bridge v2, collapses setup to target chip, and renders live bytes', async () => {
		const fakeBridge = installFakeBridgeWebSocket();
		render(Page);
		await ensureBridgeMode();

		await page.getByRole('button', { name: 'Connect' }).click();
		await expect.element(page.getByTestId('bridge-target-chip')).toHaveTextContent('10.0.0.9 · 6');

		await expect.poll(() => fakeBridge.pendingSnapshotId()).not.toBeNull();
		fakeBridge.emitSnapshot(0x2e);

		await expect.element(page.getByTestId('bridge-setup')).not.toBeInTheDocument();
		await expect
			.element(page.getByRole('gridcell', { name: 'Register 0x00' }))
			.toHaveTextContent('2E');

		const inspector = page.getByTestId('register-inspector');
		await expect.element(inspector).toHaveTextContent('0x2E');
		await expect.element(inspector).toHaveTextContent('46');
		await expect.element(inspector).toHaveTextContent('0010 1110');
		expect(document.querySelector('[role="dialog"]')).toBeNull();

		await expect.poll(() => fakeBridge.pendingSnapshotId()).not.toBeNull();
		fakeBridge.emitError('incomplete', 'incomplete register dump', '10/16');
		await expect.element(page.getByTestId('session-status')).toHaveTextContent('Incomplete 10/16');
		await expect.element(page.getByTestId('bridge-setup')).not.toBeInTheDocument();

		fakeBridge.serverClose(1006, 'bridge stopped');
		await expect.element(page.getByRole('button', { name: 'Connect' })).toBeVisible();
		await expect.element(page.getByRole('button', { name: 'Retry' })).toBeVisible();
		await expect.element(page.getByTestId('bridge-setup')).toBeVisible();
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
