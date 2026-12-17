import { describe, expect, it } from 'vitest';
import { checkUiTruncationSource } from './ui-truncation';

describe('ui-truncation structural guards', () => {
	it('fails on real historical truncation regressions from commit bb26d6d', () => {
		const historicalFieldName = `
			<script lang="ts">
				let fieldLabel = 'Preferred Video Format';
			</script>
			<span class="truncate font-medium text-foreground" data-field-name title={fieldLabel}>
				{fieldLabel}
			</span>
		`;
		const nameViolations = checkUiTruncationSource(
			historicalFieldName,
			'src/lib/features/monitor/Inspector.svelte'
		);
		expect(nameViolations).toHaveLength(1);
		expect(nameViolations[0]?.rule).toBe('legible-field-truncation');

		const historicalFieldValue = `
			<script lang="ts">
				let enumName = 'FMT_1920X1080P';
			</script>
			<span class="block w-full truncate font-mono" data-field-value>{enumName}</span>
		`;
		const valueViolations = checkUiTruncationSource(
			historicalFieldValue,
			'src/lib/features/monitor/Inspector.svelte'
		);
		expect(valueViolations).toHaveLength(1);
		expect(valueViolations[0]?.rule).toBe('legible-field-truncation');

		const historicalEnumDd = `
			<script lang="ts">
				let item = { name: 'EXTENDED_DIAGNOSTIC_LOOPBACK_CALIBRATION_MODE' };
			</script>
			<dl>
				<dt>0x1</dt>
				<dd class="truncate text-foreground" data-enum-value>{item.name}</dd>
			</dl>
		`;
		const enumViolations = checkUiTruncationSource(
			historicalEnumDd,
			'src/lib/features/monitor/Inspector.svelte'
		);
		expect(enumViolations).toHaveLength(1);
		expect(enumViolations[0]?.rule).toBe('legible-field-truncation');

		const historicalUntitledHeader = `
			<script lang="ts">
				let registerName = 'Long Enum Configuration Register With Extended Display Title';
			</script>
			<span class="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
				{registerName}
			</span>
		`;
		const titleViolations = checkUiTruncationSource(
			historicalUntitledHeader,
			'src/lib/features/monitor/Inspector.svelte'
		);
		expect(titleViolations).toHaveLength(1);
		expect(titleViolations[0]?.rule).toBe('missing-truncation-title');
	});

	it('catches text-ellipsis, line-clamp-*, responsive variants, and dynamic class expressions', () => {
		const variantClamp = `
			<script lang="ts">
				let label = 'Status';
				let compact = true;
			</script>
			<div class="sm:line-clamp-2" data-legible>{label}</div>
			<span class={compact ? 'text-ellipsis overflow-hidden' : ''}>{label}</span>
			<span class:truncate={compact}>{label}</span>
		`;
		const violations = checkUiTruncationSource(
			variantClamp,
			'src/lib/features/monitor/Inspector.svelte'
		);
		expect(violations.map((v) => v.rule)).toEqual([
			'legible-field-truncation',
			'missing-truncation-title',
			'missing-truncation-title'
		]);
	});

	it('passes on wrapping legible fields, titled truncated controls, and static short labels', () => {
		const validMarkup = `
			<script lang="ts">
				let registerLabel = 'Long Enum Configuration Register With Extended Display Title';
				let fieldLabel = 'Preferred Video Format';
				let enumName = 'FMT_1920X1080P';
				let fileName = 'alt-very-long-register-definition-name.rdl';
			</script>
			<span class="min-w-0 flex-1 break-words text-sm font-medium" title={registerLabel} data-legible>
				{registerLabel}
			</span>
			<div data-field-name="PREF_VID_FMT">
				<span class="min-w-0 font-medium break-words" data-field-label data-legible>
					{fieldLabel}
				</span>
				<span class="break-all font-mono" data-field-value data-legible>
					{enumName}
				</span>
			</div>
			<dl>
				<dt>0x3</dt>
				<dd class="break-all font-mono" data-enum-value data-legible>{enumName}</dd>
			</dl>
			<span class="min-w-0 flex-1 truncate font-mono" title={fileName}>{fileName}</span>
			<span class="truncate text-left">Load RDL</span>
			<span class="line-clamp-none" data-legible>{fieldLabel}</span>
		`;
		expect(
			checkUiTruncationSource(validMarkup, 'src/lib/features/monitor/Inspector.svelte')
		).toEqual([]);
	});
});
