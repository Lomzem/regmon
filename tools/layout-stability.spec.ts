import { describe, expect, it } from 'vitest';
import {
	checkLayoutCssSource,
	checkShellIfBlocksSource,
	checkTickingBadgeSource
} from './layout-stability';

describe('layout-stability structural guards', () => {
	it('allows compositor-only @keyframes and rejects layout-property animations', () => {
		const validCss = `
			@keyframes reg-flash {
				0% { opacity: 1; transform: scale(1); }
				100% { opacity: 0; transform: scale(1); }
			}
		`;
		expect(checkLayoutCssSource(validCss, 'src/routes/layout.css')).toEqual([]);

		const invalidCss = `
			@keyframes slide-bad {
				0% { height: 0; margin-top: 8px; font-size: 12px; }
				100% { height: 40px; padding-left: 4px; border-width: 2px; }
			}
		`;
		const violations = checkLayoutCssSource(invalidCss, 'src/routes/layout.css');
		expect(violations.length).toBeGreaterThanOrEqual(5);
		expect(violations.every((entry) => entry.rule === 'keyframes-layout-property')).toBe(true);
	});

	it('rejects ticking live-age badges, ageMs, formatLiveBadge, and setInterval timers', () => {
		const badTs = `
			export function formatLiveBadge(ageMs: number): string {
				return ageMs > 5000 ? 'Stale 5s' : 'Live 1s';
			}
			const timer = setInterval(() => undefined, 1000);
			void timer;
		`;
		const tsViolations = checkTickingBadgeSource(
			badTs,
			'src/lib/features/device-session/status.ts'
		);
		expect(tsViolations.length).toBeGreaterThanOrEqual(4);
		expect(tsViolations.every((entry) => entry.rule === 'banned-ticking-badge')).toBe(true);

		const badSvelte = `
			<script lang="ts">
				let secs = 2;
			</script>
			<span>Live {secs}s</span>
		`;
		const svelteViolations = checkTickingBadgeSource(
			badSvelte,
			'src/lib/features/monitor/Header.svelte'
		);
		expect(svelteViolations).toHaveLength(1);
		expect(svelteViolations[0]?.rule).toBe('banned-ticking-badge');

		const cleanTs = `
			export function setIntervalMs(next: number): number {
				return next;
			}
			export const STATUS = 'Connected';
		`;
		expect(
			checkTickingBadgeSource(cleanTs, 'src/lib/features/device-session/session.svelte.ts')
		).toEqual([]);
	});

	it('bans in-flow {#if} blocks directly before <main> or inside <header> while allowing fixed-viewport tabs inside <main>', () => {
		const badMonitor = `
			<div class="flex min-h-screen flex-col">
				<Header />
				{#if hasError}
					<div>Banner</div>
				{/if}
				<main><div>ok</div></main>
			</div>
		`;
		const monitorViolations = checkShellIfBlocksSource(
			badMonitor,
			'src/lib/features/monitor/Monitor.svelte'
		);
		expect(monitorViolations).toHaveLength(1);
		expect(monitorViolations[0]?.rule).toBe('in-flow-conditional-shell');

		const badHeader = `
			<header>
				<div>
					<h1>regmon</h1>
					{#if showBanner}
						<span>Alert</span>
					{/if}
				</div>
			</header>
		`;
		const headerViolations = checkShellIfBlocksSource(
			badHeader,
			'src/lib/features/monitor/Header.svelte'
		);
		expect(headerViolations).toHaveLength(1);
		expect(headerViolations[0]?.rule).toBe('in-flow-conditional-shell');

		const validMonitor = `
			<div class="flex min-h-screen flex-col">
				<Header />
				<main>
					<div class="regmon-panel-viewport">
						{#if tab === 'registers'}
							<div>Grid</div>
						{:else}
							<div>Watch</div>
						{/if}
					</div>
				</main>
			</div>
		`;
		expect(
			checkShellIfBlocksSource(validMonitor, 'src/lib/features/monitor/Monitor.svelte')
		).toEqual([]);
	});
});
