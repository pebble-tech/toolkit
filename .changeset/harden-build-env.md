---
'@pebbletech/infra': patch
---

`site-deploy-production.yml` and `site-build.yml` refuse a `build-env` name bash sets itself or will not export
(`SHELLOPTS`, `BASHOPTS`, `UID`, `EUID`, `PPID`, `BASH*`, `GROUPS`, `FUNCNAME`, `RANDOM`, `PWD` and the like) up front,
instead of the production site build failing on it after the migration, `pulumi up` and the CMS deploy had run.
Production's site and CMS builds also unset the job's `AWS_*`, `PULUMI_*` and OIDC-token variables first. This removes
inherited variables from the build process only; it is not a security boundary.
