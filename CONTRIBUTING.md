# Contributing

Thank you for helping to improve the DATALYR Node SDK.

## Run the checks

The CI workflow runs these commands on Node 22 and 24, then installs the packed package on Node 18 to 26 and sends events with it (`tests/package.mjs`). Run them before you open a pull request.

```bash
npm ci
npm run build
npm test
```

## Pull requests

- Keep each pull request to one change.
- Add or update tests for a change in behavior.
- Add an entry to `CHANGELOG.md` under `[Unreleased]` for a change that users can see.
- Do not change the version number. The maintainers do this at release.
- Remove API keys, customer data and personal data from code, tests and logs.

## Report a problem

Use the [issue templates](https://github.com/datalyr/api/issues/new/choose). For a security problem, see [SECURITY.md](SECURITY.md).

## Release

For maintainers. A version tag starts [`release.yml`](.github/workflows/release.yml). It checks the tag, builds and tests the package, and hands it to npm. Nothing is public until a maintainer approves the version on npmjs.com.

Set it up once, before the first release that uses it:

1. On npmjs.com, open the settings of `@datalyr/api`. Add a trusted publisher: GitHub Actions, organization `datalyr`, repository `api`, workflow `release.yml`, environment `npm`. Do not allow `npm publish`; staging is always allowed. Do this on the day of a release: npm deletes the setup when no version is published with it within 2 days.
2. In this repository, add the environment `npm` and limit it to tags that match `v*`.
3. Add a rule that only maintainers can create `v*` tags.
4. Add the repository variable `NPM_RELEASE` with the value `on`.

For each release:

1. Merge a pull request with the new version in `package.json` and `package-lock.json` and a dated entry in `CHANGELOG.md`.
2. Tag that commit on `main`, for example `v1.2.3`, and push the tag.
3. When the workflow is done, open **Staged Packages** on npmjs.com, compare the version and the files, and approve it.
