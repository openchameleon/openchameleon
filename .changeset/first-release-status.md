---
'openchameleon': patch
'@openchameleon/s3': patch
'@openchameleon/cli': patch
---

The README shows how to install from npm. The CLI's description is a plain summary of its commands, and its README says exactly what `import` touches: it never changes or deletes an object it reads from the old bucket, and writes only through the store you point it at.
