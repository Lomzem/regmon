<script lang="ts">
	import { Popover as PopoverPrimitive } from '@ui-sdk/svelte/popover';
	import type { ComponentProps } from 'svelte';

	type PopoverProps = ComponentProps<typeof PopoverPrimitive>;

	let { open = $bindable(), presentation = 'popover', ...restProps }: PopoverProps = $props();
</script>

<PopoverPrimitive bind:open {presentation} {...restProps} />
