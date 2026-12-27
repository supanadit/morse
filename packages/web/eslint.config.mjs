// @ts-check
import tseslint from 'typescript-eslint';
import angular from 'angular-eslint';

/**
 * Feature slices may depend on the shared kernel, core, and only the slices
 * allowed by this acyclic map. Cross-feature imports are otherwise forbidden.
 */
function featureBoundary(feature, forbidden) {
  return {
    files: [`src/app/features/${feature}/**/*.ts`],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: forbidden.map((target) => `@features/${target}/**`),
              message: `${feature}/ must not import ${forbidden
                .map((target) => `@features/${target}/*`)
                .join(', ')}. Move shared contracts into @shared/domain or invert the dependency.`,
            },
          ],
        },
      ],
    },
  };
}

export default tseslint.config(
  {
    ignores: ['dist/**', '.angular/**', 'node_modules/**'],
  },
  {
    files: ['src/**/*.ts'],
    extends: [
      ...tseslint.configs.recommended,
      ...angular.configs.tsRecommended,
    ],
    processor: angular.processInlineTemplates,
    rules: {
      '@angular-eslint/prefer-on-push-component-change-detection': 'error',
      '@angular-eslint/prefer-host-metadata-property': 'error',
      '@angular-eslint/no-empty-lifecycle-method': 'error',
      '@angular-eslint/component-selector': [
        'error',
        { type: 'element', prefix: 'app', style: 'kebab-case' },
      ],
      '@angular-eslint/directive-selector': [
        'error',
        { type: 'attribute', prefix: 'app', style: 'camelCase' },
      ],
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-explicit-any': 'error',
    },
  },
  {
    // Services and stores must depend on models/utils, never on component files.
    files: ['src/app/**/*.service.ts', 'src/app/**/*.store.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@features/*/components/**'],
              message:
                'Services/stores must not import component files. Move shared event/view-model types into a feature models/ file.',
            },
          ],
        },
      ],
    },
  },
  {
    // Core must not depend on shared or feature slices.
    files: ['src/app/core/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@features/*', '@shared/*'],
              message:
                'core/ must not import from @features/* or @shared/*. Move shared code to core/ or invert the dependency.',
            },
          ],
        },
      ],
    },
  },
  {
    // Shared must not depend on feature slices.
    files: ['src/app/shared/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@features/*'],
              message:
                'shared/ must not import from @features/*. Keep shared UI and utilities feature-agnostic.',
            },
          ],
        },
      ],
    },
  },
  featureBoundary('editor', [
    'composer',
    'workspace',
    'sessions',
    'transcript',
    'prompts',
    'git',
    'search',
    'terminal',
  ]),
  featureBoundary('composer', [
    'workspace',
    'sessions',
    'transcript',
    'prompts',
    'git',
    'search',
    'terminal',
  ]),
  featureBoundary('workspace', [
    'composer',
    'git',
    'sessions',
    'transcript',
    'prompts',
    'search',
    'terminal',
  ]),
  featureBoundary('prompts', [
    'sessions',
    'transcript',
    'composer',
    'git',
    'search',
    'terminal',
  ]),
  featureBoundary('sessions', ['transcript', 'git', 'search', 'terminal']),
  featureBoundary('transcript', [
    'workspace',
    'composer',
    'prompts',
    'git',
    'search',
    'terminal',
  ]),
  featureBoundary('git', [
    'composer',
    'sessions',
    'transcript',
    'prompts',
    'search',
    'terminal',
  ]),
  featureBoundary('search', [
    'composer',
    'workspace',
    'sessions',
    'transcript',
    'prompts',
    'git',
    'terminal',
  ]),
  featureBoundary('terminal', [
    'composer',
    'workspace',
    'sessions',
    'transcript',
    'prompts',
    'git',
    'search',
  ]),
  {
    files: ['src/**/*.spec.ts'],
    rules: {
      '@angular-eslint/prefer-on-push-component-change-detection': 'off',
      '@angular-eslint/component-selector': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      // Specs may import fixtures across slices to exercise integration.
      'no-restricted-imports': 'off',
    },
  },
);
