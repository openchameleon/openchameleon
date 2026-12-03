# @openchameleon/s3

## 0.1.0

### Minor Changes

- d73cd6f: First release of the Amazon S3 storage adapter for OpenChameleon, for Node.js 22 or later. `s3({ bucket, prefix })` reads and writes your experiment configuration in a bucket you own, and sends a condition with every write so two people changing the same instance cannot silently overwrite each other. It works with S3-compatible stores such as R2 and MinIO through `endpoint`, takes your own `S3Client`, and can require a bucket owner with `expectedBucketOwner`. Nothing is sent to AWS until a method is called. See the [package README](https://github.com/openchameleon/openchameleon/blob/main/packages/s3/README.md) and the [usage guide](https://github.com/openchameleon/openchameleon/blob/main/guide/usage.md).

### Patch Changes

- Updated dependencies [d73cd6f]
  - openchameleon@0.1.0
