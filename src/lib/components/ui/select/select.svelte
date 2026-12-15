<script lang="ts">
	import type { ChangeDetails } from '@ui-sdk/core';
	import {
		Select as SelectPrimitive,
		type SelectOpenChangeReason,
		type SelectValueChangeReason
	} from '@ui-sdk/svelte/select';
	import type { Snippet } from 'svelte';

	type SelectProps = {
		value?: string | null;
		defaultValue?: string | null;
		open?: boolean;
		defaultOpen?: boolean;
		disabled?: boolean;
		readOnly?: boolean;
		required?: boolean;
		placeholder?: string;
		name?: string;
		onValueChange?: (value: string | null, details: ChangeDetails<SelectValueChangeReason>) => void;
		onOpenChange?: (open: boolean, details: ChangeDetails<SelectOpenChangeReason>) => void;
		children?: Snippet;
	};

	let {
		value = $bindable<string | null | undefined>(),
		open = $bindable<boolean | undefined>(),
		onValueChange,
		onOpenChange,
		children,
		...restProps
	}: SelectProps = $props();
</script>

<SelectPrimitive
	multiple={false}
	bind:value
	bind:open
	{onValueChange}
	{onOpenChange}
	{...restProps}
>
	{@render children?.()}
</SelectPrimitive>
