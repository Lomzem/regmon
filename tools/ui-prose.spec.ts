import { describe, expect, it } from 'vitest';
import { checkUiProseSource, checkUiProseTsSource } from './ui-prose';

describe('regmon/no-ui-prose', () => {
	it('rejects every historical UI prose, bypass probe, and RDL diagnostic failure fixture', () => {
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
				name: 'dynamic <p>{msg}</p>',
				source: '<script lang="ts">let { msg }: { msg: string } = $props();</script><p>{msg}</p>',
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
				name: 'script unpunctuated prose helper',
				source:
					"<script>const hint = 'Connect your FPGA frame over the network bridge';</script><span>{hint}</span>",
				expectedRule: 'script-prose'
			},
			{
				name: '{@const} prose declaration',
				source:
					"{#if true}{@const msg = 'Connect your FPGA frame over the network bridge'}<span>{msg}</span>{/if}",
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
				name: 'parseProblems identifier in Svelte template',
				source:
					'<script lang="ts">const parseProblems: string[] = [];</script><span>{parseProblems.length}</span>',
				expectedRule: 'banned-rdl-diagnostic'
			},
			{
				name: 'registerMap.warnings member access and literal warnings text',
				source:
					'<script lang="ts">let { registerMap }: { registerMap: { warnings: string[] } } = $props();</script><span>{registerMap.warnings.length} warnings</span>',
				expectedRule: 'banned-rdl-diagnostic'
			},
			{
				name: 'visible placeholder prose',
				source: '<input placeholder="Enter the frame host address." />',
				expectedRule: 'ui-prose'
			},
			{
				name: 'Svelte 5 expression title attribute',
				source: '<div title={"Connect your FPGA frame over bridge"}>0x00</div>',
				expectedRule: 'ui-prose'
			},
			{
				name: 'Svelte 5 conditional expression placeholder attribute',
				source:
					'<script>let ok = true;</script><input placeholder={ok ? "Enter the frame host address" : "Host"} />',
				expectedRule: 'ui-prose'
			},
			{
				name: '{#key} block hiding prose',
				source: '<script>let k = 0;</script>{#key k}<div>Connect your FPGA frame now</div>{/key}',
				expectedRule: 'ui-prose'
			},
			{
				name: 'Component description prop prose',
				source:
					'<script lang="ts">import Empty from "./Empty.svelte";</script><Empty description="Connect your FPGA frame over the bridge" />',
				expectedRule: 'ui-prose'
			},
			{
				name: 'not-sr-only class bypass',
				source: '<div class="not-sr-only">Connect your FPGA frame over the bridge</div>',
				expectedRule: 'ui-prose'
			},
			{
				name: 'dynamic sr-only branch bypass',
				source:
					'<script>let hide = false;</script><div class={hide ? "sr-only" : ""}>Connect your FPGA frame over the bridge</div>',
				expectedRule: 'ui-prose'
			},
			{
				name: 'svelte:element with banned p tag',
				source: '<svelte:element this="p">8-bit register console</svelte:element>',
				expectedRule: 'banned-prose-element'
			},
			{
				name: '{@render} prose string argument',
				source: '{@render badge("Connect your FPGA device now")}',
				expectedRule: 'script-prose'
			},
			{
				name: 'submit input value prose',
				source: '<input type="submit" value="Connect your FPGA device now" />',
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

	it('rejects prose helpers in TypeScript modules while allowing Error and message properties', () => {
		const proseTs = `export const EMPTY_HINT = 'Connect your FPGA frame over the network bridge';`;
		const violations = checkUiProseTsSource(proseTs, 'src/lib/features/monitor/hints.ts');
		expect(violations).toHaveLength(1);
		expect(violations[0]?.rule).toBe('script-prose');

		const validTs = `
			import { Data } from 'effect';
			export class DemoError extends Data.TaggedError('DemoError')<{ readonly message: string }> {}
			export function failNow(): never {
				throw new Error('This internal diagnostic error is allowed.');
			}
			export function makeErr(): DemoError {
				return new DemoError({ message: 'This structured error message is allowed.' });
			}
			export const LABEL = 'Load RDL';
		`;
		expect(checkUiProseTsSource(validTs, 'src/lib/features/monitor/errors.ts')).toEqual([]);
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
