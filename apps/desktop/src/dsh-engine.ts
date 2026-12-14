/**
 * The one shipped factory engine: DSH. It owns the DSH-specific controllers, proof gate, rows,
 * status labels and account copy; the generic engine flow only selects it and renders its
 * journey. No second production adapter exists.
 */
import { createExternalDshController } from "./dsh-check-controller";
import { DSH_BRAIN_DESCRIPTOR } from "./dsh-brain";
import type { FactoryEngine, FactoryEngineDescriptor } from "./engine-flow";
import { EXTERNAL_REFERENCE } from "./external-guidance";
import { createExternalNodeController } from "./node-check-controller";
import {
  createCycleBoundAccountController,
  createOnboardingFlow,
  type ForemanProfileOutcome,
} from "./onboarding-flow";
import type { HostProofTransport } from "./host-proof";

export const DSH_ENGINE_DESCRIPTOR: FactoryEngineDescriptor = {
  id: DSH_BRAIN_DESCRIPTOR.id,
  label: "DSH",
  // The expanded option reuses the shipped brain descriptor's own identity.
  optionLabel: `DSH / ${DSH_BRAIN_DESCRIPTOR.label}`,
};

export interface DshEngineOptions {
  /** The proven transport; the engine never reaches the host itself. */
  readonly transport: HostProofTransport;
  /** One bound per attempt, as the controllers' checks. */
  readonly deadlineMs?: number;
  /** T8's deliberate profile creation, connected at the app root; absent offers no action. */
  readonly createForemanProfile?: () => Promise<ForemanProfileOutcome>;
}

/** Builds the DSH engine; its journey is created only when the selection flow selects it. */
export function createDshEngine(options: DshEngineOptions): FactoryEngine {
  const deadline = options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs };
  return {
    descriptor: DSH_ENGINE_DESCRIPTOR,
    create() {
      const node = createExternalNodeController({
        transport: options.transport,
        reference: EXTERNAL_REFERENCE,
        ...deadline,
      });
      const dsh = createExternalDshController({
        transport: options.transport,
        reference: EXTERNAL_REFERENCE,
        ...deadline,
      });
      const account = createCycleBoundAccountController({ transport: options.transport, ...deadline });
      return createOnboardingFlow({
        node,
        dsh,
        account,
        ...(options.createForemanProfile === undefined
          ? {}
          : { createForemanProfile: options.createForemanProfile }),
      });
    },
  };
}
