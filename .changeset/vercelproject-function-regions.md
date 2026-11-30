---
'@pebbletech/infra': minor
---

`VercelProject`'s `project` takes `functionRegions`, a list of Vercel region ids (`['sin1']`), sent to the provider as
`resourceConfig.functionDefaultRegions`. Only the `shared` stack, which creates the project, takes it. Unset sends no
`resourceConfig`, so the project's inputs are unchanged. An empty list, a repeated region or anything that is not an id
like `sin1` is refused.
