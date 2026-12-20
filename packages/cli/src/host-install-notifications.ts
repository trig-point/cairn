import { serviceName, type ServiceManager, type ServiceTarget } from "@cairn/host-service";
import { savedServiceOwnsDefinitions, writeInstallRecord, type InstallRecord } from "./host-install-record.ts";
import type { ConfigWriteOperations } from "@cairn/contract/config-writer";

export async function retireNotificationService(manager: ServiceManager, target: ServiceTarget, record: InstallRecord,
  recordPath: string, operations?: ConfigWriteOperations): Promise<void> {
  const name = serviceName(target);
  const saved = record.services[name];
  if (saved === undefined) return;
  const inspection = await manager.inspect(target);
  if (inspection.status !== "absent") {
    if (saved.adopted || inspection.status !== "present" || !savedServiceOwnsDefinitions(saved, inspection.definitions)) {
      throw new Error("notification-service-not-owned");
    }
    const result = await manager.remove(target);
    if (result.outcome !== "removed" || (await manager.inspect(target)).status !== "absent") {
      throw new Error("notification-service-removal-unconfirmed");
    }
  }
  delete record.services[name];
  record.pendingRestarts = record.pendingRestarts.filter((pending) => pending !== name);
  await writeInstallRecord(recordPath, record, operations);
}
