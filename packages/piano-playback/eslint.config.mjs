import baseConfig from '@mis/config-eslint/base';

export default [
  ...baseConfig,
  {
    ignores: ['dist/**', 'dist-test/**', 'test/**/*.mjs'],
  },
];
