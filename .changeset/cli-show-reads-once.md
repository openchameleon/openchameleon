---
'@openchameleon/cli': patch
---

`show` reads the instance's document once, so what it prints always comes from one version even when another writer changes the document meanwhile. Text printed for a person, and the JSON the CLI writes, replace or escape every Unicode format character (soft hyphens, word joiners and the like) and every variation selector, which could be used to make a label look like something else.
