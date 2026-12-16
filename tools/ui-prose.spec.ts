import { describe, expect, it } from 'vitest';
import { checkUiProseSource } from './ui-prose';

describe('regmon/no-ui-prose', () => {
	it('rejects every historical UI prose and RDL diagnostic failure fixture', () => {
		const fixtures: ReadonlyArray<{
			readonly name: string;
			readonly source: string;
			readonly expectedRule: string;
		}> = [
			{
				name: 'commit 68314f0 subtitle',
				source: '<h1>regmon</h1><p>Web Serial 8-bit register console</p>',
				expectedRule: 'banned-prose-element'
			},
			{
				name: 'P01 3-word <p> subtitle',
				source: '<h1>regmon</h1><p>8-bit register console</p>',
				expectedRule: 'banned-prose-element'
			},
			{
				name: 'P03 <p> with inline <code>',
				source: '<p>Run <code>bun run bridge</code> locally</p>',
				expectedRule: 'banned-prose-element'
			},
			{
				name: '<span> evasion collapsing into >3 words',
				source:
					'<div><span>Web Serial</span> <span>8-bit</span> <span>register console</span></div>',
				expectedRule: 'ui-prose'
			},
			{
				name: 'template expression fallback sentence',
				source: "<script>let raw = '';</script><pre>{raw || 'No raw output received.'}</pre>",
				expectedRule: 'ui-prose'
			},
			{
				name: 'DialogDescription fallback expression',
				source:
					'<script lang="ts">let name: string | null = null;</script><DialogDescription>{name ?? \'Raw 8-bit register\'}</DialogDescription>',
				expectedRule: 'banned-prose-element'
			},
			{
				name: 'script prose error sentence',
				source: "<script>const msg = 'Clipboard API is unavailable.';</script><span>{msg}</span>",
				expectedRule: 'script-prose'
			},
			{
				name: 'raw {@html} injection tag',
				source: "<script>const x = '<b>hi</b>';</script>{@html x}",
				expectedRule: 'banned-html-tag'
			},
			{
				name: 'rdlWarnings identifier in Svelte template',
				source:
					'<script lang="ts">const rdlWarnings: string[] = [];</script><span>{rdlWarnings.length}</span>',
				expectedRule: 'banned-rdl-diagnostic'
			},
			{
				name: 'rdlError identifier in Svelte script',
				source: '<script>let rdlError = null;</script><span>{rdlError}</span>',
				expectedRule: 'banned-rdl-diagnostic'
			},
			{
				name: 'visible placeholder prose',
				source: '<input placeholder="Enter the frame host address." />',
				expectedRule: 'ui-prose'
			}
		];

		for (const fixture of fixtures) {
			const violations = checkUiProseSource(fixture.source, `${fixture.name}.svelte`);
			expect(violations.length, fixture.name).toBeGreaterThan(0);
			expect(
				violations.some((entry) => entry.rule === fixture.expectedRule),
				`${fixture.name}: got ${violations.map((v) => v.rule).join(', ')}`
			).toBe(true);
		}
	});

	it('accepts concise labels, hex/unit tokens, aria/sr-only, and dynamic details', () => {
		const validSource = `
			<script lang="ts">
				let {
					register,
					field,
					command
				}: {
					register: { name: string; description: string };
					field: { description: string };
					command: string;
				} = $props();
			</script>
			<svelte:head>
				<title>Regmon · Browser Register Monitor</title>
				<meta name="description" content="Long metadata description is allowed inside svelte:head." />
			</svelte:head>
			<button aria-label="Inspect register 0xFF and copy value">Load RDL</button>
			<span>0xFF</span>
			<span>500 ms</span>
			<span>{register.name}</span>
			<code>{command}</code>
			<span class="sr-only">Screen reader text can be a full sentence.</span>
			<details>
				<summary>Details</summary>
				<div>{register.description}</div>
				<div>{field.description}</div>
			</details>
		`;

		const violations = checkUiProseSource(validSource, 'Valid.svelte');
		expect(violations).toEqual([]);
	});
});
