import { page, userEvent } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { render } from 'vitest-browser-svelte';
import Page from './+page.svelte';

beforeEach(() => {
	window.localStorage.clear();
});

afterEach(() => {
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
		await expect.element(page.getByRole('tab', { name: 'Raw UART log' })).toBeVisible();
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

		await expect.element(page.getByText('SystemRDL error (RdlError)')).toBeVisible();
		await expect.element(page.getByText(/at \d+:\d+/)).toBeVisible();
		await expect.element(page.getByRole('heading', { name: 'regmon' })).toBeVisible();
	});
});
