## ADDED Requirements

Historical requirements. Use [provider settings](../../../../changes/provider-settings/specs/provider-settings/spec.md) and [managed provider lanes](../../../../changes/provider-settings/specs/managed-provider-lanes/spec.md) for implementation. The [replacement map](../../../../changes/provider-settings/design.md#5-disposition-of-earlier-requirements) names the superseded requirements.

### Requirement: The connector reports whether the Gemini CLI is installed

The connector SHALL run `gemini --version` to probe presence. A run that exits SHALL count as present, and a missing executable SHALL count as missing. Any other failure SHALL leave the reading unreported. Gemini presence SHALL be reported only when present, so a machine without it SHALL NOT show Gemini as missing. The version the CLI prints SHALL be reported in the harness report beside the Claude Code and Codex versions. The connector and herdr services SHALL list `gemini` among the commands their PATH must find only on a machine where install found it, so a machine without Gemini registers both services as before. A Gemini start on a machine whose fresh probe finds no executable SHALL be refused with `gemini-cli-missing`, and the sidecar SHALL show "Gemini CLI is not installed on this machine".

#### Scenario: The CLI is not installed

- **WHEN** `gemini --version` fails because no executable is found
- **THEN** the hello carries no Gemini presence and a Gemini start is refused with `gemini-cli-missing`

#### Scenario: A machine without Gemini installs Cairn

- **WHEN** install runs on a machine where `gemini` does not resolve
- **THEN** the connector and herdr services register without `gemini` in their command lists and without a refusal

#### Scenario: The probe times out

- **WHEN** `gemini --version` neither exits nor fails to start before the probe limit
- **THEN** the Gemini presence stays unreported and the probe runs again on the next cycle

### Requirement: The Gemini sign-in reading reads no credential

The connector SHALL report the Gemini auth mode as `pane-key` when `GEMINI_API_KEY` is set in a fresh pane. When `GOOGLE_GENAI_USE_VERTEXAI` or `GOOGLE_GENAI_USE_GCA` is set, or the fresh-pane probe cannot check, the reading SHALL be `unknown`. Otherwise it SHALL read only `security.auth.selectedType` from the CLI's settings file, with a size limit, and SHALL decide the reading from where the CLI could hold that type's credential:

- For `oauth-personal` and `gemini-api-key` on macOS, a keychain attribute lookup for the type's service (`gemini-cli-oauth` or `gemini-cli-api-key`) that exits 0, or for `oauth-personal` the older Google credentials file, SHALL be `signed-in`.
- The lookup exiting 44, with neither the encrypted credentials file nor the older file present, SHALL be `signed-out`.
- The encrypted credentials file alone SHALL be `unknown`, because it can hold either credential.
- No type chosen SHALL be `signed-out` when neither the CLI's `.env` nor the home `.env` exists, and `unknown` when either exists.
- Any other auth type, any other lookup exit, a locked keychain, a Windows or Linux machine, or an unparsable settings file SHALL be `unknown`.

No credential file SHALL be opened. The keychain lookup SHALL NOT pass an option that returns the secret, and its output SHALL be discarded. No credential value or settings parse error text SHALL appear in any argv, log, report or wire message. Before any reading can refuse a start, a key stored through the CLI's own prompt SHALL be shown to be found by the lookup on the oldest supported CLI version and on the current one.

#### Scenario: A Google sign-in is present

- **WHEN** the settings name `oauth-personal` and the keychain lookup for `gemini-cli-oauth` exits 0
- **THEN** the reading is `signed-in`

#### Scenario: A Google sign-in was removed

- **WHEN** the settings name `oauth-personal`, the keychain lookup exits 44, and neither the encrypted credentials file nor the older Google credentials file exists
- **THEN** the reading is `signed-out`

#### Scenario: Only the encrypted credentials file exists

- **WHEN** the settings name `gemini-api-key`, the keychain lookup exits 44, and the encrypted credentials file exists
- **THEN** the reading is `unknown` and the file is not opened

#### Scenario: Nothing is configured

- **WHEN** the settings name no auth type, no `.env` file exists in the CLI's folder or home, and no Gemini variable is set in a fresh pane
- **THEN** the reading is `signed-out`

#### Scenario: A key may be in a `.env` file

- **WHEN** the settings name no auth type and either the CLI's `.env` or the home `.env` exists
- **THEN** the reading is `unknown` and neither file is opened

#### Scenario: A key in the pane environment

- **WHEN** `GEMINI_API_KEY` is set in a fresh pane
- **THEN** the auth mode is `pane-key` and no signed-out refusal applies

#### Scenario: A sign-in method chosen by environment

- **WHEN** `GOOGLE_GENAI_USE_GCA` is set in a fresh pane
- **THEN** the reading is `unknown` and no signed-out refusal applies

#### Scenario: The settings file cannot be parsed

- **WHEN** the settings file exists but is not valid JSON
- **THEN** the reading is `unknown` and no part of the file appears in a diagnostic

### Requirement: A cleanly signed-out machine refuses a Gemini start

The connector SHALL refuse a Gemini start with `gemini-signed-out` only when the current reading is `signed-out`, no `.env` or `.gemini/.env` exists in the lane's working folder or any folder above it up to the filesystem root, and neither the home `.gemini/.env` nor the home `.env` exists. It SHALL NOT refuse on `unknown`, on `pane-key`, or on a stale reading. The sidecar SHALL show the refusal with its own text and clean up the pane, as it does for other start refusals.

#### Scenario: Start on a signed-out machine

- **WHEN** the operator starts a Gemini lane on a machine whose current reading is `signed-out` and no `.env` exists on the lane folder's path or in home
- **THEN** the start is refused with `gemini-signed-out` before herdr is called

#### Scenario: The lane folder holds a key file

- **WHEN** the machine reading is `signed-out` but the lane's working folder has a `.env` file
- **THEN** the start proceeds

#### Scenario: A lane folder outside home

- **WHEN** the machine reading is `signed-out`, the lane folder is outside home, and the home `.env` exists
- **THEN** the start proceeds

#### Scenario: Start with an unknown reading

- **WHEN** the reading is `unknown`
- **THEN** the start proceeds

### Requirement: Fleet Health shows Gemini lane sign-in with help

Fleet Health SHALL show a Gemini row only for a member that reports Gemini present, with the CLI version from the harness report, the auth mode, the local sign-in reading and its age. It SHALL show a `signed-in` reading as signed in, unverified, because the reading never proves that Google accepted the credential. A reading past its lifetime SHALL show as stale. **Sign in yourself** SHALL give the steps for a paid Gemini API key first, then the steps for a Google account, marked as working only with a Code Assist Standard or Enterprise licence.

#### Scenario: A member signed in with an API key

- **WHEN** a member reports Gemini present and a `signed-in` reading
- **THEN** Fleet Health shows Gemini signed in, unverified, with the CLI version and the reading's age

#### Scenario: A member is signed out

- **WHEN** a member reports a `signed-out` Gemini reading
- **THEN** Fleet Health shows Gemini signed out and offers **Sign in yourself** with the API key steps first

#### Scenario: A member without Gemini

- **WHEN** a member does not report Gemini present
- **THEN** Fleet Health shows no Gemini row for it
