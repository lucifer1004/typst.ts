# TOSS fork releases

This directory defines packages published by the `pku-typst/typst.ts` fork.
It does not rename upstream workspace packages.

`web-compiler-release.json` pins one immutable compiler revision to one npm
version. The `toss::publish::web-compiler` workflow builds that revision,
creates a restricted staging package, smoke-tests PDF compilation and source
mapping, and publishes the verified tarball with npm trusted publishing.
Consumers must pin the exact npm version; the `toss` dist-tag is informational.

Change the source revision and package version together. Never reuse an npm
version or move a source tag after publication.
