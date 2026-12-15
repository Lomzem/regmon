<script lang="ts">
	import { DialogDescription as DialogDescriptionPrimitive } from '@ui-sdk/svelte/dialog';
	import type { ComponentProps } from 'svelte';
	import { cn } from '$lib/utils.js';

	type DialogDescriptionProps = ComponentProps<typeof DialogDescriptionPrimitive> & {
		class?: string;
	};

	let { class: className, ...restProps }: DialogDescriptionProps = $props();
</script>

<DialogDescriptionPrimitive
	data-slot="dialog-description"
	class={cn('text-sm text-muted-foreground', className)}
	{...restProps}
/>
