# Native Windows corpus qualification

Use Node 22.23.4, PowerShell 5.1, native Git and System32 OpenSSH. Keep the installed host and corpus untouched. The probe reads installed config descriptors and writes only to printed owned scratch directories. It needs no corpus repository, key or deploy-key admission.

The secret-bearing scratch tree uses LOCALAPPDATA. Before creating it, the driver checks the parent's inheritable ACEs. A foreign principal or missing LOCALAPPDATA fails the prerequisite without falling back to Temp. Cleanup removes this tree before the final verdict; a cleanup failure fails the run.

## Bundle and transport

Run from the published worktree, substituting the exact head and new absolute evidence paths:

```text
node packages/cli/smoke/corpus-init-windows-bundle.mts --head <head> --worktree <absolute-worktree> --output <absolute-bundle>
node packages/cli/smoke/corpus-init-windows-ssh.mts --head <head> --bundle <absolute-bundle> --route <ssh-route> --remote-node <windows-node-22.23.4> --remote-scratch <windows-temp-parent> --output <absolute-native-log> --cross-device-parent <second-volume-parent>
```

The bundle helper checks the head against GitHub, verifies the bundle and prints its SHA-256 and size. The SSH helper uploads the bundle, creates a detached checkout and verifies its head. It invokes the probe directly, without a source overlay or remote repository arguments. No workflow, nightly or package script calls this probe. The transport accepts only an exit of 0 and a final PASS verdict; it has no fixed row count.

The driver builds CLI and MCP from the checkout using the offline pnpm cache. Invoke the driver directly with the same cross-device-parent option in a local checkout. Without an independently mounted second-volume parent, cross-volume records FAIL and the final verdict is FAIL.

## Rows and oracles

| Rows | Evidence |
| --- | --- |
| destination-empty, destination-nonempty, destination-file | Production precheck and native flag-8 move refuse collisions; source identity, stranger identity and sentinel bytes stay intact. Codes 183/80 mean collision; 5/32 do not. |
| race-empty, race-nonempty, race-file | A competitor created after the absence check survives the real primitive unchanged; source identity stays intact. |
| bigint-move | A same-volume move retains the exact decimal device/inode pair. |
| cross-volume | A separate device refuses in both precheck and native primitive, retaining the source and leaving no destination. |
| HOME-only, missing-install, missing-corpus, missing-backup, missing-mcp | A child with a cleared environment proves HOME-only normalization and missing-home refusal without inheriting the installed profile. |
| mcp-home-resolution | Built MCP initializes under HOME-only, normalizes USERPROFILE and reports its server identity. |
| installed-descriptors, installed-config-private | Installed config directory, config and publisher descriptors are read only; the real config's private-file policy is checked. No corpus key is required. |
| foreign-grant-refused | A scratch file with a Users grant is refused by CORPUS_CONFIG_UNSAFE. |
| exe-discovery | Production discovery locates native Git, SSH and ssh-keygen. |
| private-directory-publication | The production writer creates a scratch private directory, admits it again and reads back its protected DACL. |
| strict-written-acls | A production-written scratch file has a protected DACL with one current-user entry and no inheritance flags. |

Remote-bootstrap rows and their config/key copies were retired by CAI-3909. This probe no longer qualifies Git checkout identity, create-only push, Git-record recovery or remote bootstrap adoption. Local init and uninstall lifecycle proof lives in the CLI suites and install runs.

Each invocation prints CODE and PASS/FAIL for its rows, followed by cleanup receipts and one final VERDICT. Preserve full output, exact head and runtime receipts. Build success or a transport exit alone proves no native behavior. The trimmed probe remains unproven on Windows until its next native run.

The transport retains its detached source tree and bundle for orchestrator cleanup at the printed paths. The cross-volume primitive prints its owned second-volume tree for the same cleanup. Never remove the supplied parent, installed host or real corpus.
