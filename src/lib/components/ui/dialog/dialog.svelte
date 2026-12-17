<script lang="ts">
	import { Dialog as DialogPrimitive } from '@ui-sdk/svelte/dialog';
	import type { ComponentProps } from 'svelte';

	type DialogProps = ComponentProps<typeof DialogPrimitive>;

	let { open = $bindable(), presentation = 'dialog', ...restProps }: DialogProps = $props();
</script>

<DialogPrimitive bind:open {presentation} {...restProps} />
