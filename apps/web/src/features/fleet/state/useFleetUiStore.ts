import { create } from "zustand";

export interface FleetUiState {
  expandedGroupIds: string[];
  toggleGroup: (groupId: string) => void;
  /** Whether the New group name field is open; the app bar menu opens it and the rail or board draws it. */
  creatingGroup: boolean;
  setCreatingGroup: (creating: boolean) => void;
}

export const useFleetUiStore = create<FleetUiState>((set) => ({
  expandedGroupIds: [],
  toggleGroup: (groupId) => set((state) => ({
    expandedGroupIds: state.expandedGroupIds.includes(groupId)
      ? state.expandedGroupIds.filter((expandedGroupId) => expandedGroupId !== groupId)
      : [...state.expandedGroupIds, groupId],
  })),
  creatingGroup: false,
  setCreatingGroup: (creating) => set({ creatingGroup: creating }),
}));
