import type {
  MediaAssetV1_Deserialize,
  WorkArtifactV1_Deserialize,
  WorkEnvironmentSnapshot_Deserialize,
  WorkExecutionFact_Deserialize,
  WorkRuntimeProjection_Deserialize,
  WorkStepFact_Deserialize,
} from "$shared/ipc/bindings";
import { projection, snapshot } from "./environment-fixtures";

/** A step with every required wire field; a test overrides what it reads. */
export type ExecutionStep = WorkStepFact_Deserialize;

export function executionStep(
  overrides: Partial<ExecutionStep> & Pick<ExecutionStep, "id">,
): ExecutionStep {
  return {
    turn: 1,
    kind: { kind: "turn" },
    status: "succeeded",
    ...overrides,
  };
}

/** A complete execution from the shared scene, with the fields a test changes. */
export function executionFact(
  overrides: Partial<WorkExecutionFact_Deserialize> = {},
): WorkExecutionFact_Deserialize {
  return { ...structuredClone(projection.executions[0]!), ...overrides };
}

/** A complete runtime projection from the shared scene. */
export function runtimeProjection(
  overrides: Partial<WorkRuntimeProjection_Deserialize> = {},
): WorkRuntimeProjection_Deserialize {
  return { ...structuredClone(projection), ...overrides };
}

/** A complete environment snapshot from the shared scene. */
export function environmentSnapshot(
  overrides: Partial<WorkEnvironmentSnapshot_Deserialize> = {},
): WorkEnvironmentSnapshot_Deserialize {
  return { ...structuredClone(snapshot), ...overrides };
}

/** A complete artifact from the shared scene, with the fields a test changes. */
export function workArtifact(
  overrides: Partial<WorkArtifactV1_Deserialize> = {},
): WorkArtifactV1_Deserialize {
  return { ...structuredClone(projection.executions[0]!.artifacts[0]!), ...overrides };
}

/** A media asset with the required wire fields. */
export function mediaAsset(
  overrides: Partial<MediaAssetV1_Deserialize> = {},
): MediaAssetV1_Deserialize {
  return {
    version: 1,
    kind: "image",
    mime: "image/png",
    bytes: 1,
    digest: "digest",
    name: "picture.png",
    origin: { kind: "imported" },
    ...overrides,
  };
}
