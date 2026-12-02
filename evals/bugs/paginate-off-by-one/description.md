`paginate()` in `src/paginate.ts` returns the wrong slice of items.

Asking for page 1 skips the first page of results and returns the second page instead.
`pnpm test` fails because of it.

Fix `src/paginate.ts` so that `pnpm test` passes, then call finish.
