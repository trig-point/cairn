export { validateMachineRegistry } from "./connector-uplink/registry-validation.ts";
export { readRegistrySnapshot } from "@cairn/contract/fleet-revocation";
export { machineSecretHash, type RegistrySnapshot } from "./connector-uplink/registry.ts";
export { fleetGatewayCaPath, readFleetModelGatewayMode, type FleetModelGatewayMode } from "./fleet-model-gateway.ts";
export { fleetGatewayChangePath, fleetModeRecordPath, installFleetModeRecord, keepingRecorded, knownGateways, readFleetModeRecord, readGatewayCaFile, removeFleetModeRecord, validatedGatewayCa, writeGatewayCaFile, type FleetModeReading, type FleetModeRecord } from "@cairn/connector";
export { readSettingsKeyPresence } from "./credential-vault.ts";
