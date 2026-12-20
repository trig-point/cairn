import type { ClientMessage } from "@cairn/contract";

import {
  createPaneMachineState,
  reducePaneMachine,
  type PaneConnectionConfig,
  type PaneMachineEvent,
  type PaneMachineState,
  type PaneMachineTransition,
} from "./state-machine.ts";
import type { TerminalFrameApplication } from "./adapter.ts";

export interface PaneTerminalControllerOptions extends PaneConnectionConfig {
  readonly send: (message: ClientMessage) => boolean;
  readonly closeForReconnect: () => void;
  readonly writeFrame: (application: TerminalFrameApplication) => void;
  readonly resetTerminal: () => void;
}

export interface PaneTerminalController {
  getState(): PaneMachineState;
  handle(event: PaneMachineEvent): PaneMachineTransition;
}

export function shouldForwardTerminalInput(
  currentState: PaneMachineState | undefined,
  callbackConfig: PaneConnectionConfig,
): boolean {
  return currentState !== undefined
    && currentState.nodeId === callbackConfig.nodeId
    && currentState.sessionId === callbackConfig.sessionId
    && currentState.paneId === callbackConfig.paneId;
}

export function createPaneTerminalController(
  options: PaneTerminalControllerOptions,
): PaneTerminalController {
  let currentState = createInitialState(options);

  return {
    getState(): PaneMachineState {
      return currentState;
    },
    handle(event: PaneMachineEvent): PaneMachineTransition {
      const initialTransition = reducePaneMachine(currentState, event);
      let finalState = initialTransition.state;

      if (initialTransition.frame?.outcome === "applied") {
        options.writeFrame(initialTransition.frame);
      }

      for (const command of initialTransition.commands) {
        if (command.type === "reset-terminal") {
          options.resetTerminal();
          continue;
        }
        if (options.send(command.message)) {
          continue;
        }
        finalState = reducePaneMachine(finalState, {
          type: "command-send-failed",
          commandType: command.type,
        }).state;
        options.closeForReconnect();
      }

      currentState = finalState;
      return {
        ...initialTransition,
        state: finalState,
      };
    },
  };
}

function createInitialState(
  options: PaneTerminalControllerOptions,
): PaneMachineState {
  return createPaneMachineState(options);
}
