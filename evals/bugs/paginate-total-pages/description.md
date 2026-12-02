`paginate()` in `src/paginate.ts` reports the wrong number of pages.

With 7 items and a page size of 3 it reports 2 total pages, but the last two items still
need a third page. `pnpm test` fails because of it.

Fix `src/paginate.ts` so that `pnpm test` passes, then call finish.
