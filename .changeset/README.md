# Changesets

Versioning and changelogs for the publishable packages (`@sui-x402/*`). Examples
are ignored.

1. Run `pnpm changeset` in any PR that changes a package, and commit the file it
   writes. That file sets the version bump and the changelog entry.
2. Merge the PR. `.github/workflows/release.yml` runs the tests, bumps the
   versions, publishes to npm and pushes the tags.

A PR without a changeset adds no new version. Every merge publishes any version
in the repo that npm does not have yet, so after a failed release either choose
"Re-run all jobs" (not "Re-run failed jobs", which would reuse the old commit)
or expect the next merge to finish it.

There is no npm token. Each package must name this workflow as its trusted
publisher, which the owner sets up once. A new package has to be published once by
hand first, and the command needs npm 11.15 or later:

```sh
npm trust github @sui-x402/<package> --file release.yml --repo yannickrocks/sui-x402 --allow-publish
```
