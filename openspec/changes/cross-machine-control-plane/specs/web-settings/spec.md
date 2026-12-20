## ADDED Requirements

### Requirement: A settings page holds per-browser preferences
The web app SHALL offer a `/settings` route, reached from a link in the chrome bar on every authenticated page, that holds the operator's preferences for this browser. Each preference SHALL be stored in the browser's `localStorage` following the guarded storage pattern of the rail width (`apps/web/src/shared/railWidth.ts`, which falls back on absent, throwing or out-of-range storage), SHALL take effect without a reload in every open tab of the same browser (the settings page replaces the agent page, so an open chat in another tab is the observable case, reached through the `storage` event or an equivalent shared notification), and SHALL survive a reload in the same browser. The Settings link SHALL appear on every authenticated page layout, which today means the shell and the corpus and inbox pages' own headers. A preference SHALL fall back to its default, without an error, when `localStorage` is absent, throws, or holds a value outside the preference's allowed set, and a value outside that set SHALL NOT be applied. Preferences SHALL NOT be sent to the sidecar or shared across browsers in V1; settings that follow the operator across devices are deferred past V1 (design decision 28(f)).

#### Scenario: A preference survives a reload
- **WHEN** the operator changes a preference on the settings page and reloads the page in the same browser
- **THEN** the preference keeps the chosen value, and every page that reads it uses that value

#### Scenario: A chat open in another tab
- **WHEN** an agent's chat is open in one tab and the operator changes the refresh interval on the settings page in another tab of the same browser
- **THEN** the open chat uses the new interval from its next poll, with no reload

#### Scenario: Reaching settings from the corpus
- **WHEN** the operator is on the corpus page or the corpus inbox
- **THEN** the Settings link is there, as it is on pages inside the shell

#### Scenario: Storage is unavailable or holds a bad value
- **WHEN** `localStorage` throws, is absent, or holds a value outside a preference's allowed set
- **THEN** the settings page shows the default for that preference, the app uses the default, and no error is shown

#### Scenario: Another browser
- **WHEN** the operator opens the app in a second browser after changing a preference in the first
- **THEN** the second browser shows the default, because preferences are per browser in V1

### Requirement: The chat refresh interval is the first setting
The settings page SHALL offer the chat refresh interval as a choice of exactly 500 ms, 1 s, 2 s and 5 s, with 1 s the default. The chat view SHALL read this preference for its poll interval (the `agent-chat-view` requirement "The chat updates by polling a cursor"), and a change SHALL apply to an open chat at its next poll. The page SHALL state that 500 ms is the fastest the sidecar serves.

#### Scenario: Choosing an interval
- **WHEN** the operator picks 2 s on the settings page
- **THEN** an open chat asks for new items every 2 s from its next poll on, with no reload

#### Scenario: The choices offered
- **WHEN** the operator opens the settings page
- **THEN** the chat refresh interval offers exactly 500 ms, 1 s, 2 s and 5 s, with 1 s selected in a browser that never chose
