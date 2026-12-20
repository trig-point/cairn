import { createContext, useContext } from "react";

// The rail track can render narrower than the stored width when the viewport
// caps it, and the band has to follow what is on screen.
export const RailEffectiveWidthContext = createContext<number | null>(null);

export function useRailEffectiveWidth(): number | null {
  return useContext(RailEffectiveWidthContext);
}
