## ADDED Requirements

### Requirement: Settings keys have a gateway-host exception

This is the exception to the Web V1 provider credential restriction for API keys managed through Settings. Gemini V1 uses the separate CLIProxyAPI balancer and machine client keys described in the model gateway spec. A Gemini, Anthropic or OpenAI API key that the operator pastes in Settings for one of the balancers is the one exception to the rules below: it travels by the action that the provider-settings spec describes. Every other Settings write SHALL be encrypted from the browser to the configured gateway owner and accepted there only with verified operator authorization. The gateway owner SHALL own the encrypted store and apply the key only to admitted upstream requests. The sidecar SHALL receive only safe status and opaque revision data. Native CLI and balancer sign-ins stay with their owners. Deployed config and connector protocols SHALL carry no provider credentials. The legacy `agentRuntimeCredentials` rule still applies.

#### Scenario: A member starts on a Settings key
- **WHEN** a managed launch selects a Settings API key
- **THEN** the gateway service authenticates the upstream request after checking the member and lane proof held by the connector, and the CLI receives only its protected Cairn route and any required placeholder

### Requirement: The gateway decides the managed lane route

This replaces the install-wide spawn-route rule for managed lanes covered by provider Settings. The target SHALL report the selected route and billing before spawn. Existing Claude and Codex routing SHALL continue to honor the fleet's configured gateway or own-login route. Owner-managed API mode SHALL require the inference gateway host and the selected provider's current key. A new Gemini launch SHALL use the CLIProxyAPI gateway route whenever the member's gateway serves Gemini, and SHALL refuse by name if that gateway cannot take it or its state is not known. Members without a Gemini gateway SHALL use Own login, subject to native sign-in qualification. A route failure SHALL refuse without changing mode, account or billing.

#### Scenario: A gateway fleet starts a Claude or Codex lane
- **WHEN** a Claude or Codex lane starts on an existing gateway fleet
- **THEN** the target reports and uses the existing gateway subscription route

#### Scenario: An API route is unavailable
- **WHEN** a lane needs a gateway or key that is unavailable
- **THEN** the target reports the unavailable route and refuses without using the machine's own sign-in
