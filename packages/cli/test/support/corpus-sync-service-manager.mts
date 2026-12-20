import type { ServiceManager } from "@cairn/host-service";

export const absentCorpusSyncServiceManager: ServiceManager = {
  render: () => Promise.reject(new Error("unexpected-service-render")),
  inspect: (target) => Promise.resolve({ status: "absent", name: target.kind === "launchd" ? target.label : "fixture" }),
  register: () => Promise.reject(new Error("unexpected-service-register")),
  replace: () => Promise.reject(new Error("unexpected-service-replace")),
  remove: () => Promise.reject(new Error("unexpected-service-remove")),
  start: () => Promise.reject(new Error("unexpected-service-start")),
};
