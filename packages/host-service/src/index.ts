export { quotePowerShell, shellCommandLine } from "./shell-command.ts";
export { transportDebugEnabled } from "./transport-debug.ts";
export { DARWIN_CONNECTED_PEER } from "./darwin-socket-peer.ts";
export type {
  AgentWinner,
  ConnectorAgentKind,
  ConnectorSnapshot,
  PreviousJobState,
  ServiceManager,
  AssetHealth,
  HostCleanup,
  ServiceDefinition,
  ServiceApplyOptions,
  ServiceStartupReceipt,
  ServiceRendering,
  ServiceInspection,
  ServiceInspectionOptions,
  ServiceRefusal,
  ServiceResult,
  ServiceRun,
  ServiceSpec,
  ServiceTarget,
  VerifiedAntigravityPaths,
} from "./service.ts";
export { continueRoleMove, localRecordCopy, MachineNotReached, recordReceiverKey, roleMoveSteps, withMoveRecordSave, type MoveEntry, type MoveReference, type RecordCopies, type RecordCopy, type RoleMoveParts } from "./move-record.ts";
export {
  isRoleMoveServiceDefinition, resolveRoleMoveLockPath, ROLE_MOVE_INTERVAL_SECONDS, ROLE_MOVE_SERVICE_NAME,
  roleMoveServiceSpec, roleMoveServiceTarget, type RoleMoveServiceOptions,
  GATEWAY_RESTART_BUSY_EXIT, GATEWAY_RESTART_CANCEL, GATEWAY_RESTART_INSPECT, GATEWAY_RESTART_QUEUED_EXIT, GATEWAY_RESTART_STALE_EXIT,
  GATEWAY_RESTART_REGISTER, GATEWAY_RESTART_SERVICE_NAME, GATEWAY_RESTART_WORKER, roleMoveServiceAction,
} from "./role-move-service.ts";
export {
  DEFAULT_ROLE_MOVE_STEPS, ROLE_MOVE_RUN_COMMAND, ROLE_MOVE_START_COMMAND, roleMoveId, runRoleMove,
  type RoleMoveRequest, type RoleMoveRunOptions, type RoleMoveRunOutcome, type RoleMoveStepFactory, type RoleMoveStepRegistry,
} from "./role-move-runner.ts";
export { askGatewayStep, askGatewayStepPair, askReceiverKey, exchangeMoveRecord, gatewayStepPairDone, remoteRecordCopy } from "./move-record-remote.ts";
export { MoveInstallBusy, readRunningInstall, withMoveInstallLocks } from "./running-install.ts";
export { agreedEntry, hostYesPort, waitForYesStep, type ShownPlan, type YesClock, type YesPort } from "./move-yes.ts";
export { continueProgramRun, type ProgramRunOptions, type ProgramRunResult, type ProgramStep } from "./program-run.ts";
export { serviceName, servicePathLead } from "./service.ts";
export { AGY_ACP_FOLDER_NAME, AGY_PATH_KEY, AGY_LAUNCHER_PATH_KEY, agyAcpFolder, definitionHasAntigravity, validAntigravityPaths } from "./antigravity-service.ts";
export { parseWindowsTaskName, windowsTaskHostPath, windowsTaskLauncherPath, type WindowsTaskName } from "./windows-task-name.ts";
export { releaseLinkLines } from "./windows-task-startup.ts";
export { sweepTunnelStrays, type TunnelCommand, type TunnelProcess, type TunnelStrayInput, type TunnelStraySweep } from "./windows-tunnel-strays.ts";
export { gracefulStopNote, jobWaitUntilGoneLines, stopTaskJobLines, readTaskJobProcesses, stopTaskJob, taskProgramProcessId, windowsCommandLineArguments, WINDOWS_GRACEFUL_STOP_SECONDS, type GracefulStop, type TaskJobProcess, type TaskJobReading, type TaskProgram } from "./windows-job.ts";
export { listenForWindowsStop, windowsStopPipePath, WINDOWS_STOP_REQUEST, type WindowsStopListener } from "./windows-stop-pipe.ts";
export type { AgentCliLookup, AgentCliResolution, AgentCliResolver } from "./agent-cli-lookup.ts";
export { createAgentCliResolver, createWindowsAgentCliResolver, resolveAgentCliInLoginShell, resolveServiceAgentCli, runResolvedAgentCli, WINDOWS_AGENT_LOOKUP_TIMEOUT_MILLISECONDS, windowsAgentPowerShell, withWindowsAgentPath } from "./agent-cli-lookup.ts";
export type { AgentCliLookupRunners, LoginShellOutput, LoginShellStep } from "./agent-cli-lookup.ts";
export { MANAGED_HERDR_DIRECTORY, MANAGED_HERDR_RELEASE, isWindowsDrivePath, windowsPathRefreshSource } from "./windows-path.ts";
export { darwinProcessProbeArguments, parseDarwinProcessProbe } from "./darwin-process-evidence.ts";
export type { LaunchdServiceOptions, ToolRun, ToolRunner } from "./launchd.ts";
export { createLaunchdServiceManager, launchdDaemonRestartInvocation, launchdServiceEnvironment, LAUNCHD_SYSTEM_PATH, SERVICE_ENVIRONMENT_KEYS } from "./launchd.ts";
export { LAUNCH_DAEMONS_DIRECTORY, type LaunchdStartChoice } from "./launchd-daemon.ts";
export { connectorAgentKinds, keepAgentWinners, launchdPathStillServes, launchdPriorAgents, launchdRecordedEnvironment, priorPathLookups, type PriorAgents } from "./launchd-agent-winners.ts";
export { launchdStartMissing, readInstalledStart } from "./launchd-start.ts";
export { launchdPlistDifferences, readLaunchdPlist, type PlistValue } from "./launchd-plist.ts";
export { resolveDarwinExecutable } from "./darwin-executable.ts";
export { programPastLaunchShim } from "./agent-launch-shim.ts";
export { qualifyDarwinConnector, readDarwinJobArguments, verifyDarwinHerdrOwner, verifyDarwinStandalonePublisher, verifyQualifiedHerdr, darwinProcessGone, darwinOwnerAlive, runDarwinLaunchctl, type QualifiedDarwinConnector, type DarwinHerdrVerificationTools, type DarwinConnectorQualification, type DarwinConnectorQualificationRequest, type DarwinConnectorInspectionOptions } from "./darwin-connector-qualification.ts";
export type {
  ScheduledTaskReading,
  TimeLimitOffence,
  TimeLimitPreflight,
  WindowsTaskServiceOptions,
} from "./windows-task.ts";
export {
  checkWindowsTaskTimeLimits,
  createWindowsTaskServiceManager,
  enabledTaskDefinitions,
  packagedTaskHost,
  WINDOWS_TASK_TIME_LIMIT,
} from "./windows-task.ts";
export type { HeadlessHerdrServiceOptions } from "./headless-herdr.ts";
export {
  HEADLESS_HERDR_AGENT_COMMANDS,
  headlessHerdrServiceSpec,
  herdrServerArguments,
  herdrWindowsSocketPath
} from "./headless-herdr.ts";
export type { BackupJobServiceOptions, BackupRole, NodeVersionReader } from "./backup-job.ts";
export { BACKUP_ROLES, backupJobServiceSpec, isBackupRole, PINNED_NODE_VERSION, readNodeProgramVersion } from "./backup-job.ts";
export type { SystemdUserServiceOptions } from "./systemd-user.ts";
export { createSystemdUserServiceManager, readSystemdUserLinger, SYSTEMD_RESTART_PAUSE_SECONDS, SYSTEMD_SYSTEM_PATH } from "./systemd-user.ts";
export type { ScriptInvocation, SharedPowerShellReport, StepFailure } from "./windows-powershell.ts";
export { quote, readWindowsBootIdentity, readWindowsCliVersion, readWindowsPresence, runScript, userEnvironmentValue, userPathEntriesInside, type ScriptOutcome, type UserEnvironmentAnswer, type UserEnvironmentChange } from "./windows-powershell.ts";
export type { LauncherPauses, RunJobAnswer, RunJobScript, RunLauncher } from "./windows-run-job.ts";
export { readRunJobAnswer, runJobName, runJobScriptInvocation, runLauncherInvocation } from "./windows-run-job.ts";
export type { AccessEntry, KeyDescriptor, KeyDescriptorReading } from "./windows-key-acl.ts";
export { WINDOWS_SECURITY_DESCRIPTOR_TYPE, ACCESS_ALLOWED_ACE_TYPE, WINDOWS_FILE_DESCRIPTOR_OPERATION, WINDOWS_FILE_DESCRIPTOR_LIMIT_MS, readWindowsFileDescriptor } from "./windows-key-acl.ts";
export type { LocalPlaneServiceOptions, PlaneService, PlaneServiceOptions } from "./plane-services.ts";
export { PLANE_SERVICES, planeServiceSpecs, tunnelProgramArguments } from "./plane-services.ts";
export { launcherArgumentsLine, launcherLineValue, recordedLaunchCommand, recordedProgramArguments, runsThroughServiceLog, systemdCommandWords } from "./recorded-arguments.ts";
export { serviceLogCommand, serviceProgramArguments } from "./service-log.ts";
export type { ConnectorServiceOptions } from "./connector-service.ts";
export { connectorServiceSpec } from "./connector-service.ts";

