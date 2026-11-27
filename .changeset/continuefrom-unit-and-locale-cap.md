---
'openchameleon': patch
'@openchameleon/cli': patch
---

Creating an experiment with `continueFrom` is refused with `CONTINUE_FROM_MISMATCH` when it buckets a different unit than the experiment it continues, and the message names both units. A `getVariation` locale longer than 35 characters is ignored, as if none was given: the assigned arm's base payload is served (no overlay), with no error and no log line. The CLI's `create` reports that refusal. The CLI's `validate` gives its stand-in earlier experiment the file's own unit, so such a file validates; `create` compares the unit with the earlier experiment on the instance.
