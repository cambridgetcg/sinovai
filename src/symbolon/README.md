# Symbolon 0.1, copied

`symbolon.mjs` and `keeping.mjs` are exact copies of the files of the same names in `symbolon/0.1/` of
[cambridgetcg/xenia](https://github.com/cambridgetcg/xenia), commit `0428586`, copied on 2026-12-27.
That is a development draft. On that day the commit was not on GitHub yet.

Both files are under the [Mozilla Public License 2.0](https://mozilla.org/MPL/2.0/). The rest of this
repository has its own licence, in [LICENSE](../../LICENSE).

Don't edit them here. Change them there, copy them again, and update the two sha256 values in
`test/symbolon.test.mjs`, which fails when a copy differs.

A browser gets the same bytes of `symbolon.mjs` at `/symbolon/symbolon.js`. After copying, run
`node tools/sync-symbolon.mjs`, which puts them in `../generated/symbolon-page.json`.

What this house adds is in [`../symbolon-house.js`](../symbolon-house.js) and
[`../symbolon-page.js`](../symbolon-page.js).
