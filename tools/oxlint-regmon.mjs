/**
 * @typedef {{ report(descriptor: { node: unknown; message: string }): void }} RuleContext
 */

export default {
	meta: {
		name: 'regmon'
	},
	rules: {
		'no-try': {
			meta: {
				type: 'problem',
				schema: []
			},
			/**
			 * @param {RuleContext} context
			 */
			create(context) {
				return {
					/**
					 * @param {unknown} node
					 */
					TryStatement(node) {
						context.report({
							node,
							message: 'Use Effect.try or Effect.tryPromise instead of try/catch.'
						});
					}
				};
			}
		}
	}
};
