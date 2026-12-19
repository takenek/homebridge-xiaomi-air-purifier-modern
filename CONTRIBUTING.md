# Contributing

## Commit standard
Use Conventional Commits, e.g.:
- `feat: add retry jitter`
- `fix: prevent timer leak on shutdown`

## Support & deprecations
- Supported runtimes follow `package.json` engines.
- User-visible deprecations must be documented in `CHANGELOG.md` before removal in the next major release.

## Local checks
```bash
npm run lint
npm run typecheck
npm run typecheck:test
npm test
npm run build
```

## Tests and code style
- New functionality and bug fixes must come with automated tests in `test/` (Vitest). CI enforces 100% statement, branch, function and line coverage (`vitest.config.mts`), so untested code fails the check.
- Code style is enforced by Biome (`biome.json`); `npm run lint` must pass.

## PR process
1. Open PR with clear summary and test evidence.
2. Ensure CI is green for lint, typecheck (source and tests), test (coverage), build.
3. Describe user-visible changes in the Conventional Commit message (`feat:` / `fix:`). `CHANGELOG.md` and the release notes are generated from these messages on release.
