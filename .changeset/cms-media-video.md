---
'@pebbletech/cms': minor
---

`createCmsConfig` takes `mediaVideo`, an opt-in for MP4 and WebM in the media collection. Videos may be up to 20 MB
(`mediaVideo: { maxBytes }` changes it); images and other upload collections keep `maxUploadBytes`, in a signed upload
URL and in an upload through the CMS. Off by default: media stays raster-only. Also exports `DEFAULT_MAX_VIDEO_BYTES`.
