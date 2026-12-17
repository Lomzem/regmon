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

		const historicalHeaderInInspector = `
			<script lang="ts">
				let registerName = 'Long Enum Configuration Register With Extended Display Title';
			</script>
			<span class="min-w-0 flex-1 truncate text-sm font-medium text-foreground" title={registerName}>
				{registerName}
			</span>
		`;
		const headerViolations = checkUiTruncationSource(
			historicalHeaderInInspector,
			'src/lib/features/monitor/Inspector.svelte'
		);
		expect(headerViolations).toHaveLength(1);
		expect(headerViolations[0]?.rule).toBe('disallowed-file-truncation');
	});

	it('rejects truncation outside the justified chrome allowlist even when title= is present', () => {
		const titledTruncate = `
			<script lang="ts">
				let name = 'Long Register Name';
			</script>
			<span class="truncate" title={name}>{name}</span>
		`;
		for (const disallowedFile of [
			'src/lib/features/monitor/Inspector.svelte',
			'src/lib/features/monitor/RegisterGrid.svelte',
			'src/lib/features/monitor/NewFeature.svelte'
		]) {
			const violations = checkUiTruncationSource(titledTruncate, disallowedFile);
			expect(violations, disallowedFile).toHaveLength(1);
			expect(violations[0]?.rule).toBe('disallowed-file-truncation');
		}
	});

	it('rejects nullish and empty title bypasses (title={undefined}, title={null}, title={""}) in allowlisted files', () => {
		const nullishTitles = `
			<script lang="ts">
				let label = 'Status';
			</script>
			<span class="truncate" title={undefined}>{label}</span>
			<span class="truncate" title={null}>{label}</span>
			<span class="truncate" title={''}>{label}</span>
			<span class="truncate" title={void 0}>{label}</span>
			<span class="truncate" title={undefined || null}>{label}</span>
		`;
		const violations = checkUiTruncationSource(
			nullishTitles,
			'src/lib/features/monitor/Watch.svelte'
		);
		expect(violations.map((v) => v.rule)).toEqual([
			'missing-truncation-title',
			'missing-truncation-title',
			'missing-truncation-title',
			'missing-truncation-title',
			'missing-truncation-title'
		]);
	});

	it('rejects inline style= and <style> block CSS truncation bypasses', () => {
		const cssBypass = `
			<script lang="ts">
				let label = 'EXTENDED_ENUM';
			</script>
			<span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">{label}</span>
			<span style="-webkit-line-clamp: 2">{label}</span>
			<span style:text-overflow="ellipsis">{label}</span>
			<span class="custom-cut">{label}</span>
			<style>
				.custom-cut {
					text-overflow: ellipsis;
					-webkit-line-clamp: 2;
				}
			</style>
		`;
		const violations = checkUiTruncationSource(cssBypass, 'src/lib/features/monitor/Watch.svelte');
		expect(violations.map((v) => v.rule)).toEqual([
			'css-truncation',
			'css-truncation',
			'css-truncation',
			'css-truncation',
			'css-truncation'
		]);
	});

	it('rejects overflow-hidden/clip + whitespace-nowrap on legible elements and <dd>', () => {
		const nowrapClip = `
			<script lang="ts">
				let label = 'Preferred Video Format';
				let enumName = 'EXTENDED_DIAGNOSTIC_LOOPBACK_CALIBRATION_MODE';
			</script>
			<span class="overflow-hidden whitespace-nowrap" data-legible>{label}</span>
			<span class="overflow-x-clip sm:whitespace-nowrap" data-field-value>{enumName}</span>
			<div data-field-name="OP_MODE">
				<span class="overflow-hidden whitespace-nowrap">{label}</span>
				<span style="overflow: hidden; white-space: nowrap;">{enumName}</span>
			</div>
			<dl>
				<dt>0x1</dt>
				<dd class="overflow-hidden whitespace-nowrap">{enumName}</dd>
			</dl>
		`;
		const violations = checkUiTruncationSource(
			nowrapClip,
			'src/lib/features/monitor/Inspector.svelte'
		);
		expect(violations.map((v) => v.rule)).toEqual([
			'legible-field-truncation',
			'legible-field-truncation',
			'legible-field-truncation',
			'legible-field-truncation',
			'legible-field-truncation'
		]);
	});

	it('catches text-ellipsis, line-clamp-*, responsive variants, Svelte 5 object classes, and dynamic class expressions', () => {
		const variantClamp = `
			<script lang="ts">
				let label = 'Status';
				let compact = true;
			</script>
			<div class="sm:line-clamp-2" data-legible>{label}</div>
			<span class={compact ? 'text-ellipsis overflow-hidden' : ''}>{label}</span>
			<span class:truncate={compact}>{label}</span>
			<span class={{ truncate: compact }} data-legible>{label}</span>
		`;
		const violations = checkUiTruncationSource(
			variantClamp,
			'src/lib/features/monitor/Watch.svelte'
		);
		expect(violations.map((v) => v.rule)).toEqual([
			'legible-field-truncation',
			'missing-truncation-title',
			'missing-truncation-title',
			'legible-field-truncation'
		]);
	});

	it('passes on wrapping legible fields in Inspector and titled truncated chrome in allowlisted files', () => {
		const inspectorMarkup = `
			<script lang="ts">
				let registerLabel = 'Long Enum Configuration Register With Extended Display Title';
				let fieldLabel = 'Preferred Video Format';
				let enumName = 'FMT_1920X1080P';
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
			<span class="line-clamp-none" data-legible>{fieldLabel}</span>
		`;
		expect(
			checkUiTruncationSource(inspectorMarkup, 'src/lib/features/monitor/Inspector.svelte')
		).toEqual([]);

		const allowlistedChrome = `
			<script lang="ts">
				let fileName = 'alt-very-long-register-definition-name.rdl';
				let statusLabel = 'Unreachable';
			</script>
			<span class="min-w-0 flex-1 truncate font-mono" title={fileName}>{fileName}</span>
			<span class="truncate font-mono" title={statusLabel || undefined}>{statusLabel}</span>
			<span class="truncate text-left">Load RDL</span>
		`;
		expect(
			checkUiTruncationSource(allowlistedChrome, 'src/lib/features/register-map/RdlControl.svelte')
		).toEqual([]);
	});
});
