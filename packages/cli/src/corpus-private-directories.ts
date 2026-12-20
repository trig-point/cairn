import {
  childControlRefusal, inspectNativeFile, planPrivateDirectory, protectPrivateDirectory, type PrivateDirectoryPlan,
} from "@cairn/host-service";

/** Reads and protects the access list of a directory corpus sync requires to be private. A no-op off Windows. */
export type DirectoryProtection = Readonly<{
  plan(path: string): Promise<PrivateDirectoryPlan>;
  protect(path: string): Promise<"unchanged" | "protected">;
  /** Why another account could remove or replace what the folder holds; undefined when it cannot. */
  childControl(path: string): Promise<string | undefined>;
}>;

// Keyed to the running platform, like the native inspection it reads.
export const nativeDirectoryProtection: DirectoryProtection = {
  plan: async (path) => process.platform === "win32" ? planPrivateDirectory(await inspectNativeFile(path, "directory")) : { kind: "unchanged" },
  protect: (path) => protectPrivateDirectory(path),
  childControl: async (path) => process.platform === "win32" ? childControlRefusal(await inspectNativeFile(path, "directory")) : undefined,
};
