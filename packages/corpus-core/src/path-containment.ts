import {isAbsolute, relative, resolve, sep} from "node:path";
import {WriteError} from "./errors.ts";

export function requireInsideRoot(realRoot: string, destination: string): string {
	const resolvedRoot = resolve(realRoot);
	const resolvedDestination = resolve(destination);
	const relativeDestination = relative(resolvedRoot, resolvedDestination);
	if (
		relativeDestination === "" ||
		(relativeDestination !== ".." &&
			!relativeDestination.startsWith(`..${sep}`) &&
			!isAbsolute(relativeDestination))
	) {
		return resolvedDestination;
	}
	throw new WriteError("ESCAPES_ROOT", resolvedDestination + " resolves outside " + resolvedRoot);
}
