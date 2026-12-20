interface ProjectMapping {
	repo: string;
	jiraProject: string;
	localPath: string;
}
export type ProjectMap = Record<string, ProjectMapping>;
export interface ResolvedProject extends ProjectMapping {
	vaultFolder: string;
}
export class ProjectResolver {
	private readonly map: ProjectMap;
	public constructor(map: ProjectMap) {
		this.map = map;
	}
	public resolve(vaultPath: string): ResolvedProject | null {
		const match = Object.entries(this.map)
			.filter(([folder]) => vaultPath === folder || vaultPath.startsWith(`${folder}/`))
			.sort(([firstFolder], [secondFolder]) => secondFolder.length - firstFolder.length)[0];
		return match ? { vaultFolder: match[0], ...match[1] } : null;
	}
}