export { legacyWindowsTaskDefinitions, windowsTaskAssetHealthy, windowsTaskFields } from "./windows-task-action.ts";
export { windowsTaskXml, windowsTaskXmlPolicy } from "./windows-task-xml.ts";
export type { NativeAccessEntry, NativeAccessList, NativeFileHelperDependencies, NativeFileIdentity, NativeFileMeasurements, NativeFileReading, NativeUserPaths, NativeUserPathsReading } from "./native-file.ts";
export {
  inspectNativeFile, measureNativeFileReads, isPrivateAccessEntries, isPrivateNativeReading, isSafeAncestorNativeReading, nativeHandleIdentity, ownerIsThisAccount, withNativeFileHelper, nativeFileHelperFault, nativeFileInvocation, readNativeFileReading, nativeUserPathsInvocation,
  readNativeUserPathsOutcome, readNativeUserPaths, durableReplaceInvocation, durableReplaceFile, NativeMoveError, normalizeWindowsFinalPath,
} from "./native-file.ts";
export {
  childControlRefusal, describeAccessEntry, inheritsForeignWriteAccess, planPrivateDirectory, protectedAccessEntries, protectPrivateDirectory, PrivateDirectoryRefusal,
  type PrivateDirectoryPlan, type PrivateDirectoryRefusalKind, type ProtectPrivateDirectoryDependencies,
} from "./private-directory.ts";
export { createProfileStoragePrivacy, type ProfileStoragePrivacyCheck } from "./profile-storage-privacy.ts";
export { createDockerBackendSelector, findGatewayDockerBackend } from "./docker-backend.ts";
export type { DockerBackendSelection, DockerProbeResult, GatewayDockerBackend, GatewayDockerSearch, GatewayDockerTargets } from "./docker-backend.ts";
export { assertRunLockHeld, describeLockRefusal, protectInstallLock, readRunLockHolder, tryTakeRunLock, type LockAttempt, type LockRefusal, type RunLock } from "./run-lock.ts";
export { readReportedMachines, SERVER_LOCK_COMMAND, type ReportedMachines } from "./reported-machines.ts";
export { removeMachineConfigRow } from "./revoke-config.ts";
export { createWindowsConfigWriteOperations, securePrivateDirectory, secureWindowsDirectories, takePrivateRunLock, secureWindowsPrivateDirectories, sweepWindowsPublicationTemps, withWindowsPublicationCheck, WindowsPrivateFileNotOwnedError, WindowsPrivatePublicationError, type PrivateDirectoryOptions, type WindowsPrivatePublicationProcess, type WindowsPrivateWriteOperations } from "./windows-private-publication.ts";
export { windowsAtomicAsset, type WindowsAtomicAsset } from "./windows-atomic-asset.ts";
export type { AtomicOpenFailure, AtomicSession } from "./windows-atomic-client.ts";
export { type AtomicReceiptFacts, type AtomicSessionReceipt } from "./windows-atomic-result.ts";
export type { SessionBudget } from "./windows-atomic-budget.ts";
export { openAtomicSession, type AtomicOpenOptions } from "./windows-atomic-transport.ts";
export type { AtomicLaunchIdentity } from "./windows-atomic-client.ts";
export { windowsToolCommandLine, type AtomicTarget } from "./windows-atomic-request.ts";
export { AtomicOpenError, AtomicSessionError, startWindowsJobTool, type WindowsJobTool, type WindowsJobToolExit, type WindowsJobToolOptions } from "./windows-job-tool.ts";
export { connectWorkerChannel, type WorkerChannel } from "./windows-worker-channel.ts";
export { windowsTaskHostAsset, type WindowsTaskHostAsset } from "./windows-task-host-asset.ts";
export { taskHostFiles, type TaskHostFiles, type TaskHostWrite } from "./windows-task-host-file.ts";

export { WINDOWS_ADD_TYPE_PRELUDE, preparePowerShellScript, systemPowerShell, withPowerShellScript, withSharedPowerShell, withIsolatedPowerShell, withWindowsScriptSignal, runScriptInvocation, startPowerShellScript, startWindowsScriptProcess, runToolProcess as runWindowsServiceTool } from "./windows-powershell.ts";
export { withServiceCommandPolicy, serviceCommandPolicy, serviceCommandIdentity, serviceCommandReading, type ServiceCommandPolicy } from "./command-policy.ts";

export { ProfileConfirmations } from "./profile-confirmation.ts";

export { putTaskXml, readTaskXml, windowsUserData } from "./windows-powershell.ts";
export { readConsoleMode, CONSOLE_MODE_LIMIT_MS } from "./windows-console-mode.ts";
export { deliverChildInput } from "./child-input.ts";
