# Test vectors

Frozen vectors read by both the TypeScript and the Python test suites. See [docs/FORMAT.md § 12](../docs/FORMAT.md).

- `v1/` — format version 1, frozen: never regenerated, read by the read-only v1 readers.
- `v2/` — format version 2 (current).

**Every key, identity and recovery value in this directory is test material generated for these vectors. Never reuse any of it.** The `*.secrets.json` files exist so the tests can open the frozen lists as a given member.

The `.meta/` directories are not part of the format: they hold the simulated ACL and `modifiedBy` attestation of the local-directory test adapter.
