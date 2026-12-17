<script lang="ts">
	import { DialogBackdrop as DialogBackdropPrimitive } from '@ui-sdk/svelte/dialog';
	import type { ComponentProps } from 'svelte';
	import { cn } from '$lib/utils.js';

	type DialogBackdropProps = ComponentProps<typeof DialogBackdropPrimitive> & {
		class?: string;
	};

	let { class: className, ...restProps }: DialogBackdropProps = $props();
</script>

<DialogBackdropPrimitive
	data-slot="dialog-backdrop"
	class={cn('fixed inset-0 z-50 bg-background/75 backdrop-blur-xs', className)}
	{...restProps}
/>
