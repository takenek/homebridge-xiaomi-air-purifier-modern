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

## PR process
1. Open PR with clear summary and test evidence.
2. Ensure CI is green for lint, typecheck (source and tests), test (coverage), build.
3. Update CHANGELOG for user-visible changes.
