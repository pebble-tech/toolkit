---
'@pebbletech/infra': minor
---

`pebble-infra preview` takes `--if-exists`: a stack that does not exist, or was created but never updated, is one line
(and, with `--summary`, the same line in the run summary) and exit 0, with nothing configured or previewed. A staging
run's `preview prod` passes it, so that run is green before prod's first release, whose gate needs it green. Without
the flag nothing changes.

`VercelProject`'s stage domain takes `verificationTxt` beside `zoneId`, as a production domain does: Pulumi makes the
`_vercel.<apex>` TXT record holding Vercel's challenge for the hostname (retained, not protected), and the
`verification` output lists the hostname's challenges. Refused beside `dns: false`. Left unset, nothing changes.
