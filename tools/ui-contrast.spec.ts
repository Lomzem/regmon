import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	checkSvelteContrastSource,
	checkThemeContrastSource,
	checkUiContrast,
	computeOklchContrastRatio
} from './ui-contrast';

describe('ui-contrast structural guards', () => {
	it('Rule A rejects the historical text-warning-foreground bug and orphan semantic foreground tokens', () => {
		const historicalBug = `
			<span data-testid="draft-diff" class="font-medium text-warning-foreground">0x01 → 0x02</span>
		`;
		const bugViolations = checkSvelteContrastSource(
			historicalBug,
			'src/lib/features/monitor/Inspector.svelte'
		);
		expect(bugViolations).toHaveLength(1);
		expect(bugViolations[0]?.rule).toBe('orphan-foreground-token');
		expect(bugViolations[0]?.message).toContain('text-warning-ink');

		const alphaTintOrphan = `
			<span class="bg-primary/15 text-primary-foreground">Alpha tint</span>
		`;
		const alphaViolations = checkSvelteContrastSource(
			alphaTintOrphan,
			'src/lib/features/monitor/Sample.svelte'
		);
		expect(alphaViolations).toHaveLength(1);
		expect(alphaViolations[0]?.rule).toBe('orphan-foreground-token');

		const missingBgOrphan = `
			<span class="font-medium text-destructive-foreground">Danger</span>
		`;
		const missingViolations = checkSvelteContrastSource(
			missingBgOrphan,
			'src/lib/features/monitor/Sample.svelte'
		);
		expect(missingViolations).toHaveLength(1);
		expect(missingViolations[0]?.rule).toBe('orphan-foreground-token');

		const validComponent = `
			<script lang="ts">
				let active = true;
				const badge = 'bg-primary text-primary-foreground';
				void badge;
			</script>
			<div class={active ? 'bg-accent text-accent-foreground' : 'hover:bg-muted'}>
				<span class="font-medium text-warning-ink">0x01 → 0x02</span>
				<button class="bg-secondary text-secondary-foreground aria-expanded:bg-secondary aria-expanded:text-secondary-foreground">
					OK
				</button>
			</div>
		`;
		expect(
			checkSvelteContrastSource(validComponent, 'src/lib/features/monitor/Valid.svelte')
		).toEqual([]);
	});

	it('Rule B catches the historical 1.00:1 dark-on-dark warning token and verifies real layout.css passes WCAG AA', () => {
		const historicalDarkRatio = computeOklchContrastRatio(
			{ l: 0.2, c: 0.04, h: 72 },
			{ l: 0.185, c: 0.006, h: 252 }
		);
		expect(historicalDarkRatio).toBeLessThan(1.1);

		const layoutCssPath = join(process.cwd(), 'src', 'routes', 'layout.css');
		const realLayoutCss = readFileSync(layoutCssPath, 'utf8');
		expect(checkThemeContrastSource(realLayoutCss, 'src/routes/layout.css')).toEqual([]);

		// Regression proof: putting the old dark oklch(0.2 0.04 72) into .dark --warning-ink MUST fail
		const brokenDarkCss = realLayoutCss.replace(
			'--warning-ink: oklch(0.82 0.13 80);',
			'--warning-ink: oklch(0.2 0.04 72);'
		);
		const brokenViolations = checkThemeContrastSource(brokenDarkCss, 'src/routes/layout.css');
		expect(brokenViolations.length).toBeGreaterThanOrEqual(3);
		expect(brokenViolations.every((entry) => entry.rule === 'theme-token-contrast')).toBe(true);
		expect(
			brokenViolations.some((entry) => entry.message.includes('.dark --warning-ink on --card'))
		).toBe(true);

		// Reintroducing --warning-foreground is also rejected
		const reintroducedCss = realLayoutCss.replace(
			'--warning-ink: oklch(0.5 0.12 65);',
			'--warning-ink: oklch(0.5 0.12 65);\n\t--warning-foreground: oklch(0.22 0.04 65);'
		);
		const reintroducedViolations = checkThemeContrastSource(
			reintroducedCss,
			'src/routes/layout.css'
		);
		expect(
			reintroducedViolations.some((entry) => entry.message.includes('--warning-foreground'))
		).toBe(true);
	});

	it('passes across the live repository', () => {
		expect(checkUiContrast(process.cwd())).toEqual([]);
	});
});
