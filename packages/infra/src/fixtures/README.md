# Test fixtures

- `site.json`: invented bootstrap inputs for `site-cli.test.ts`.
- `pass-cli-2.7.0-item-list.json`: **synthetic: replace with captured output.** It is not pass-cli's real output. It is
  built from exactly the keys `site-shapes.ts` reads (`items[].content.title`, `items[].folder_id`), with the keys
  around them guessed, and a fake password so a test can prove no value is echoed. `site-shapes.test.ts` runs the parser
  on it.

To replace it with the real shape, on a machine where `pass-cli` is signed in (Kong's Mac), run the read-only command in
the pull request that added this file, check the result holds no secret, and commit it over the synthetic file. Then
delete this note and narrow `PASS_ITEM_TITLE` and `PASS_ITEM_FOLDER` in `site-shapes.ts` to the keys it shows.
