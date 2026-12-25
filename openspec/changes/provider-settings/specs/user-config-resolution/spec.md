## ADDED Requirements

### Requirement: Settings keys have a gateway-host exception

This is the exception to the Web V1 provider credential restriction for API keys managed through Settings. Gemini V1 uses the separate CLIProxyAPI balancer and machine client keys described in the model gateway spec. A Gemini, Anthropic or OpenAI API key that the operator pastes in Settings for one of the balancers is the one exception to the rules below: it travels by the action that the provider-settings spec describes. Every other Settings write SHALL be encrypted from the browser to the configured gateway owner and accepted there only with verified operator authorization. The gateway owner SHALL own the encrypted store and apply the key only to admitted upstream requests. The sidecar SHALL receive only safe status and opaque revision data. Native CLI and balancer sign-ins stay with their owners. Managed launch SHALL read mode from `provider-modes.json` beside the host install lock. Deployed config and connector protocols SHALL carry no provider credentials. The legacy `agentRuntimeCredentials` rule still applies.

#### Scenario: A member starts in API mode
- **WHEN** a managed launch selects a Settings API key
- **THEN** the gateway service authenticates the upstream request after checking the member and lane proof held by the connector, and the CLI receives only its protected Cairn route and any required placeholder

### Requirement: Provider mode determines the managed lane route

This replaces the install-wide spawn-route rule for managed lanes covered by provider Settings. The target SHALL report the selected route and billing before spawn. Existing Claude and Codex CLI routing SHALL continue to honor the fleet's configured gateway or own-login route. Owner-managed API mode SHALL require the inference gateway host and the selected provider's current key. For Gemini after Migration M, CLI mode SHALL select Own login and API mode SHALL select the CLIProxyAPI gateway route for the member. Own login SHALL remain eligible in CLI mode on members that lack a Gemini gateway route, subject to native sign-in qualification. A route failure SHALL refuse without changing mode, account or billing.

#### Scenario: A gateway fleet selects CLI mode
- **WHEN** a Claude or Codex lane uses CLI mode on an existing gateway fleet
- **THEN** the target reports and uses the existing gateway subscription route

#### Scenario: An API route is unavailable
- **WHEN** a lane selects API mode and its gateway or key is unavailable
- **THEN** the target reports the unavailable route and refuses without selecting CLI mode
