---
'openchameleon': patch
---

The conformance kit checks four more rules: a read answers `failed` for a `maxBytes` that is not a positive whole number and for no options or `null`; a read with `maxBytes` far under the object's length answers `tooLarge`; and a read of an oversized object whose `ifNoneMatch` equals its version listed under the same cap answers `unchanged`, while the same read with any other `ifNoneMatch` (the check uses a version the object held before it grew past the cap) answers `tooLarge`. The file adapter answers `unchanged`, not `tooLarge`, for an oversized file when `ifNoneMatch` is its `oversize:<bytes>` version, without reading past the cap. The storage README's two adapter sketches take their options whole, so they answer `failed` for no options.
