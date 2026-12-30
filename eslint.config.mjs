import obsidianmd from 'eslint-plugin-obsidianmd';

export default [
  { ignores: ['node_modules/**', 'dist/**', 'backups/**', '.test*/**', 'docs/**', 'build/**', 'build.ts', 'eslint.config.mjs', 'tests/**'] },
  ...obsidianmd.configs.recommended,
  {
    files: ['src/**/*.ts'],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: { 'obsidianmd/no-unsupported-api': 'error' },
  },
];
