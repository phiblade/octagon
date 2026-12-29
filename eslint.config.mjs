import globals from 'globals';
import pluginJs from '@eslint/js';
import tseslint from 'typescript-eslint';
import stylistic from '@stylistic/eslint-plugin';

// Include export wrappers so exported declarations receive the same spacing.
const declarations = ['class', 'function', 'interface', 'type', 'export'];

/** @type {import('eslint').Linter.Config[]} */
export default [
  { ignores: ['dist/**', 'data/**', '.husky/**'] },
  // Preserve the existing source checks; tests and tooling receive spacing rules only.
  ...[
    { languageOptions: { globals: globals.browser } },
    pluginJs.configs.recommended,
    ...tseslint.configs.recommended,
  ].map((config) => ({ ...config, files: ['src/**/*.{ts,tsx}'] })),
  {
    files: ['**/*.{js,mjs,cjs,ts,tsx}'],
    plugins: { '@stylistic': stylistic },
    rules: {
      '@stylistic/lines-between-class-members': [
        'error',
        {
          enforce: [
            { blankLine: 'never', prev: 'field', next: 'field' },
            { blankLine: 'always', prev: '*', next: 'method' },
            { blankLine: 'always', prev: 'method', next: '*' },
          ],
        },
      ],
      '@stylistic/padding-line-between-statements': [
        'error',
        { blankLine: 'always', prev: '*', next: declarations },
        { blankLine: 'always', prev: declarations, next: '*' },
      ],
    },
  },
];
