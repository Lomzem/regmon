<script lang="ts">
	import { DialogClose as DialogClosePrimitive } from '@ui-sdk/svelte/dialog';
	import type { ComponentProps } from 'svelte';
	import { cn } from '$lib/utils.js';

	type DialogCloseProps = ComponentProps<typeof DialogClosePrimitive> & {
		class?: string;
	};

	let { class: className, ...restProps }: DialogCloseProps = $props();
</script>

<DialogClosePrimitive data-slot="dialog-close" class={cn(className)} {...restProps} />
