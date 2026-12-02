`paginate()` in `src/paginate.ts` returns one item too few on every page.

Asking for page 1 with a page size of 3 returns only 2 items. `pnpm test` fails because
of it.

Fix `src/paginate.ts` so that `pnpm test` passes, then call finish.
