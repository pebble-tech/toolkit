# Test fixtures

- `site.json`: invented bootstrap inputs for `site-cli.test.ts`.
- `pass-cli-2.7.0-item-list.json`: the real output of `pass-cli item list --output json` (2.7.0, no `--show-secrets`),
  captured on the Mac with every string value replaced by `REDACTED` and every number by `0`. It holds no secret and no
  client name. It is an object `{ folders, items }`; `site-shapes.ts` reads each item's `title` and `folder_id`.
  The captured titles and folder names are all `REDACTED`, so a test that needs a real title or folder clones the parsed
  fixture and sets them in the test; the committed file is never edited for a test.
