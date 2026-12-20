## ADDED Requirements

### Requirement: Every run starts on a fresh machine
Each Install check SHALL run on a machine created for that run: a new Tart clone on the M1 for macOS, and a new AWS instance launched from a clean image for Windows. The machine SHALL be destroyed after its evidence is exported.

#### Scenario: Windows nightly run
- **WHEN** the nightly Windows Install check starts
- **THEN** a new AWS instance is launched from the clean image, tagged with its run and attempt, used for that run only, and terminated afterwards

### Requirement: Leftover machines are swept only after their run has ended
A sweep SHALL terminate a test instance only when GitHub reports the run and attempt in its tag as completed. It SHALL name each instance it terminates in the run summary. An instance older than six hours whose run is not completed is never terminated by the sweep; the sweep names it in the summary and the watcher alerts the operator.

#### Scenario: A leftover instance from a finished run
- **WHEN** an instance's tagged run is completed
- **THEN** the sweep terminates it and names it

#### Scenario: Another run is still using its instance
- **WHEN** an instance's tagged run is still in progress
- **THEN** the sweep leaves it alone, whatever its age

### Requirement: Machine checks are one blocking stage with its own receipt
On both platforms a stage named "machine ready" SHALL run before install and write a receipt with outcome "passed" or "blocked". On Windows it is the desktop session check and the security state check. On macOS it checks that the machine is a new clone of the image selected for the night and that the test user is signed in to its desktop session. When it is "blocked", install does not start and the platform's result is "not tested", naming the check that blocked. A platform cannot read "passed" without a "passed" machine-ready receipt.

#### Scenario: A machine check blocks
- **WHEN** the machine-ready stage's outcome is "blocked"
- **THEN** no install stage runs and the platform reads "not tested", naming the check

### Requirement: The Windows desktop is proven before the result counts
Before the install stage, the Windows run SHALL show that a normal, non-elevated user is signed in to the desktop session and that the runner executes in that session.

#### Scenario: The runner is in a background session
- **WHEN** the runner is not in the signed-in user's desktop session
- **THEN** the Windows result reads "not tested", naming the session check

### Requirement: Windows results name their edition
Every Windows result SHALL state the Windows edition it ran on.

#### Scenario: Server image
- **WHEN** the run uses the Windows Server image
- **THEN** the result is labelled "Windows Server" and makes no claim about Windows 11

### Requirement: The Windows image's security state is read before install
Before the install stage, each Windows run SHALL read whether real-time protection is on and the security definitions' version, and compare the first with the value recorded when the image was built. A read that fails, or real-time protection that differs from the recorded value, SHALL make the Windows result "not tested", naming this check, and SHALL add the line "image needs rebuild" to the run summary. A newer definitions version is recorded and changes nothing.

#### Scenario: The state cannot be read
- **WHEN** the security state query fails
- **THEN** the step fails, and the Windows result reads "not tested"

#### Scenario: Real-time protection is off on an image built with it on
- **WHEN** the read value differs from the recorded value
- **THEN** the Windows result reads "not tested" and the summary says "image needs rebuild"

### Requirement: Standalone stages start from a ready image
A stage that runs on its own SHALL start from a stored image whose installed build is recorded, with saved credentials removed except for the private Mac image described below. Credentials newly supplied for a stage SHALL be added only to that run's disposable copy.

#### Scenario: Ready image used for a browser or uninstall stage
- **WHEN** a standalone stage is dispatched
- **THEN** it clones the ready image, verifies the image's recorded build, and never writes to the stored image

### Requirement: No test secrets live in an image
Stored images SHALL contain no sign-in tokens, tunnel credentials or keys except for the private Mac image. The Mac image SHALL stay in the owner-only image store on the M1. Capture SHALL delete only the Cloudflare tunnel identified by its own setup intent and confirm deletion by reading that exact tunnel ID before saving the candidate. Before starting setup, capture recovers idle tunnels referenced by capture-only DNS and refuses unresolved leftovers.

#### Scenario: Capture finds a credential
- **WHEN** image capture outside the private Mac image path finds a credential in the machine
- **THEN** the capture is refused and the candidate is destroyed

#### Scenario: Mac capture cannot confirm its tunnel is gone
- **WHEN** Cloudflare does not confirm the captured tunnel ID is deleted or missing
- **THEN** capture reports `MAC_CAPTURE_TUNNEL_UNCONFIRMED` and discards the candidate
