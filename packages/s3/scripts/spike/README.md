# A one-time rehearsal of the import over S3

Status: throwaway branch, never merged.

`rehearse.mjs` puts a made-up old store into a MinIO in Docker, moves it with the built command line as the migration guide says, and compares 4,000 saved
answers of the old library with what the new one serves from the bucket. Every name and id here is made up.

## Table of contents

- [What it prints](#what-it-prints)

## What it prints

One line per step with its exit code, then `REHEARSAL: PASS` or `REHEARSAL: FAIL` with the reasons.
