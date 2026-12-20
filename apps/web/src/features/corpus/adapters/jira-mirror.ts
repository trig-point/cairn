type JiraStatusCategory = "new" | "indeterminate" | "done" | "unknown";
interface JiraMirrorEntry {
	status: string;
	statusCategory: JiraStatusCategory;
	fetchedAt: string;
}
export type JiraMirror = Record<string, JiraMirrorEntry>;
